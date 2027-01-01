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

  const issuerServer = http.createServer((req, res) => {
    if (req.url === "/.well-known/jwks.json") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ keys: [jwk] }));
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

    // 5. /api/auth-config exposes only public values
    const cfgRes = await fetch(`${base}/taskmaster/api/auth-config`);
    const cfg = await cfgRes.json();
    assert.equal(cfg.clientId, CLIENT_ID);
    assert.equal(cfg.issuer, issuer);
    assert.ok(!JSON.stringify(cfg).includes(LM_KEY));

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
