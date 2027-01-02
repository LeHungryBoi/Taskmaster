// server/zitadel.js 离线单元测试：自签 RS256 JWT + mock fetchImpl（JWKS / 管理 API），不访问任何网络。
// 运行：node scripts/test_zitadel_provider.mjs（Node 20+）

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readZitadelConfig, createZitadelProvider } from "../server/zitadel.js";
import { TokenVerifyError } from "../server/jwt-verifier.js";

const ISSUER = "https://zitadel.eating-shits.dynv6.net";
const CLIENT_ID = "406656885320581381";
const PROJECT_ID = "406655934354555141";
const KID = "test-rsa-key-1";

const { privateKey, publicKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: "jwk" }), kid: KID, alg: "RS256", use: "sig" };

function b64url(obj) {
  return Buffer.from(JSON.stringify(obj)).toString("base64url");
}

function signJwt({ header = {}, payload = {}, key = privateKey } = {}) {
  const fullHeader = { alg: "RS256", kid: KID, typ: "JWT", ...header };
  const signingInput = `${b64url(fullHeader)}.${b64url(payload)}`;
  const sig = crypto.sign("sha256", Buffer.from(signingInput), key).toString("base64url");
  return `${signingInput}.${sig}`;
}

function basePayload(overrides = {}) {
  const now = Math.floor(Date.now() / 1000);
  return {
    iss: ISSUER,
    sub: "406655934355013893",
    aud: [CLIENT_ID, "406655938146074885", PROJECT_ID],
    exp: now + 3600,
    iat: now,
    nbf: now - 1,
    client_id: CLIENT_ID,
    jti: `test-jti-${Math.random()}`,
    ...overrides,
  };
}

function jsonResponse(body, status = 200) {
  const text = JSON.stringify(body);
  return { ok: status >= 200 && status < 300, status, text: async () => text, json: async () => JSON.parse(text) };
}

async function expectVerifyError(promise, code) {
  let caught = null;
  try { await promise; } catch (err) { caught = err; }
  assert.ok(caught, `Expected TokenVerifyError(${code}) but nothing was thrown`);
  assert.ok(caught instanceof TokenVerifyError, `Expected TokenVerifyError, got ${caught.name}: ${caught.message}`);
  assert.equal(caught.code, code, `Expected code ${code}, got ${caught.code} (${caught.message})`);
}

