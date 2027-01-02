// ZITADEL v4 access token verification (JWKS) + local Passkey binding link minting.
// 零 npm 依赖：仅用 node: 内置模块与 ./jwt-verifier.js。
// 实测基准：cuteboi 自托管 ZITADEL v4.23.2（详见 docs/ZITADEL.md 的真实 token 结构记录）。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { splitJwt, verifyJwtSignature, TokenVerifyError } from "./jwt-verifier.js";

const ALLOWED_ALGS = new Set(["RS256", "PS256", "ES256", "EdDSA"]);
const ALLOWED_TYP = new Set(["jwt", "at+jwt", "application/at+jwt"]);

function stripTrailingSlash(value) {
  return String(value || "").trim().replace(/\/+$/, "");
}

function parseDotEnv(text) {
  const out = {};
  for (const rawLine of String(text || "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim().replace(/^export\s+/, "");
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    }
    out[key] = value;
  }
  return out;
}

function readFileTrim(filePath) {
  if (!filePath) return "";
  try {
    return fs.readFileSync(filePath, "utf8").trim();
  } catch {
    return "";
  }
}

function issuerHeaders(issuer) {
  const u = new URL(issuer);
  return {
    Host: u.host,
    "X-Forwarded-Host": u.host,
    "X-Forwarded-Proto": u.protocol.replace(":", "") || "https",
  };
}

export function readZitadelConfig(env = process.env) {
  const envFile = String(env.ZITADEL_ENV_FILE || "").trim();
  let fileEnv = {};
  if (envFile && fs.existsSync(envFile)) {
    try {
      fileEnv = parseDotEnv(fs.readFileSync(envFile, "utf8"));
    } catch {
      fileEnv = {};
    }
  }
  const merged = { ...fileEnv, ...env };

  const issuer = stripTrailingSlash(merged.ZITADEL_ISSUER);
  const clientId = String(merged.ZITADEL_CLIENT_ID || "").trim();
  if (!issuer || !clientId) return null;

  const internalUrl = stripTrailingSlash(merged.ZITADEL_INTERNAL_URL) || issuer;
  const scopes = String(merged.ZITADEL_SCOPES || "openid profile email offline_access").trim();
  const projectId = String(merged.ZITADEL_PROJECT_ID || "").trim();
  const audience = String(merged.ZITADEL_AUDIENCE || "").trim();
  const patFile =
    String(merged.ZITADEL_PAT_FILE || "").trim() ||
    (merged.ZITADEL_PAT ? "" : path.join(os.homedir(), "data", "zitadel", "bootstrap", "login-client.pat"));
  const pat =
    String(merged.ZITADEL_PAT || "").trim() ||
    String(fileEnv.ZITADEL_PAT || "").trim() ||
    readFileTrim(patFile);

  const extraParams = {};
  if (audience) extraParams.audience = audience;
  const loginHint = String(merged.ZITADEL_LOGIN_HINT || "").trim();
  if (loginHint) extraParams.login_hint = loginHint;

  return {
    issuer,
    clientId,
    internalUrl,
    jwksUrl: String(merged.ZITADEL_JWKS_URL || "").trim() || `${internalUrl}/oauth/v2/keys`,
    scopes: scopes || "openid profile email",
    projectId,
    audience,
    extraParams,
    pat,
    registerUsername: String(merged.ZITADEL_REGISTER_USERNAME || "master").trim() || "master",
    clockToleranceSec: 60,
  };
}

