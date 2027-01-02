// Offline unit tests for server/logto.js (no network required).
// Run: node scripts/test_logto_provider.mjs

import assert from "node:assert/strict";
import crypto from "node:crypto";
import { readLogtoConfig, createLogtoProvider } from "../server/logto.js";
import { TokenVerifyError } from "../server/jwt-verifier.js";

const ISSUER = "https://logto.eating-shits.dynv6.net/oidc";
const ENDPOINT = "https://logto.eating-shits.dynv6.net";
const INTERNAL = "http://127.0.0.1:13101";
const CLIENT_ID = "yztvknv0ygjxi2lwy5v9t"; // 结构参考 cuteboi 实测 SPA client id
const RESOURCE = "https://taskmaster-api.local";

const tests = [];
function test(name, fn) { tests.push({ name, fn }); }

function b64urlJson(obj) {
  return Buffer.from(JSON.stringify(obj)).toString("base64url");
}

function makeEcKeyPair(curve = "P-384") {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: curve });
  return { publicKey, privateKey, jwk: { ...publicKey.export({ format: "jwk" }), kid: "test-key-1", alg: curve === "P-384" ? "ES384" : "ES256", use: "sig" } };
}

function signJwtES(privateKey, alg, payload, kid = "test-key-1", typ = "at+jwt") {
  const header = { alg, typ, kid };
  const input = `${b64urlJson(header)}.${b64urlJson(payload)}`;
  const digest = alg === "ES384" ? "sha384" : "sha256";
  const sig = crypto.sign(digest, Buffer.from(input), { key: privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url");
  return `${input}.${sig}`;
}

function jsonResponse(data, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() { return data; },
    async text() { return JSON.stringify(data); },
  };
}

async function expectVerifyError(promise, expectedCode) {
  let caught = null;
  try { await promise; } catch (err) { caught = err; }
  assert.ok(caught instanceof TokenVerifyError, `Expected TokenVerifyError, got ${caught}`);
  assert.equal(caught.code, expectedCode);
  assert.equal(typeof caught.code, "string");
}

test("readLogtoConfig returns null when issuer/endpoint or client_id missing", () => {
  assert.equal(readLogtoConfig({}), null);
  assert.equal(readLogtoConfig({ LOGTO_ENDPOINT: ENDPOINT }), null);
  assert.equal(readLogtoConfig({ LOGTO_ISSUER: ISSUER }), null);
  assert.equal(readLogtoConfig({ LOGTO_CLIENT_ID: CLIENT_ID }), null);
});

test("readLogtoConfig derives issuer from LOGTO_ENDPOINT and applies defaults", () => {
  const cfg = readLogtoConfig({ LOGTO_ENDPOINT: `${ENDPOINT}/`, LOGTO_CLIENT_ID: ` ${CLIENT_ID} ` });
  assert.equal(cfg.issuer, ISSUER);
  assert.equal(cfg.endpoint, ENDPOINT);
  assert.equal(cfg.clientId, CLIENT_ID);
  assert.equal(cfg.internalUrl, ENDPOINT);
  assert.equal(cfg.scopes, "openid profile email offline_access");
  assert.equal(cfg.adminUsername, "master");

  const cfg2 = readLogtoConfig({
    LOGTO_ISSUER: `${ISSUER}/`,
    LOGTO_ENDPOINT: `${ENDPOINT}/`,
    LOGTO_CLIENT_ID: CLIENT_ID,
    LOGTO_INTERNAL_URL: `${INTERNAL}/`,
    LOGTO_SCOPES: "openid profile",
    LOGTO_RESOURCE: `${RESOURCE}/`,
    LOGTO_ADMIN_USERNAME: "custom-admin",
  });
  assert.equal(cfg2.issuer, ISSUER);
  assert.equal(cfg2.internalUrl, INTERNAL);
  assert.equal(cfg2.scopes, "openid profile");
  assert.equal(cfg2.resource, RESOURCE);
  assert.equal(cfg2.adminUsername, "custom-admin");
});

test("createLogtoProvider is synchronous and exposes full contract fields", () => {
  const cfg = readLogtoConfig({ LOGTO_ISSUER: ISSUER, LOGTO_CLIENT_ID: CLIENT_ID, LOGTO_INTERNAL_URL: INTERNAL, LOGTO_RESOURCE: RESOURCE });
  const p = createLogtoProvider(cfg);
  assert.equal(typeof p.verifyAccessToken, "function");
  assert.equal(typeof p.mintLocalRegisterUrl, "function");
  assert.equal(p.name, "logto");
  assert.equal(p.label, "Logto");
  assert.equal(p.issuer, ISSUER);
  assert.equal(p.clientId, CLIENT_ID);
  assert.equal(p.authorizationEndpoint, `${ISSUER}/auth`);
  assert.equal(p.tokenEndpoint, `${ISSUER}/token`);
  assert.equal(p.endSessionEndpoint, `${ISSUER}/session/end`);
  assert.equal(p.revocationEndpoint, `${ISSUER}/token/revocation`);
  assert.equal(p.scopes, "openid profile email offline_access");
  assert.deepEqual(p.extraParams, { resource: RESOURCE });
  assert.equal(p.allowRegistration, true);
  assert.ok(typeof p.registrationLabel === "string" && p.registrationLabel.length > 0);
  assert.ok(typeof p.registrationHint === "string" && p.registrationHint.length > 0);
  assert.ok(typeof p.description === "string" && p.description.length > 0);
  assert.equal(new URL(p.signupUrl).origin, ENDPOINT);

  const noRes = createLogtoProvider(readLogtoConfig({ LOGTO_ENDPOINT: ENDPOINT, LOGTO_CLIENT_ID: CLIENT_ID }));
  assert.deepEqual(noRes.extraParams, {});
});

test("verifyAccessToken verifies ES384 resource JWT via internal JWKS and caches keys", async () => {
  const { privateKey, jwk } = makeEcKeyPair("P-384");
  const calls = [];
  const fetchMock = async (url) => {
    calls.push(String(url));
    if (String(url) === `${INTERNAL}/oidc/jwks`) return jsonResponse({ keys: [jwk] });
    throw new Error("Unexpected fetch URL: " + url);
  };
  const provider = createLogtoProvider(
    readLogtoConfig({ LOGTO_ISSUER: ISSUER, LOGTO_CLIENT_ID: CLIENT_ID, LOGTO_INTERNAL_URL: INTERNAL, LOGTO_RESOURCE: RESOURCE }),
    { fetchImpl: fetchMock }
  );

  // 字段结构来自 cuteboi v1.47.0 真实解码的 resource JWT（scope 是 API scope 字符串，不含 openid）
  const now = Math.floor(Date.now() / 1000);
  const token = signJwtES(privateKey, "ES384", {
    acr: "urn:logto:acr:1fa",
    amr: ["pwd"],
    auth_time: now - 10,
    jti: "test-jti-123",
    sub: "tkscds6ejcwd",
    iat: now,
    exp: now + 3600,
    scope: "read",
    client_id: CLIENT_ID,
    iss: ISSUER,
    aud: RESOURCE,
  });

  const claims = await provider.verifyAccessToken(token);
  assert.equal(claims.sub, "tkscds6ejcwd");
  assert.equal(claims.client_id, CLIENT_ID);
  assert.deepEqual(claims.aud, RESOURCE);

  // 第二次验证应命中缓存，不再请求 JWKS
  await provider.verifyAccessToken(token);
  assert.equal(calls.filter((u) => u.endsWith("/oidc/jwks")).length, 1);
});

test("verifyAccessToken verifies ES256 JWT via shared verifyJwtSignature and array aud", async () => {
  const { privateKey, jwk } = makeEcKeyPair("P-256");
  const fetchMock = async () => jsonResponse({ keys: [jwk] });
  const provider = createLogtoProvider(
    readLogtoConfig({ LOGTO_ISSUER: ISSUER, LOGTO_CLIENT_ID: CLIENT_ID, LOGTO_INTERNAL_URL: INTERNAL }),
    { fetchImpl: fetchMock }
  );
  const now = Math.floor(Date.now() / 1000);
  const token = signJwtES(privateKey, "ES256", {
    sub: "user-es256-1", iss: ISSUER, aud: [CLIENT_ID], azp: CLIENT_ID, client_id: CLIENT_ID,
    exp: now + 600, scope: "openid", iat: now,
  }, "test-key-1");
  const claims = await provider.verifyAccessToken(token);
  assert.equal(claims.sub, "user-es256-1");
});

test("JWT verification rejects bad signature, iss, exp, nbf, aud, client_id, sub and alg", async () => {
  const { privateKey, jwk } = makeEcKeyPair("P-384");
  const other = makeEcKeyPair("P-384");
  const provider = createLogtoProvider(
    readLogtoConfig({ LOGTO_ISSUER: ISSUER, LOGTO_CLIENT_ID: CLIENT_ID, LOGTO_INTERNAL_URL: INTERNAL, LOGTO_RESOURCE: RESOURCE }),
    { fetchImpl: async () => jsonResponse({ keys: [jwk] }) }
  );
  const now = Math.floor(Date.now() / 1000);
  const base = { sub: "user1", iss: ISSUER, aud: RESOURCE, client_id: CLIENT_ID, iat: now, exp: now + 600, scope: "read" };

  // 坏签名：用另一把私钥签发，kid 相同
  await expectVerifyError(provider.verifyAccessToken(signJwtES(other.privateKey, "ES384", base)), "invalid_signature");
  // 篡改 payload 后不重签（保持原签名段，签名不匹配）
  const valid = signJwtES(privateKey, "ES384", base);
  const parts = valid.split(".");
  const tampered = `${parts[0]}.${b64urlJson({ ...base, sub: "attacker" })}.${parts[2]}`;
  await expectVerifyError(provider.verifyAccessToken(tampered), "invalid_signature");
  // iss 错误
  await expectVerifyError(provider.verifyAccessToken(signJwtES(privateKey, "ES384", { ...base, iss: "https://evil.example/oidc" })), "invalid_issuer");
  // exp 过期
  await expectVerifyError(provider.verifyAccessToken(signJwtES(privateKey, "ES384", { ...base, exp: now - 3600 })), "token_expired");
  // nbf 尚未生效
  await expectVerifyError(provider.verifyAccessToken(signJwtES(privateKey, "ES384", { ...base, nbf: now + 3600 })), "token_not_yet_valid");
  // aud 不包含 API resource
  await expectVerifyError(provider.verifyAccessToken(signJwtES(privateKey, "ES384", { ...base, aud: "https://other-api.local" })), "invalid_audience");
  // client_id 不是本 SPA 应用
  await expectVerifyError(provider.verifyAccessToken(signJwtES(privateKey, "ES384", { ...base, client_id: "another-client" })), "invalid_client");
  // 机器凭据 / 空 sub
  await expectVerifyError(provider.verifyAccessToken(signJwtES(privateKey, "ES384", { ...base, sub: CLIENT_ID })), "invalid_subject");
  await expectVerifyError(provider.verifyAccessToken(signJwtES(privateKey, "ES384", { ...base, sub: "" })), "invalid_subject");
  // alg 不在白名单
  const noneJwt = `${b64urlJson({ alg: "none", kid: "test-key-1" })}.${b64urlJson(base)}.`;
  await expectVerifyError(provider.verifyAccessToken(noneJwt), "unsupported_alg");
  // 非三段畸形 token 走 introspection 假路径时主动拒绝坏字符串
  await expectVerifyError(provider.verifyAccessToken(""), "token_malformed");
});

test("verifyAccessToken verifies opaque token via introspection bound to client_id/iss/exp/openid", async () => {
  const bodyRequests = [];
  const now = Math.floor(Date.now() / 1000);
  const fetchMock = async (url, opts = {}) => {
    assert.equal(String(url), `${INTERNAL}/oidc/token/introspection`);
    assert.equal(opts.method, "POST");
    bodyRequests.push(String(opts.body));
    return jsonResponse({
      active: true, sub: "tkscds6ejcwd", client_id: CLIENT_ID, iss: ISSUER, exp: now + 3600,
      iat: now, scope: "openid profile email", token_type: "Bearer", amr: ["pwd"], acr: "urn:logto:acr:1fa",
    });
  };
  const provider = createLogtoProvider(
    readLogtoConfig({ LOGTO_ISSUER: ISSUER, LOGTO_CLIENT_ID: CLIENT_ID, LOGTO_INTERNAL_URL: INTERNAL }),
    { fetchImpl: fetchMock }
  );
  const claims = await provider.verifyAccessToken("opaqueTokenValue1234567890-_abcdefg");
  assert.equal(claims.sub, "tkscds6ejcwd");
  const params = new URLSearchParams(bodyRequests[0]);
  assert.equal(params.get("client_id"), CLIENT_ID);
  assert.equal(params.get("token"), "opaqueTokenValue1234567890-_abcdefg");
});

test("opaque token introspection rejects inactive, wrong client/iss/exp/scope, and HTTP failure", async () => {
  const now = Math.floor(Date.now() / 1000);
  const base = { active: true, sub: "user-1", client_id: CLIENT_ID, iss: ISSUER, exp: now + 600, scope: "openid profile", token_type: "Bearer" };
  let mode = "ok";
  const fetchMock = async () => {
    if (mode === "http500") return jsonResponse({}, 500);
    const overrides = JSON.parse(mode);
    return jsonResponse({ ...base, ...overrides });
  };
  const provider = createLogtoProvider(
    readLogtoConfig({ LOGTO_ISSUER: ISSUER, LOGTO_CLIENT_ID: CLIENT_ID, LOGTO_INTERNAL_URL: INTERNAL }),
    { fetchImpl: fetchMock }
  );
  const opaque = "x".repeat(43);

  mode = JSON.stringify({ active: false });
  await expectVerifyError(provider.verifyAccessToken(opaque), "token_inactive");
  mode = JSON.stringify({ client_id: "other-client-id" });
  await expectVerifyError(provider.verifyAccessToken(opaque), "invalid_client");
  mode = JSON.stringify({ iss: "https://other.example/oidc" });
  await expectVerifyError(provider.verifyAccessToken(opaque), "invalid_issuer");
  mode = JSON.stringify({ exp: now - 120 });
  await expectVerifyError(provider.verifyAccessToken(opaque), "token_expired");
  mode = JSON.stringify({ scope: "profile email" });
  await expectVerifyError(provider.verifyAccessToken(opaque), "insufficient_scope");
  mode = "http500";
  await expectVerifyError(provider.verifyAccessToken(opaque), "introspection_unavailable");
});

test("mintLocalRegisterUrl returns public-origin passkey URL without network calls", async () => {
  const fetchMock = async () => { throw new Error("mintLocalRegisterUrl should not need network"); };
  const provider = createLogtoProvider(
    readLogtoConfig({ LOGTO_ISSUER: ISSUER, LOGTO_CLIENT_ID: CLIENT_ID, LOGTO_RESOURCE: RESOURCE }),
    { fetchImpl: fetchMock }
  );
  const url = await provider.mintLocalRegisterUrl();
  assert.equal(new URL(url).origin, ENDPOINT);
  assert.equal(new URL(provider.issuer).origin, ENDPOINT);
  assert.equal(new URL(url).pathname, "/account/passkey/add");
});

let passed = 0;
for (const { name, fn } of tests) {
  try {
    await fn();
    passed++;
    console.log(`ok - ${name}`);
  } catch (err) {
    console.error(`not ok - ${name}`);
    console.error(err);
    process.exitCode = 1;
  }
}
console.log(`\n${passed}/${tests.length} tests passed`);
if (passed !== tests.length) process.exit(1);