async function testConfig() {
  // 1. 缺失 issuer 或 client_id 返回 null
  assert.equal(readZitadelConfig({}), null);
  assert.equal(readZitadelConfig({ ZITADEL_ISSUER: ISSUER }), null);
  assert.equal(readZitadelConfig({ ZITADEL_CLIENT_ID: CLIENT_ID }), null);
  assert.equal(readZitadelConfig({ ZITADEL_ISSUER: "   ", ZITADEL_CLIENT_ID: CLIENT_ID }), null);

  // 2. 完整读取与默认值、去末尾斜杠
  const cfg1 = readZitadelConfig({
    ZITADEL_ISSUER: `${ISSUER}/`,
    ZITADEL_CLIENT_ID: CLIENT_ID,
  });
  assert.equal(cfg1.issuer, ISSUER);
  assert.equal(cfg1.internalUrl, ISSUER);
  assert.equal(cfg1.scopes, "openid profile email offline_access");
  assert.equal(cfg1.registerUsername, "master");
  assert.deepEqual(cfg1.extraParams, {});

  const cfg2 = readZitadelConfig({
    ZITADEL_ISSUER: ISSUER,
    ZITADEL_CLIENT_ID: CLIENT_ID,
    ZITADEL_INTERNAL_URL: "http://127.0.0.1:14121/",
    ZITADEL_SCOPES: "openid email",
    ZITADEL_PROJECT_ID: PROJECT_ID,
    ZITADEL_AUDIENCE: "my-aud",
    ZITADEL_REGISTER_USERNAME: "alice",
  });
  assert.equal(cfg2.internalUrl, "http://127.0.0.1:14121");
  assert.equal(cfg2.scopes, "openid email");
  assert.equal(cfg2.registerUsername, "alice");
  assert.deepEqual(cfg2.extraParams, { audience: "my-aud" });

  // 3. PAT 从 ZITADEL_PAT_FILE 与 ZITADEL_ENV_FILE 读取（及优先级）
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "zitadel-test-"));
  try {
    const patFile = path.join(tmp, "pat.txt");
    fs.writeFileSync(patFile, "  file-pat-token-123\n");
    const cfgPatFile = readZitadelConfig({
      ZITADEL_ISSUER: ISSUER,
      ZITADEL_CLIENT_ID: CLIENT_ID,
      ZITADEL_PAT_FILE: patFile,
      ZITADEL_ENV_FILE: path.join(tmp, "nonexistent.env"), // 禁用默认路径干扰
    });
    assert.equal(cfgPatFile.pat, "file-pat-token-123");

    const envFile = path.join(tmp, "zitadel.env");
    fs.writeFileSync(envFile, `# comment\nZITADEL_PAT="env-pat-secret-456"\nOTHER="a b"\n`);
    const cfgEnvFile = readZitadelConfig({
      ZITADEL_ISSUER: ISSUER,
      ZITADEL_CLIENT_ID: CLIENT_ID,
      ZITADEL_ENV_FILE: envFile,
      ZITADEL_PAT_FILE: path.join(tmp, "missing.pat"),
    });
    assert.equal(cfgEnvFile.pat, "env-pat-secret-456");

    const cfgEnvOverride = readZitadelConfig({
      ZITADEL_ISSUER: ISSUER,
      ZITADEL_CLIENT_ID: CLIENT_ID,
      ZITADEL_ENV_FILE: envFile,
      ZITADEL_PAT: "explicit-pat-789",
    });
    assert.equal(cfgEnvOverride.pat, "explicit-pat-789");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

async function testVerify() {
  let jwksCalls = 0;
  let seenJwksHeaders = null;
  const fetchImpl = async (url, init = {}) => {
    assert.equal(String(url), "http://127.0.0.1:14121/oauth/v2/keys", "JWKS 必须从 internalUrl 拉取");
    seenJwksHeaders = init.headers || {};
    jwksCalls += 1;
    return jsonResponse({ keys: [jwk] });
  };

  const cfg = readZitadelConfig({
    ZITADEL_ISSUER: ISSUER,
    ZITADEL_CLIENT_ID: CLIENT_ID,
    ZITADEL_INTERNAL_URL: "http://127.0.0.1:14121",
    ZITADEL_PAT: "dummy-pat-for-tests",
  });
  const provider = createZitadelProvider(cfg, { fetchImpl });

  // 静态契约字段
  assert.equal(provider.name, "zitadel");
  assert.equal(provider.label, "ZITADEL");
  assert.equal(provider.issuer, ISSUER);
  assert.equal(provider.clientId, CLIENT_ID);
  assert.equal(provider.authorizationEndpoint, `${ISSUER}/oauth/v2/authorize`);
  assert.equal(provider.tokenEndpoint, `${ISSUER}/oauth/v2/token`);
  assert.equal(provider.endSessionEndpoint, `${ISSUER}/oidc/v1/end_session`);
  assert.equal(provider.revocationEndpoint, `${ISSUER}/oauth/v2/revoke`);
  assert.equal(provider.allowRegistration, true);
  assert.equal(typeof provider.registrationLabel, "string");
  assert.ok(provider.registrationLabel.length > 0);
  assert.equal(typeof provider.registrationHint, "string");
  assert.equal(new URL(provider.signupUrl).origin, ISSUER);
  assert.equal(typeof provider.description, "string");
  assert.equal(typeof provider.verifyAccessToken, "function");
  assert.equal(typeof provider.mintLocalRegisterUrl, "function");

  // 真实形态 token（typ=JWT、无 scope claim、aud 数组、client_id、数字 sub）验签通过
  const realShapeToken = signJwt({ payload: basePayload() });
  const claims = await provider.verifyAccessToken(realShapeToken);
  assert.equal(claims.client_id, CLIENT_ID);
  assert.equal(claims.sub, "406655934355013893");
  assert.ok(jwksCalls >= 1);
  assert.equal(seenJwksHeaders["X-Forwarded-Host"], new URL(ISSUER).host);
  assert.equal(seenJwksHeaders["X-Forwarded-Proto"], "https");

  // 缓存生效：未过期不重复拉 JWKS
  const callsAfterFirst = jwksCalls;
  await provider.verifyAccessToken(realShapeToken);
  assert.equal(jwksCalls, callsAfterFirst, "JWKS 应在 TTL 内命中缓存");

  // 有 scope claim 且含 openid 也通过
  await provider.verifyAccessToken(signJwt({ header: { typ: "at+jwt" }, payload: basePayload({ scope: "openid profile email offline_access" }) }));
  // scope 存在但缺 openid 则拒绝
  await expectVerifyError(provider.verifyAccessToken(signJwt({ payload: basePayload({ scope: "profile email" }) })), "insufficient_scope");

  // 错误签名（用另一把 RSA 私钥签）
  const otherKey = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
  await expectVerifyError(provider.verifyAccessToken(signJwt({ payload: basePayload(), key: otherKey })), "invalid_signature");

  // alg 白名单拒绝 none / HS256
  const noneHeader = b64url({ alg: "none", typ: "JWT" });
  const noneToken = `${noneHeader}.${b64url(basePayload())}.`;
  await expectVerifyError(provider.verifyAccessToken(noneToken), "unsupported_alg");
  await expectVerifyError(provider.verifyAccessToken(signJwt({ header: { alg: "HS256" }, payload: basePayload() })), "unsupported_alg");

  // 错误 iss / 过期 / 过远 nbf / 错误 aud / 错误 client_id / 非法 sub / 非法 typ / 未知 kid
  await expectVerifyError(provider.verifyAccessToken(signJwt({ payload: basePayload({ iss: "https://evil.example.com" }) })), "invalid_issuer");
  const now = Math.floor(Date.now() / 1000);
  await expectVerifyError(provider.verifyAccessToken(signJwt({ payload: basePayload({ exp: now - 120 }) })), "token_expired");
  await expectVerifyError(provider.verifyAccessToken(signJwt({ payload: basePayload({ nbf: now + 120 }) })), "token_not_yet_valid");
  await expectVerifyError(provider.verifyAccessToken(signJwt({ payload: basePayload({ aud: [PROJECT_ID] }) })), "invalid_audience");
  await expectVerifyError(provider.verifyAccessToken(signJwt({ payload: basePayload({ client_id: "other-client" }) })), "invalid_client");
  await expectVerifyError(provider.verifyAccessToken(signJwt({ payload: basePayload({ sub: "" }) })), "invalid_subject");
  await expectVerifyError(provider.verifyAccessToken(signJwt({ payload: basePayload({ sub: "client-machine" }) })), "invalid_subject");
  await expectVerifyError(provider.verifyAccessToken(signJwt({ header: { typ: "dpop+jwt" }, payload: basePayload() })), "invalid_token_type");
  await expectVerifyError(provider.verifyAccessToken(signJwt({ header: { kid: "missing-kid" }, payload: basePayload() })), "unknown_kid");

  // kid 轮换刷新：缓存 TTL 内出现新 kid，cooldown=0 时触发强制重新拉取 JWKS
  const second = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  const secondJwk = { ...second.publicKey.export({ format: "jwk" }), kid: "rotated-key-2", alg: "RS256" };
  const rotatingFetch = async () => jsonResponse({ keys: rotatingFetch.keys });
  rotatingFetch.keys = [jwk];
  const rotCfg = { ...cfg, kidRefetchCooldownMs: 0 };
  const rotProvider = createZitadelProvider(rotCfg, { fetchImpl: rotatingFetch });
  await rotProvider.verifyAccessToken(realShapeToken);
  rotatingFetch.keys = [jwk, secondJwk];
  // 用第二把私钥正确签名新 kid token
  const h = b64url({ alg: "RS256", kid: "rotated-key-2", typ: "JWT" });
  const p = b64url(basePayload());
  const si = `${h}.${p}`;
  const rotatedValid = `${si}.${crypto.sign("sha256", Buffer.from(si), second.privateKey).toString("base64url")}`;
  const rotatedClaims = await rotProvider.verifyAccessToken(rotatedValid);
  assert.equal(rotatedClaims.sub, claims.sub);
}

async function testMintLocalRegisterUrl() {
  const calls = [];
  const fakePat = "SUPER_SECRET_PAT_DO_NOT_LEAK";
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(String(url));
    calls.push({ method: init.method, path: u.pathname, headers: init.headers, body: init.body });
    if (u.pathname === "/v2/users") {
      return jsonResponse({
        result: [
          { userId: "111", username: "bob@zitadel.org", preferredLoginName: "bob@zitadel.org" },
          { userId: "406655934355013893", username: "master@zitadel.zitadel.eating-shits.dynv6.net", preferredLoginName: "master@zitadel.zitadel.eating-shits.dynv6.net", loginNames: ["master@zitadel.zitadel.eating-shits.dynv6.net"] },
        ],
      });
    }
    if (u.pathname === "/v2/users/406655934355013893/passkeys/registration_link") {
      const parsedBody = JSON.parse(init.body);
      assert.deepEqual(parsedBody, { returnCode: {} }, "必须使用 returnCode 避免触发邮件发送");
      return jsonResponse({ code: { id: "code-id-001", code: "AbCdEfGh" } });
    }
    return jsonResponse({ message: "not found" }, 404);
  };

  const cfg = readZitadelConfig({
    ZITADEL_ISSUER: ISSUER,
    ZITADEL_CLIENT_ID: CLIENT_ID,
    ZITADEL_INTERNAL_URL: "http://127.0.0.1:14121",
    ZITADEL_PAT: fakePat,
    ZITADEL_REGISTER_USERNAME: "master",
  });
  const provider = createZitadelProvider(cfg, { fetchImpl });
  // 不传入内层 fetchImpl，验证自动继承外层 mock fetchImpl
  const link = await provider.mintLocalRegisterUrl();
  const lu = new URL(link);
  assert.equal(lu.origin, ISSUER);
  assert.equal(lu.origin, new URL(provider.issuer).origin);
  assert.equal(lu.pathname, "/ui/v2/login/passkey/set");
  assert.equal(lu.searchParams.get("userId"), "406655934355013893");
  assert.equal(lu.searchParams.get("codeId"), "code-id-001");
  assert.equal(lu.searchParams.get("code"), "AbCdEfGh");
  assert.ok(!link.includes(fakePat), "返回浏览器的 URL 绝不能包含 PAT");

  const adminCalls = calls.filter((c) => c.method === "POST");
  assert.equal(adminCalls.length, 2);
  assert.equal(adminCalls[0].headers.Authorization, `Bearer ${fakePat}`);
  assert.equal(adminCalls[0].headers["X-Forwarded-Host"], new URL(ISSUER).host);

  // 用户找不到时抛出清晰错误
  const missingProvider = createZitadelProvider(cfg, {
    fetchImpl: async () => jsonResponse({ result: [] }),
  });
  await assert.rejects(() => missingProvider.mintLocalRegisterUrl(), /未找到用户/);

  // 无 PAT 兜底 URL 也是同 origin 且不泄露任何密钥
  const noPatCfg = { ...cfg, pat: "" };
  const noPatProvider = createZitadelProvider(noPatCfg, { fetchImpl: async () => { throw new Error("不应发起请求"); } });
  const fallback = await noPatProvider.mintLocalRegisterUrl();
  assert.equal(new URL(fallback).origin, ISSUER);
}

await testConfig();
await testVerify();
await testMintLocalRegisterUrl();
console.log("OK: server/zitadel.js 全部离线单元测试通过");