// 实测 ZITADEL v4.23.2 访问令牌结构：
//   header:  {"alg":"RS256","kid":"...","typ":"JWT"}（typ 是 JWT，不是 at+jwt）
//   payload: {"iss":"https://...","sub":"<数字用户ID>","aud":["<clientId>","<projectId>",...],
//             "exp":...,"iat":...,"nbf":...,"client_id":"<clientId>","jti":"..."}
//   注意：默认 access token 不含 scope/scp claim，因此仅当存在该 claim 时才校验 scope。
export function validateZitadelClaims(header, payload, { issuer, clientId, clockToleranceSec = 60, nowSec = Math.floor(Date.now() / 1000) }) {
  if (header.typ !== undefined && !ALLOWED_TYP.has(String(header.typ).toLowerCase())) {
    throw new TokenVerifyError("invalid_token_type", `Unexpected token typ: ${header.typ}`);
  }
  const norm = (s) => String(s || "").replace(/\/+$/, "");
  if (!payload || norm(payload.iss) !== norm(issuer)) {
    throw new TokenVerifyError("invalid_issuer", "Token issuer mismatch");
  }
  if (typeof payload.exp !== "number" || nowSec - clockToleranceSec >= payload.exp) {
    throw new TokenVerifyError("token_expired", "Token is expired or missing exp");
  }
  if (typeof payload.nbf === "number" && nowSec + clockToleranceSec < payload.nbf) {
    throw new TokenVerifyError("token_not_yet_valid", "Token is not yet valid");
  }
  const aud = Array.isArray(payload.aud) ? payload.aud : payload.aud ? [payload.aud] : [];
  if (!aud.includes(clientId)) {
    throw new TokenVerifyError("invalid_audience", "Token audience does not include this client");
  }
  // ZITADEL 真实 token 始终带 client_id；若存在则必须与当前客户端一致。
  if (payload.client_id !== undefined && payload.client_id !== clientId) {
    throw new TokenVerifyError("invalid_client", "Token client_id does not match this client");
  }
  if (typeof payload.sub !== "string" || !payload.sub || payload.sub.startsWith("client-")) {
    throw new TokenVerifyError("invalid_subject", "Token must represent a user subject");
  }
  let scopes = null;
  if (Array.isArray(payload.scp) && payload.scp.length) scopes = payload.scp.map(String);
  else if (Array.isArray(payload.scope) && payload.scope.length) scopes = payload.scope.map(String);
  else if (typeof payload.scope === "string" && payload.scope.trim()) scopes = payload.scope.trim().split(/\s+/);
  else if (typeof payload.scp === "string" && payload.scp.trim()) scopes = payload.scp.trim().split(/\s+/);
  if (scopes && !scopes.includes("openid")) {
    throw new TokenVerifyError("insufficient_scope", "Token scope claim is present but missing openid");
  }
  return payload;
}

