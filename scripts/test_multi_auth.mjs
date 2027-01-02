// Offline tests for multi-provider gateway routing, per-provider local registration,
// and multi-provider browser login flow (PKCE state -> correct token/revoke endpoints).

import assert from "node:assert/strict";
import http from "node:http";
import { createGatewayServer } from "../server/app.js";
import { createMultiTokenVerifier } from "../server/providers.js";
import { createLoginFlow } from "../web/login-flow.js";
import { requestLocalRegistration } from "../web/access-ui.js";

function listen(server) {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
}
function close(server) {
  return new Promise((resolve) => server.close(resolve));
}

async function main() {
  // 1. Multi-issuer token routing: picks verifier by unverified iss, never skips its verification
  const seenBy = [];
  const multi = createMultiTokenVerifier({
    pocketIssuer: "https://pid.example",
    pocketIdVerifier: { verifyAccessToken: async (t) => { seenBy.push("pocketid"); return { sub: "pid-user" }; } },
    providers: {
      zitadel: { issuer: "https://zitadel.example", verifyAccessToken: async (t) => { seenBy.push("zitadel"); if (t === "bad-z") throw new Error("bad sig"); return { sub: "z-user" }; } },
      logto: { issuer: "https://logto.example/oidc/", verifyAccessToken: async (t) => { seenBy.push("logto"); return { sub: "l-user" }; } },
    },
  });
  const mkJwt = (iss) => `eyJhbGciOiJFUzI1NiJ9.${Buffer.from(JSON.stringify({ iss })).toString("base64url")}.sig`;
  assert.deepEqual(await multi.verifyAccessToken(mkJwt("https://pid.example")), { sub: "pid-user" });
  assert.deepEqual(await multi.verifyAccessToken(mkJwt("https://zitadel.example/")), { sub: "z-user" });
  assert.deepEqual(await multi.verifyAccessToken(mkJwt("https://logto.example/oidc")), { sub: "l-user" });
  await assert.rejects(multi.verifyAccessToken(mkJwt("https://evil.example")), (e) => e.code === "invalid_issuer");
  await assert.rejects(multi.verifyAccessToken("bad-z"), (e) => e.code === "token_malformed");

  // 2. Gateway HTTP routes with authProviders
  const lmHits = [];
  const lmServer = http.createServer((req, res) => {
    lmHits.push(req.headers.authorization);
    res.writeHead(200, { "Content-Type": "application/json" }).end('{"ok":true}');
  });
  await listen(lmServer);
  const lmPort = lmServer.address().port;

  const authProviders = {
    zitadel: {
      name: "zitadel", label: "ZITADEL", issuer: "https://zitadel.example", clientId: "z-client",
      authorizationEndpoint: "https://zitadel.example/oauth/v2/authorize", tokenEndpoint: "https://zitadel.example/oauth/v2/token",
      scopes: "openid profile", extraParams: {}, allowRegistration: true, pat: "SECRET_PAT_MUST_NOT_LEAK",
      verifyAccessToken: async (t) => ({ sub: "z-user", tokenUsed: t }),
      mintLocalRegisterUrl: async () => "https://zitadel.example/ui/v2/login/register?x=1",
    },
    badOrigin: {
      name: "badOrigin", label: "Bad", issuer: "https://bad.example", clientId: "b",
      allowRegistration: true, mintLocalRegisterUrl: async () => "https://evil.example/phish",
    },
  };

  const gw = createGatewayServer({
    config: {
      issuer: "https://pid.example",
      clientId: "pid-client",
      jwksUrl: "http://127.0.0.1:1/jwks",
      pocketIdApiKey: "",
      scopes: "openid",
      lmStudioBaseUrl: `http://127.0.0.1:${lmPort}/v1`,
      lmStudioApiKey: "sk-lm-server-secret",
      basePath: "",
      webDir: process.cwd() + "/web",
      authProviders,
    },
  });
  await listen(gw);
  const gwBase = `http://127.0.0.1:${gw.address().port}`;

  try {
    // Public auth-config includes zitadel metadata and never leaks secrets, registration disabled on public
    const pubCfg = await (await fetch(`${gwBase}/api/auth-config`, { headers: { "X-Taskmaster-Access-Mode": "public" } })).json();
    assert.equal(pubCfg.providers.zitadel.clientId, "z-client");
    assert.equal(pubCfg.providers.zitadel.allowRegistration, false);
    assert.equal(pubCfg.providers.logto, undefined);
    assert.ok(!JSON.stringify(pubCfg).includes("SECRET_PAT_MUST_NOT_LEAK"));

    // Local auth-config enables zitadel registration; pocketid disabled without API key
    const locCfg = await (await fetch(`${gwBase}/api/auth-config`, { headers: { "X-Taskmaster-Access-Mode": "local" } })).json();
    assert.equal(locCfg.providers.zitadel.allowRegistration, true);
    assert.equal(locCfg.providers.pocketid.allowRegistration, false);

    // Public register-local for zitadel -> 404; unknown provider local -> 404; origin mismatch -> 502
    assert.equal((await fetch(`${gwBase}/api/register-local`, { method: "POST", headers: { "Content-Type": "application/json", "X-Taskmaster-Access-Mode": "public" }, body: JSON.stringify({ provider: "zitadel" }) })).status, 404);
    const regOk = await fetch(`${gwBase}/api/register-local`, {
      method: "POST", headers: { "Content-Type": "application/json", "X-Taskmaster-Access-Mode": "local" }, body: JSON.stringify({ provider: "zitadel" }),
    });
    assert.equal(regOk.status, 200);
    assert.equal((await regOk.json()).registerUrl, "https://zitadel.example/ui/v2/login/register?x=1");
    assert.equal((await fetch(`${gwBase}/api/register-local`, { method: "POST", headers: { "Content-Type": "application/json", "X-Taskmaster-Access-Mode": "local" }, body: JSON.stringify({ provider: "unknown" }) })).status, 404);
    assert.equal((await fetch(`${gwBase}/api/register-local`, { method: "POST", headers: { "Content-Type": "application/json", "X-Taskmaster-Access-Mode": "local" }, body: JSON.stringify({ provider: "badOrigin" }) })).status, 502);
    // Empty body defaults to pocketid -> 503 since no pocketIdApiKey configured
    assert.equal((await fetch(`${gwBase}/api/register-local`, { method: "POST", headers: { "X-Taskmaster-Access-Mode": "local" } })).status, 503);

    // /v1 token from zitadel passes multi verifier and reaches LM Studio with server API key only
    const lmRes = await fetch(`${gwBase}/v1/models`, { headers: { Authorization: `Bearer ${mkJwt("https://zitadel.example")}` } });
    assert.equal(lmRes.status, 200);
    assert.equal(lmHits[0], "Bearer sk-lm-server-secret");

    // requestLocalRegistration origin check per provider
    const cfgForWeb = { ...locCfg, providers: { ...locCfg.providers, logto: { issuer: "https://logto.example/oidc" } } };
    let sentBody = null;
    const regUrl = await requestLocalRegistration({
      authConfig: cfgForWeb, provider: "logto", pageHref: "https://taskmaster.example/",
      fetchImpl: async (u, opts) => { sentBody = JSON.parse(opts.body); return { ok: true, status: 200, json: async () => ({ registerUrl: "https://logto.example/oidc/auth?screen_hint=signup" }) }; },
    });
    assert.deepEqual(sentBody, { provider: "logto" });
    assert.equal(regUrl, "https://logto.example/oidc/auth?screen_hint=signup");
    await assert.rejects(
      requestLocalRegistration({
        authConfig: cfgForWeb, provider: "logto", pageHref: "https://taskmaster.example/",
        fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ registerUrl: "https://zitadel.example/wrong" }) }),
      }),
      /跳转地址校验失败/
    );

    // Full login flow per provider: startLogin -> PKCE storage -> callback exchange -> session -> logout revoke
    const ssStore = new Map();
    let assignedUrl = "";
    let session = null;
    let exchangedAt = null;
    const fakeIdToken = ["eyJhbGciOiJFUzI1NiJ9", Buffer.from(JSON.stringify({ sub: "u-logto", name: "MasterL" })).toString("base64url"), "s"].join(".");
    const fakeWin = {
      location: { href: "https://taskmaster.example/?provider=logto", origin: "https://taskmaster.example", pathname: "/", search: "?provider=logto", assign: (u) => { assignedUrl = u; } },
      history: { replaceState() {} },
      sessionStorage: { getItem: (k) => ssStore.get(k) ?? null, setItem: (k, v) => ssStore.set(k, v), removeItem: (k) => ssStore.delete(k) },
      fetch: async (u) => {
        if (String(u).endsWith("/api/auth-config")) {
          return { ok: true, json: async () => ({
            accessMode: "public", issuer: "https://pid.example", clientId: "pid-c",
            authorizationEndpoint: "https://pid.example/authorize", tokenEndpoint: "https://pid.example/token",
            providers: { logto: { name: "logto", label: "Logto", issuer: "https://logto.example/oidc", clientId: "logto-c",
              authorizationEndpoint: "https://logto.example/oidc/auth", tokenEndpoint: "https://logto.example/oidc/token",
              revocationEndpoint: "https://logto.example/oidc/revoke", scopes: "openid profile offline_access",
              extraParams: { resource: "https://taskmaster-api.local" } } },
          }) };
        }
        return { ok: true, status: 200, text: async () => { exchangedAt = u; return JSON.stringify({ access_token: fakeIdToken, refresh_token: "rt-logto", id_token: fakeIdToken, expires_in: 3600 }); } };
      },
    };
    let revoked = null;
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (u, opts) => {
      if (String(u).includes("/token")) {
        return { ok: true, status: 200, text: async () => { exchangedAt = u; return JSON.stringify({ access_token: fakeIdToken, refresh_token: "rt-logto", id_token: fakeIdToken, expires_in: 3600 }); } };
      }
      revoked = { u, body: String(opts.body) };
      return { ok: true, status: 200, text: async () => "" };
    };
    try {
      const flow = createLoginFlow({ getSession: () => session, saveSession: (s) => { session = s; }, updateAuthUi() {}, setStatus() {}, win: fakeWin, doc: { title: "T", getElementById: () => null } });
      await flow.startLogin("logto");
      const authUrl = new URL(assignedUrl);
      assert.equal(authUrl.origin + authUrl.pathname, "https://logto.example/oidc/auth");
      assert.equal(authUrl.searchParams.get("client_id"), "logto-c");
      assert.equal(authUrl.searchParams.get("resource"), "https://taskmaster-api.local");
      const state = authUrl.searchParams.get("state");
      fakeWin.location.search = `?code=abc123&state=${encodeURIComponent(state)}`;
      assert.equal(await flow.handleCallback(), true);
      assert.equal(exchangedAt, "https://logto.example/oidc/token");
      assert.equal(session.provider, "logto");
      assert.equal(session.tokenEndpoint, "https://logto.example/oidc/token");
      assert.equal(session.clientId, "logto-c");
      await flow.logout();
      assert.equal(revoked.u, "https://logto.example/oidc/revoke");
      assert.equal(session, null);
    } finally {
      globalThis.fetch = origFetch;
    }

    console.log("ALL multi-provider auth tests passed.");
  } finally {
    await Promise.all([close(gw), close(lmServer)]);
  }
}

main().catch((err) => { console.error(err); process.exit(1); });
