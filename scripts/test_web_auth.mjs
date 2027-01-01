// Unit tests for web/auth.js (PKCE S256, authorize URL, code exchange, refresh rotation) and .env handling.

import assert from "node:assert/strict";
import {
  createPkcePair,
  deriveCodeChallenge,
  buildAuthorizeUrl,
  exchangeCodeForTokens,
  refreshAccessToken,
  isSessionUsable,
  buildRedirectUri,
  decodeJwtPayload,
} from "../web/auth.js";
import { parseDotEnv } from "../server/config.js";
import { upsertEnvText } from "./setup-pocket-id.mjs";

const RFC_VERIFIER = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
const RFC_CHALLENGE = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";

async function main() {
  assert.equal(await deriveCodeChallenge(RFC_VERIFIER), RFC_CHALLENGE, "RFC 7636 Appendix B S256 vector");

  const pair = await createPkcePair();
  assert.ok(pair.codeVerifier.length >= 43 && pair.codeVerifier.length <= 128);
  assert.notEqual(pair.codeVerifier, pair.codeChallenge);

  const url = new URL(buildAuthorizeUrl({
    authorizationEndpoint: "http://localhost:1411/authorize",
    clientId: "client-123",
    redirectUri: "http://localhost:18081/",
    scopes: "openid profile offline_access",
    state: "s".repeat(43),
    codeChallenge: pair.codeChallenge,
  }));
  assert.equal(url.searchParams.get("response_type"), "code");
  assert.equal(url.searchParams.get("client_id"), "client-123");
  assert.equal(url.searchParams.get("redirect_uri"), "http://localhost:18081/");
  assert.equal(url.searchParams.get("code_challenge_method"), "S256");
  assert.equal(url.searchParams.get("code_challenge"), pair.codeChallenge);
  assert.equal(url.searchParams.get("scope"), "openid profile offline_access");

  const fakeIdToken = [
    "eyJhbGciOiJSUzI1NiJ9",
    Buffer.from(JSON.stringify({ sub: "u1", name: "主人 Master", preferred_username: "master" })).toString("base64url"),
    "sig",
  ].join(".");
  assert.equal(decodeJwtPayload(fakeIdToken).name, "主人 Master");

  let capturedBody = null;
  const mockFetch = async (urlStr, opts) => {
    assert.equal(urlStr, "http://localhost:1411/api/oidc/token");
    capturedBody = new URLSearchParams(opts.body);
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        access_token: fakeIdToken,
        refresh_token: "rt-2",
        id_token: fakeIdToken,
        expires_in: 3600,
        token_type: "Bearer",
      }),
    };
  };

  const session = await exchangeCodeForTokens({
    tokenEndpoint: "http://localhost:1411/api/oidc/token",
    clientId: "client-123",
    code: "the-code",
    redirectUri: "http://localhost:18081/",
    codeVerifier: pair.codeVerifier,
    fetchImpl: mockFetch,
  });
  assert.equal(capturedBody.get("grant_type"), "authorization_code");
  assert.equal(capturedBody.get("code_verifier"), pair.codeVerifier);
  assert.equal(capturedBody.has("client_secret"), false, "Public client must not send client_secret");
  assert.equal(session.refreshToken, "rt-2");
  assert.equal(session.user.name, "主人 Master");
  assert.ok(isSessionUsable(session));

  const refreshed = await refreshAccessToken({
    tokenEndpoint: "http://localhost:1411/api/oidc/token",
    clientId: "client-123",
    refreshToken: "rt-old",
    fetchImpl: mockFetch,
  });
  assert.equal(capturedBody.get("grant_type"), "refresh_token");
  assert.equal(capturedBody.get("refresh_token"), "rt-old");
  assert.equal(refreshed.refreshToken, "rt-2", "Refresh token rotation respected");

  assert.equal(buildRedirectUri({ origin: "http://localhost:18081", pathname: "/taskmaster" }), "http://localhost:18081/taskmaster/");
  assert.equal(buildRedirectUri({ origin: "http://localhost:18081", pathname: "/index.html" }), "http://localhost:18081/");

  const envObj = parseDotEnv('LMSTUDIO_API_KEY=sk-secret\nPOCKET_ID_ISSUER="https://old.example"\n# comment\n');
  assert.equal(envObj.LMSTUDIO_API_KEY, "sk-secret");
  const updated = upsertEnvText("LMSTUDIO_API_KEY=sk-secret\n", { POCKET_ID_ISSUER: "https://new.example" });
  assert.ok(updated.includes("LMSTUDIO_API_KEY=sk-secret"));
  assert.ok(updated.includes("POCKET_ID_ISSUER=https://new.example"));

  console.log("ALL web/auth.js unit tests passed.");
}

main().catch((err) => { console.error(err); process.exit(1); });
