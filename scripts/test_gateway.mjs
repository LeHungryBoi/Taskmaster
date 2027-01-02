// Integration test of the real gateway with a mock Pocket ID JWKS endpoint and a mock LM Studio upstream.
// Verifies 401 handling, JWT verification, server-side LMSTUDIO_API_KEY injection, and static safety.

import http from "node:http";
import crypto from "node:crypto";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createGatewayServer } from "../server/app.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLIENT_ID = "test-client-id";
const LM_KEY = "sk-lm-test-secret-key-123";

function listen(server) {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
}
function close(server) {
  return new Promise((resolve) => server.close(resolve));
}

async function main() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: "jwk" }), kid: "k1", alg: "RS256", use: "sig" };

  const adminCalls = [];
  const PID_API_KEY = "pid-admin-api-key-secret-test-999";
  const issuerServer = http.createServer((req, res) => {
    if (req.url === "/.well-known/jwks.json") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ keys: [jwk] }));
    } else if (req.url.startsWith("/api/admin/users")) {
      adminCalls.push({ method: req.method, url: req.url, apiKey: req.headers["x-api-key"] });
      res.writeHead(200, { "Content-Type": "application/json" });
      if (req.method === "GET") {
        res.end(JSON.stringify({ data: [{ id: "u-master", username: "master" }] }));
      } else {
        res.end(JSON.stringify({ token: "OAT-LOCAL-REG-123" }));
      }
    } else {
      res.writeHead(404).end();
    }
  });
  const issuerPort = await listen(issuerServer);
  const issuer = `http://127.0.0.1:${issuerPort}`;

  const upstreamCalls = [];
  const lmServer = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      upstreamCalls.push({ method: req.method, url: req.url, auth: req.headers.authorization, body });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, path: req.url, data: { models: ["granite-tiny"] } }));
    });
  });
  const lmPort = await listen(lmServer);

  const gw = createGatewayServer({
    config: {
      issuer,
      clientId: CLIENT_ID,
      internalBaseUrl: issuer,
      pocketIdApiKey: PID_API_KEY,
      registerUsername: "master",
      registerTtl: "30m",
      jwksUrl: `${issuer}/.well-known/jwks.json`,
      lmStudioBaseUrl: `http://127.0.0.1:${lmPort}/v1`,
      lmStudioApiKey: LM_KEY,
      basePath: "/taskmaster",
      webDir: path.join(ROOT, "web"),
    },
  });
  const gwPort = await listen(gw);
  const base = `http://127.0.0.1:${gwPort}`;

  try {
    // 1. Missing token -> 401, never reaches LM Studio
    const r1 = await fetch(`${base}/taskmaster/v1/models`);
    assert.equal(r1.status, 401);
    assert.equal(upstreamCalls.length, 0);

    // 2. Wrong token -> 401
    const r2 = await fetch(`${base}/taskmaster/v1/chat/completions`, {
      method: "POST", headers: { Authorization: "Bearer garbage" }, body: "{}",
    });
    assert.equal(r2.status, 401);
    assert.equal(upstreamCalls.length, 0);

    // 3. Valid Pocket ID access token -> upstream called with LM Studio API key, never the Pocket ID token
    const now = Math.floor(Date.now() / 1000);
    const payload = { iss: issuer, aud: [CLIENT_ID, issuer], client_id: CLIENT_ID, sub: "u1", exp: now + 600, scope: "openid", scp: ["openid"] };
    const header = Buffer.from(JSON.stringify({ alg: "RS256", kid: "k1", typ: "at+jwt" })).toString("base64url");
    const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
    const sig = crypto.sign("sha256", Buffer.from(`${header}.${body}`), privateKey).toString("base64url");
    const accessToken = `${header}.${body}.${sig}`;

    const r3 = await fetch(`${base}/taskmaster/v1/models`, { headers: { Authorization: `Bearer ${accessToken}` } });
    assert.equal(r3.status, 200);
    assert.equal(upstreamCalls.length, 1);
    assert.equal(upstreamCalls[0].auth, `Bearer ${LM_KEY}`);
    assert.equal(upstreamCalls[0].url, "/v1/models");
    assert.ok(!JSON.stringify(r3.headers).includes(LM_KEY));

    // 4. Non-allowlisted LM Studio path (admin/model-management) rejected even with valid token
    const r4 = await fetch(`${base}/taskmaster/v1/internal/model/load`, {
      method: "POST", headers: { Authorization: `Bearer ${accessToken}` }, body: "{}",
    });
    assert.equal(r4.status, 404);
    assert.equal(upstreamCalls.length, 1, "Disallowed path must not reach upstream");

    // 5. /api/auth-config exposes public values + Caddy-classified accessMode, never API keys
    const pubRes = await fetch(`${base}/taskmaster/api/auth-config`, {
      headers: { "X-Taskmaster-Access-Mode": "public" },
    });
    assert.equal(pubRes.headers.get("cache-control"), "no-store");
    const pubCfg = await pubRes.json();
    assert.equal(pubCfg.clientId, CLIENT_ID);
    assert.equal(pubCfg.issuer, issuer);
    assert.equal(pubCfg.accessMode, "public");
    assert.equal(pubCfg.allowRegistration, false);
    assert.ok(!JSON.stringify(pubCfg).includes(LM_KEY));
    assert.ok(!JSON.stringify(pubCfg).includes(PID_API_KEY));

    const locRes = await fetch(`${base}/taskmaster/api/auth-config`, {
      headers: { "X-Taskmaster-Access-Mode": "local" },
    });
    assert.equal(locRes.headers.get("cache-control"), "no-store");
    const locCfg = await locRes.json();
    assert.equal(locCfg.accessMode, "local");
    assert.equal(locCfg.allowRegistration, true);
    assert.ok(!JSON.stringify(locCfg).includes(PID_API_KEY));

    // 5b. Local passkey registration endpoint: 404 for public, OAT link for local, key stays server-side
    const regPub = await fetch(`${base}/taskmaster/api/register-local`, {
      method: "POST",
      headers: { "X-Taskmaster-Access-Mode": "public" },
    });
    assert.equal(regPub.status, 404);
    assert.equal(regPub.headers.get("cache-control"), "no-store");
    assert.equal(adminCalls.length, 0, "Public client must never trigger admin OAT minting");

    const regLoc = await fetch(`${base}/taskmaster/api/register-local`, {
      method: "POST",
      headers: { "X-Taskmaster-Access-Mode": "local" },
    });
    assert.equal(regLoc.status, 200);
    assert.equal(regLoc.headers.get("cache-control"), "no-store");
    const regBody = await regLoc.json();
    assert.equal(regBody.registerUrl, `${issuer}/lc/OAT-LOCAL-REG-123?redirect=${encodeURIComponent("/signup/add-passkey")}`);
    assert.equal(adminCalls.length, 2);
    assert.ok(adminCalls.every((c) => c.apiKey === PID_API_KEY));
    assert.ok(!JSON.stringify(regBody).includes(PID_API_KEY));

    // 6. Static files served at /taskmaster/ and /, dotfiles blocked
    const html = await (await fetch(`${base}/taskmaster/`)).text();
    assert.ok(html.includes("Taskmaster"));
    const dot = await fetch(`${base}/taskmaster/.env`);
    assert.equal(dot.status, 404);

    console.log("ALL gateway integration tests passed.");
  } finally {
    await Promise.all([close(gw), close(lmServer), close(issuerServer)]);
  }
}

main().catch((err) => { console.error(err); process.exit(1); });