async function httpJson(fetchImpl, url, { method = "GET", headers = {}, body, timeoutMs = 10000 } = {}) {
  const res = await fetchImpl(url, {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal: typeof AbortSignal.timeout === "function" ? AbortSignal.timeout(timeoutMs) : undefined,
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = null; }
  if (!res.ok) {
    const msg = (data && (data.message || data.error_description || data.error)) || text.slice(0, 200);
    throw new Error(`ZITADEL API ${method} ${new URL(url).pathname} failed (HTTP ${res.status}): ${msg}`);
  }
  return data;
}

function matchRegisterUser(users, username) {
  const list = Array.isArray(users) ? users : [];
  const exact = list.find((u) =>
    u.username === username ||
    u.preferredLoginName === username ||
    (Array.isArray(u.loginNames) && u.loginNames.includes(username))
  );
  if (exact) return exact;
  return list.find((u) =>
    (typeof u.username === "string" && u.username.startsWith(`${username}@`)) ||
    (Array.isArray(u.loginNames) && u.loginNames.some((l) => l.startsWith(`${username}@`))) ||
    u.human?.email?.email === username
  );
}

export function createZitadelProvider(cfg, { fetchImpl = fetch } = {}) {
  const issuer = stripTrailingSlash(cfg.issuer);
  const clientId = String(cfg.clientId || "").trim();
  const internalUrl = stripTrailingSlash(cfg.internalUrl || issuer);
  const jwksUrl = cfg.jwksUrl || `${internalUrl}/oauth/v2/keys`;
  const clockToleranceSec = cfg.clockToleranceSec ?? 60;
  const cacheTtlMs = cfg.jwksCacheTtlMs ?? 10 * 60 * 1000;
  const kidRefetchCooldownMs = cfg.kidRefetchCooldownMs ?? 15 * 1000;

  let cachedKeys = [];
  let lastFetchAt = 0;
  let inflight = null;

  async function fetchJwks(force = false) {
    const now = Date.now();
    if (!force && cachedKeys.length && now - lastFetchAt < cacheTtlMs) return cachedKeys;
    if (inflight) return inflight;
    inflight = (async () => {
      try {
        const res = await fetchImpl(jwksUrl, {
          method: "GET",
          headers: { Accept: "application/json", ...issuerHeaders(issuer) },
          signal: typeof AbortSignal.timeout === "function" ? AbortSignal.timeout(10000) : undefined,
        });
        if (!res.ok) throw new TokenVerifyError("jwks_unavailable", `ZITADEL JWKS fetch failed with HTTP ${res.status}`);
        const doc = await res.json();
        if (!Array.isArray(doc?.keys)) throw new TokenVerifyError("jwks_unavailable", "ZITADEL JWKS response missing keys array");
        cachedKeys = doc.keys;
        lastFetchAt = Date.now();
        return cachedKeys;
      } catch (err) {
        if (err instanceof TokenVerifyError) throw err;
        throw new TokenVerifyError("jwks_unavailable", `ZITADEL JWKS fetch error: ${err.message}`);
      } finally {
        inflight = null;
      }
    })();
    return inflight;
  }

  async function findSigningKey(kid) {
    let keys = await fetchJwks(false);
    let key = kid ? keys.find((k) => k.kid === kid) : keys.length === 1 ? keys[0] : null;
    if (!key && kid && Date.now() - lastFetchAt >= kidRefetchCooldownMs) {
      keys = await fetchJwks(true);
      key = keys.find((k) => k.kid === kid);
    }
    if (!key) throw new TokenVerifyError("unknown_kid", "No matching signing key in ZITADEL JWKS");
    return key;
  }

  async function verifyAccessToken(token) {
    const parsed = splitJwt(token);
    if (!ALLOWED_ALGS.has(parsed.header.alg)) {
      throw new TokenVerifyError("unsupported_alg", `Algorithm not allowed: ${parsed.header.alg || "none"}`);
    }
    const jwk = await findSigningKey(parsed.header.kid);
    verifyJwtSignature(jwk, parsed.header, parsed.signingInput, parsed.signature);
    return validateZitadelClaims(parsed.header, parsed.payload, {
      issuer,
      clientId,
      clockToleranceSec,
    });
  }

  async function mintLocalRegisterUrl(opts = {}) {
    const doFetch = opts.fetchImpl || fetchImpl || fetch;
    const username = cfg.registerUsername || "master";
    const fwd = issuerHeaders(issuer);

    if (cfg.pat) {
      const headers = {
        Authorization: `Bearer ${cfg.pat}`,
        "Content-Type": "application/json",
        Accept: "application/json",
        ...fwd,
      };
      // 1) 查找目标用户（默认 master；ZITADEL 默认用户名可能带 @org.domain 后缀）
      let matched = null;
      let offset = 0;
      const limit = 100;
      for (let page = 0; page < 10 && !matched; page += 1) {
        const data = await httpJson(doFetch, `${internalUrl}/v2/users`, {
          method: "POST",
          headers,
          body: { query: { limit, offset } },
        });
        const users = Array.isArray(data?.result) ? data.result : [];
        matched = matchRegisterUser(users, username);
        if (matched || users.length < limit) break;
        offset += limit;
      }
      if (!matched?.userId) {
        throw new Error(`ZITADEL 中未找到用户 "${username}"（请先运行 scripts/setup-zitadel.mjs）`);
      }

      // 2) 官方 User v2 接口生成一次性 Passkey 注册码（returnCode 模式不依赖 SMTP 邮件）
      const linkData = await httpJson(
        doFetch,
        `${internalUrl}/v2/users/${encodeURIComponent(matched.userId)}/passkeys/registration_link`,
        { method: "POST", headers, body: { returnCode: {} } }
      );
      const codeId = linkData?.code?.id;
      const code = linkData?.code?.code;
      if (!codeId || !code) throw new Error("ZITADEL 未返回 Passkey 注册 code（请检查 PAT 权限）");

      const url = new URL("/ui/v2/login/passkey/set", issuer);
      url.searchParams.set("userId", String(matched.userId));
      url.searchParams.set("codeId", String(codeId));
      url.searchParams.set("code", String(code));
      if (url.origin !== new URL(issuer).origin || url.toString().includes(cfg.pat)) {
        throw new Error("Refusing to return unsafe ZITADEL registration URL");
      }
      return url.toString();
    }

    // 无 PAT 时的兜底：标准 OIDC 授权链接（同 issuer origin，带 login_hint 直达登录页）。
    const fallback = new URL(`${issuer}/oauth/v2/authorize`);
    fallback.searchParams.set("client_id", clientId);
    fallback.searchParams.set("redirect_uri", cfg.defaultRedirectUri || `${issuer}/`);
    fallback.searchParams.set("response_type", "code");
    fallback.searchParams.set("scope", "openid profile email");
    fallback.searchParams.set("login_hint", username);
    return fallback.toString();
  }

  return {
    name: "zitadel",
    label: "ZITADEL",
    issuer,
    clientId,
    authorizationEndpoint: cfg.authorizationEndpoint || `${issuer}/oauth/v2/authorize`,
    tokenEndpoint: cfg.tokenEndpoint || `${issuer}/oauth/v2/token`,
    endSessionEndpoint: cfg.endSessionEndpoint || `${issuer}/oidc/v1/end_session`,
    revocationEndpoint: cfg.revocationEndpoint || `${issuer}/oauth/v2/revoke`,
    scopes: cfg.scopes || "openid profile email offline_access",
    extraParams: { ...(cfg.extraParams || {}) },
    allowRegistration: true,
    registrationLabel: "绑定 ZITADEL Passkey（本机/内网）",
    registrationHint:
      "生成一次性安全链接，打开后按提示为该账号添加指纹/人脸/安全密钥 Passkey，完成后回到本页用 ZITADEL 登录即可。",
    signupUrl: `${issuer}/ui/v2/login`,
    description: "ZITADEL 企业级自托管身份认证：Login V2 支持 Passkey 一键通行、扫码/硬件密钥与密码兜底，控制台功能完整。",
    verifyAccessToken,
    mintLocalRegisterUrl,
  };
}
