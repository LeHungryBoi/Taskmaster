#!/usr/bin/env node
// Idempotent Logto provisioning for Taskmaster (Node 20+, zero npm dependencies).
//
// 功能：
//  1. 确保 Management API M2M 凭据可用（缺失时通过本地 Postgres 直接补建 M2M 应用）。
//  2. 配置登录体验：开启用户名密码自助注册（无需 SMTP）、Passkey 登录/绑定、账号中心 Passkey 管理、关闭 HIBP 外网检查。
//  3. 创建/更新 SPA 应用 `Taskmaster Web Logto`（强制 PKCE，开启 alwaysIssueRefreshToken 以稳定签发 refresh_token）。
//  4. 创建 API Resource（`LOGTO_RESOURCE`）及 `read` scope；创建/更新默认用户 `master`。
//  5. 在 cuteboi 首次部署时自动创建 Admin Console 初始管理员（admin 租户无用户时走官方 Register interaction）。
//  6. 实测完整 Authorization Code + PKCE S256 登录换 token -> verifyAccessToken 验签 -> refresh_token 刷新再验签。
//  7. 将非敏感配置写入 `--env-file`（默认 `./.env`，保留原有键），凭据保存在 `~/data/logto/data/logto.env`（0600）。
//
// 用法（在 cuteboi 或仓库根目录）：
//   node scripts/setup-logto.mjs --env-file /home/fatty/data/logto/.env.taskmaster

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { readLogtoConfig, createLogtoProvider } from "../server/logto.js";
const DEFAULT_CALLBACKS = [
  "https://taskmaster.eating-shits.dynv6.net/",
  "https://taskmaster-alts.eating-shits.dynv6.net/",
  "http://localhost:8080/",
];
const DEFAULT_LOGOUT_CALLBACKS = [
  "https://taskmaster.eating-shits.dynv6.net/",
  "https://taskmaster-alts.eating-shits.dynv6.net/",
];
const DEFAULT_RESOURCE = "https://taskmaster-api.local";
const DEFAULT_SCOPES = "openid profile email offline_access";
const APP_NAME = "Taskmaster Web Logto";

function parseDotEnv(text) {
  const out = {};
  for (const line of String(text || "").split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const i = t.indexOf("=");
    if (i <= 0) continue;
    let v = t.slice(i + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    out[t.slice(0, i).trim()] = v;
  }
  return out;
}

function writeFile0600(file, content) {
  fs.writeFileSync(file, content, { mode: 0o600 });
  try { fs.chmodSync(file, 0o600); } catch { /* Windows */ }
}

function upsertEnvText(text, updates, commentMap = {}) {
  const lines = String(text || "").split(/\r?\n/);
  const remaining = new Map(Object.entries(updates).filter(([, v]) => v !== undefined && v !== null && v !== ""));
  const out = [];
  for (let line of lines) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=/);
    if (m && remaining.has(m[1])) {
      if (commentMap[m[1]] && (out.length === 0 || out[out.length - 1] !== commentMap[m[1]])) out.push(commentMap[m[1]]);
      out.push(`${m[1]}=${remaining.get(m[1])}`);
      remaining.delete(m[1]);
    } else if (!(commentMap && Object.values(commentMap).includes(line) && remaining.size)) {
      out.push(line);
    }
  }
  for (const [k, v] of remaining) {
    if (commentMap[k]) out.push(commentMap[k]);
    out.push(`${k}=${v}`);
  }
  return out.join("\n").replace(/\n+$/, "") + "\n";
}

function randomPassword() {
  return "Tm!" + crypto.randomBytes(18).toString("base64url") + "9xQ";
}

function createCookieJar() {
  const jar = new Map();
  return {
    header() { return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join("; "); },
    absorb(res) {
      const setCookies = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [];
      for (const sc of setCookies) {
        const pair = sc.split(";")[0];
        const eq = pair.indexOf("=");
        if (eq <= 0) continue;
        const name = pair.slice(0, eq).trim();
        const val = pair.slice(eq + 1).trim();
        if (!val || /Max-Age=0/i.test(sc)) jar.delete(name); else jar.set(name, val);
      }
    },
  };
}

async function psqlRun(logtoEnvPath, envFileValues, sql) {
  const baseDir = path.dirname(path.dirname(path.resolve(logtoEnvPath)));
  const root = path.join(baseDir, "pgsql-root");
  const psqlBin = path.join(root, "usr/lib/postgresql/17/bin/psql");
  if (!fs.existsSync(psqlBin)) throw new Error(`未找到 rootless psql: ${psqlBin}`);
  execFileSync(psqlBin, [envFileValues.DB_URL, "-v", "ON_ERROR_STOP=1", "-q", "-X", "-c", sql], {
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      LD_LIBRARY_PATH: `${root}/usr/lib/x86_64-linux-gnu:${root}/lib/x86_64-linux-gnu`,
    },
  });
}

async function ensureM2mToken(logtoEnvPath, envMap, internalUrl, saveLogtoEnv) {
  async function fetchToken(id, secret) {
    const res = await fetch(`${internalUrl}/oidc/token`, {
      method: "POST",
      headers: {
        Authorization: "Basic " + Buffer.from(`${id}:${secret}`).toString("base64"),
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ grant_type: "client_credentials", resource: "https://default.logto.app/api", scope: "all" }),
      signal: AbortSignal.timeout(20000),
    });
    if (!res.ok) return null;
    const data = await res.json().catch(() => null);
    return data && data.access_token ? data.access_token : null;
  }

  let token = envMap.LOGTO_M2M_CLIENT_ID && envMap.LOGTO_M2M_CLIENT_SECRET
    ? await fetchToken(envMap.LOGTO_M2M_CLIENT_ID, envMap.LOGTO_M2M_CLIENT_SECRET)
    : null;
  if (token) return token;

  // Bootstrap a dedicated M2M application via local rootless Postgres (no Management API token yet).
  const id = crypto.randomBytes(12).toString("hex");
  const secret = crypto.randomBytes(24).toString("hex");
  const relId = crypto.randomBytes(10).toString("hex");
  await psqlRun(logtoEnvPath, envMap, `
    INSERT INTO applications (tenant_id,id,name,secret,description,type,oidc_client_metadata,custom_client_metadata,custom_data)
    VALUES ('default', '${id}', 'Taskmaster Setup M2M', '${secret}', 'Provisioned by setup-logto.mjs', 'MachineToMachine', '{"redirectUris":[],"postLogoutRedirectUris":[]}'::jsonb, '{}'::jsonb, '{}'::jsonb)
    ON CONFLICT (id) DO UPDATE SET secret = EXCLUDED.secret;
    INSERT INTO applications_roles (id, tenant_id, application_id, role_id)
    VALUES ('${relId}', 'default', '${id}', 'admin-role')
    ON CONFLICT (tenant_id, application_id, role_id) DO NOTHING;
  `);
  const nextEnv = { ...envMap, LOGTO_M2M_CLIENT_ID: id, LOGTO_M2M_CLIENT_SECRET: secret };
  saveLogtoEnv(nextEnv);
  Object.assign(envMap, nextEnv);
  token = await fetchToken(id, secret);
  if (!token) throw new Error("新建 M2M 应用后仍无法获取 Management API access token");
  return token;
}

function formatLogtoEnv(envObj) {
  return Object.entries(envObj).map(([k, v]) => `${k}=${String(v).replace(/\n/g, "")}`).join("\n") + "\n";
}

export async function provisionLogto({ envFile, logtoEnvFile }) {
  const resolvedLogtoEnv = path.resolve(
    logtoEnvFile || process.env.LOGTO_ENV_FILE || path.join(process.env.HOME || "/home/fatty", "data/logto/data/logto.env")
  );
  if (!fs.existsSync(resolvedLogtoEnv)) throw new Error(`缺少 Logto 凭据文件: ${resolvedLogtoEnv}`);
  const logtoEnv = parseDotEnv(fs.readFileSync(resolvedLogtoEnv, "utf8"));
  const saveLogtoEnv = (obj) => writeFile0600(resolvedLogtoEnv, formatLogtoEnv(obj));

  const endpoint = (process.env.LOGTO_ENDPOINT || logtoEnv.ENDPOINT || "https://logto.eating-shits.dynv6.net").replace(/\/+$/, "");
  const issuer = (process.env.LOGTO_ISSUER || logtoEnv.LOGTO_ISSUER || `${endpoint}/oidc`).replace(/\/+$/, "");
  const internalUrl = (process.env.LOGTO_INTERNAL_URL || "http://127.0.0.1:13101").replace(/\/+$/, "");
  const resourceIndicator = (process.env.LOGTO_RESOURCE || logtoEnv.LOGTO_RESOURCE || DEFAULT_RESOURCE).replace(/\/+$/, "");
  const scopes = process.env.LOGTO_SCOPES || DEFAULT_SCOPES;
  const username = process.env.LOGTO_ADMIN_USERNAME || logtoEnv.LOGTO_ADMIN_USERNAME || "master";

  // 0. Discovery sanity check
  const issuerPath = new URL(issuer).pathname.replace(/\/+$/, "");
  const discRes = await fetch(`${internalUrl}${issuerPath}/.well-known/openid-configuration`, { signal: AbortSignal.timeout(15000) });
  if (!discRes.ok) throw new Error(`OIDC discovery 失败 HTTP ${discRes.status}`);
  const disc = await discRes.json();
  if (String(disc.issuer).replace(/\/+$/, "") !== issuer) {
    throw new Error(`Discovery issuer (${disc.issuer}) 与预期 (${issuer}) 不一致`);
  }
  console.log(`[logto-setup] discovery OK, issuer=${disc.issuer}`);

  const m2mToken = await ensureM2mToken(resolvedLogtoEnv, logtoEnv, internalUrl, saveLogtoEnv);
  async function mgmt(method, route, body) {
    const res = await fetch(`${internalUrl}${route}`, {
      method,
      headers: { Authorization: `Bearer ${m2mToken}`, ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(30000),
    });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = text.slice(0, 200); }
    if (!res.ok) throw new Error(`Management API ${method} ${route} -> HTTP ${res.status}: ${JSON.stringify(data).slice(0, 400)}`);
    return data;
  }

  // 1. Sign-in experience: self sign-up + passkey sign-in + disable HIBP network check
  const currentSie = await mgmt("GET", "/api/sign-in-exp");
  const mfaFactors = Array.from(new Set([...(currentSie.mfa?.factors || []), "WebAuthn"]));
  await mgmt("PATCH", "/api/sign-in-exp", {
    signInMode: "SignInAndRegister",
    signUp: { identifiers: ["username"], password: true, verify: false },
    signIn: { methods: [{ identifier: "username", password: true, verificationCode: false, isPasswordPrimary: true }] },
    passkeySignIn: { enabled: true, showPasskeyButton: true, allowAutofill: true },
    mfa: { ...(currentSie.mfa || {}), factors: mfaFactors, policy: "NoPrompt" },
    passwordPolicy: { ...(currentSie.passwordPolicy || {}), rejects: { ...((currentSie.passwordPolicy || {}).rejects || {}), pwned: false } },
    forgotPasswordMethods: [],
  });
  await mgmt("PATCH", "/api/account-center", {
    enabled: true,
    fields: { name: "Edit", username: "Edit", password: "Edit", passkey: "Edit", mfa: "Edit", email: "Edit" },
  });
  console.log("[logto-setup] 登录体验与账号中心已配置（自助注册 + Passkey 登录/绑定）");

  // 2. API resource and read scope
  const resources = await mgmt("GET", "/api/resources?limit=100");
  let resource = (Array.isArray(resources) ? resources : []).find((r) => r.indicator === resourceIndicator);
  if (!resource) resource = await mgmt("POST", "/api/resources", { indicator: resourceIndicator, name: "Taskmaster API" });
  const resScopes = await mgmt("GET", `/api/resources/${resource.id}/scopes`);
  if (!(Array.isArray(resScopes) ? resScopes : []).some((s) => s.name === "read")) {
    await mgmt("POST", `/api/resources/${resource.id}/scopes`, { name: "read", description: "Taskmaster API access" });
  }
  console.log(`[logto-setup] API Resource 就绪: ${resource.indicator}`);

  // 3. SPA application with PKCE + alwaysIssueRefreshToken
  const apps = await mgmt("GET", "/api/applications?limit=100");
  let app = (Array.isArray(apps) ? apps : []).find((a) => a.name === APP_NAME && a.type === "SPA");
  const appPayload = {
    name: APP_NAME,
    type: "SPA",
    oidcClientMetadata: {
      ...((app && app.oidcClientMetadata) || {}),
      redirectUris: Array.from(new Set([...(app?.oidcClientMetadata?.redirectUris || []), ...DEFAULT_CALLBACKS])),
      postLogoutRedirectUris: Array.from(new Set([...(app?.oidcClientMetadata?.postLogoutRedirectUris || []), ...DEFAULT_LOGOUT_CALLBACKS])),
    },
    customClientMetadata: { ...((app && app.customClientMetadata) || {}), alwaysIssueRefreshToken: true },
  };
  app = app ? await mgmt("PATCH", `/api/applications/${app.id}`, appPayload) : await mgmt("POST", "/api/applications", appPayload);
  console.log(`[logto-setup] SPA 应用就绪: client_id=${app.id}`);

  // 4. Default user (known password persisted in logto.env 0600)
  let userPassword = logtoEnv.LOGTO_MASTER_PASSWORD || randomPassword();
  logtoEnv.LOGTO_MASTER_PASSWORD = userPassword;
  logtoEnv.LOGTO_ADMIN_USERNAME = username;
  saveLogtoEnv(logtoEnv);

  const users = await mgmt("GET", `/api/users?search=${encodeURIComponent(username)}&limit=100`);
  let master = (Array.isArray(users) ? users : []).find((u) => u.username === username);
  if (!master) {
    master = await mgmt("POST", "/api/users", { username, password: userPassword, name: username });
  }
  console.log(`[logto-setup] 默认用户 ${username} 就绪 (id=${master.id})`);

  // 5. Admin Console bootstrap (cuteboi admin port 13102, official first-admin Register interaction)
  await ensureAdminConsole(resolvedLogtoEnv, logtoEnv, saveLogtoEnv, username);

  // 6. Rebuild canonical admin-credentials.txt (0600) from current logto.env values (no duplicate stale blocks)
  const dataDir = path.dirname(resolvedLogtoEnv);
  writeFile0600(path.join(dataDir, "admin-credentials.txt"), [
    "# Logto 凭据（自动生成，权限 0600，切勿提交到仓库）",
    "# 默认租户用户（用于 Taskmaster 登录；也可在账号中心绑定 Passkey）",
    `LOGTO_USER_USERNAME=${username}`,
    `LOGTO_USER_PASSWORD=${logtoEnv.LOGTO_MASTER_PASSWORD || userPassword}`,
    "",
    "# Logto Admin Console 管理员（仅内网/Tailscale 可访问）",
    `ADMIN_CONSOLE_URL=${process.env.LOGTO_ADMIN_ENDPOINT || logtoEnv.ADMIN_ENDPOINT || "https://logto-admin.eating-shits.dynv6.net"}/console`,
    `ADMIN_USERNAME=${logtoEnv.LOGTO_ADMIN_CONSOLE_USERNAME || "admin"}`,
    `ADMIN_PASSWORD=${logtoEnv.LOGTO_ADMIN_CONSOLE_PASSWORD || "(未在本机初始化，请查看 logto.env)"}`,
    "",
    "# 自动化 Management API M2M 应用凭据见同目录 logto.env（LOGTO_M2M_CLIENT_ID / LOGTO_M2M_CLIENT_SECRET）",
    "",
  ].join("\n"));

  // 7. Real OIDC Authorization Code + PKCE S256 exchange + verifyAccessToken + refresh
  async function runPkceLogin(password, extraResourceParam = true) {
    const cookies = createCookieJar();
    const codeVerifier = crypto.randomBytes(32).toString("base64url");
    const codeChallenge = crypto.createHash("sha256").update(codeVerifier).digest("base64url");
    const state = crypto.randomBytes(16).toString("base64url");
    const redirectUri = DEFAULT_CALLBACKS[0];
    const appHeaders = { "Content-Type": "application/json", "Logto-App-Id": app.id };
    async function req(routeOrUrl, opts = {}) {
      const url = routeOrUrl.startsWith("http") ? routeOrUrl : `${internalUrl}${routeOrUrl}`;
      const res = await fetch(url, {
        ...opts,
        headers: { Cookie: cookies.header(), ...(opts.headers || {}) },
        redirect: "manual",
        signal: AbortSignal.timeout(20000),
      });
      cookies.absorb(res);
      return res;
    }
    const params = new URLSearchParams({
      client_id: app.id, response_type: "code", redirect_uri: redirectUri, scope: scopes,
      state, code_challenge: codeChallenge, code_challenge_method: "S256",
    });
    if (resourceIndicator && extraResourceParam) params.set("resource", resourceIndicator);
    const authRes = await req(`${issuerPath}/auth?${params}`);
    await authRes.text();
    if (authRes.status >= 400) throw new Error(`authorize 返回 HTTP ${authRes.status}`);

    await req("/api/experience", { method: "PUT", headers: appHeaders, body: JSON.stringify({ interactionEvent: "SignIn" }) });
    const vp = await req("/api/experience/verification/password", {
      method: "POST", headers: appHeaders, body: JSON.stringify({ identifier: { type: "username", value: username }, password }),
    });
    const vpData = await vp.json().catch(() => ({}));
    if (vp.status !== 200 || !vpData.verificationId) throw new Error(`密码验证失败 HTTP ${vp.status}`);
    const idRes = await req("/api/experience/identification", { method: "POST", headers: appHeaders, body: JSON.stringify({ verificationId: vpData.verificationId }) });
    if (idRes.status >= 400) throw new Error(`identification 失败 HTTP ${idRes.status}`);
    let subRes = await req("/api/experience/submit", { method: "POST", headers: appHeaders });
    let sub = await subRes.json().catch(() => ({}));
    if (subRes.status === 422 && sub.code === "user.passkey_preferred") {
      // 跳过 Passkey 引导以便完成密码登录实测（浏览器用户可选择创建 Passkey 或 Skip）
      await req("/api/experience/profile/mfa/passkey-skipped", { method: "POST", headers: appHeaders });
      subRes = await req("/api/experience/submit", { method: "POST", headers: appHeaders });
      sub = await subRes.json().catch(() => ({}));
    }
    if (!sub.redirectTo) throw new Error(`interaction submit 未返回 redirectTo: ${JSON.stringify(sub).slice(0, 200)}`);

    let next = sub.redirectTo;
    let code = null;
    for (let i = 0; next && i < 10; i++) {
      if (next.startsWith(redirectUri)) {
        const u = new URL(next);
        if (u.searchParams.get("error")) throw new Error(`回调返回 OAuth 错误: ${u.searchParams.get("error")}`);
        if (u.searchParams.get("state") !== state) throw new Error("回调 state 不匹配");
        code = u.searchParams.get("code");
        break;
      }
      const u = new URL(next, internalUrl);
      const hop = await req(u.pathname + u.search, { headers: { "Logto-App-Id": app.id } });
      next = hop.headers.get("location");
      await hop.text();
    }
    if (!code) throw new Error("未从 OIDC 流程拿到 authorization code");

    async function tokenPost(bodyParams) {
      const r = await req(`${issuerPath}/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
        body: new URLSearchParams(bodyParams).toString(),
      });
      const text = await r.text();
      let json = null;
      try { json = JSON.parse(text); } catch { json = {}; }
      return { status: r.status, data: json };
    }
    return { tokenPost, code, codeVerifier, redirectUri };
  }

  const provider = createLogtoProvider(readLogtoConfig({
    LOGTO_ISSUER: issuer,
    LOGTO_ENDPOINT: endpoint,
    LOGTO_CLIENT_ID: app.id,
    LOGTO_INTERNAL_URL: internalUrl,
    LOGTO_RESOURCE: resourceIndicator,
    LOGTO_SCOPES: scopes,
  }));

  let flow;
  try {
    flow = await runPkceLogin(logtoEnv.LOGTO_MASTER_PASSWORD);
  } catch (firstErr) {
    // Existing user password mismatch (e.g. imported DB): align to stored credential and retry once.
    if (!master) throw firstErr;
    await mgmt("PATCH", `/api/users/${master.id}/password`, { password: logtoEnv.LOGTO_MASTER_PASSWORD });
    flow = await runPkceLogin(logtoEnv.LOGTO_MASTER_PASSWORD);
  }
  const initial = await tokenPostExchange(flow);
  if (initial.status !== 200 || !initial.data.access_token) {
    throw new Error(`code 换 token 失败 HTTP ${initial.status}: ${JSON.stringify(initial.data).slice(0, 300)}`);
  }
  const atClaims = await provider.verifyAccessToken(initial.data.access_token);
  console.log(`[logto-setup] 初始 access_token 验签通过 (sub=${atClaims.sub}, format=${initial.data.access_token.includes(".") ? "JWT" : "opaque"})`);

  if (!initial.data.refresh_token) throw new Error("未签发 refresh_token（检查 SPA customClientMetadata.alwaysIssueRefreshToken）");
  const refRes = await flow.tokenPost({ grant_type: "refresh_token", client_id: app.id, refresh_token: initial.data.refresh_token });
  if (refRes.status !== 200 || !refRes.data.access_token) {
    throw new Error(`refresh_token 刷新失败 HTTP ${refRes.status}: ${JSON.stringify(refRes.data).slice(0, 300)}`);
  }
  const refClaims = await provider.verifyAccessToken(refRes.data.access_token);
  if (!refRes.data.refresh_token) throw new Error("刷新响应缺少轮换后的新 refresh_token");
  console.log(`[logto-setup] refresh_token 刷新及新 token 验签通过 (sub=${refClaims.sub})`);

  // Also verify resource-bound JWT access token (refresh with resource param -> ES384 JWT) verifies via JWKS
  const refJwtRes = await flow.tokenPost({ grant_type: "refresh_token", client_id: app.id, refresh_token: refRes.data.refresh_token, resource: resourceIndicator });
  let jwtVerified = false;
  if (refJwtRes.status === 200 && refJwtRes.data.access_token?.split(".").length === 3) {
    const jc = await provider.verifyAccessToken(refJwtRes.data.access_token);
    if (jc.sub !== atClaims.sub) throw new Error("JWT 与 opaque token 的 sub 不一致");
    jwtVerified = true;
    console.log(`[logto-setup] resource JWT access_token (ES384) JWKS 验签通过, aud=${JSON.stringify(jc.aud)}`);
  }

  // Negative checks: forged JWT-shaped and opaque tokens must be rejected with TokenVerifyError.code
  const rejectedCodes = [];
  for (const badToken of ["forged.invalid.token", crypto.randomBytes(32).toString("base64url")]) {
    let code = "";
    try { await provider.verifyAccessToken(badToken); } catch (err) { code = err.code || ""; }
    if (!code) throw new Error("伪造 token 未被拒绝！");
    rejectedCodes.push(code);
  }
  const rejectedCode = rejectedCodes.join(",");
  console.log(`[logto-setup] 伪造 token 拒绝测试通过 (code=${rejectedCode})`);

  // 8. Write non-secret env file (preserve other keys)
  const envFilePath = path.resolve(envFile || "./.env");
  const existing = fs.existsSync(envFilePath) ? fs.readFileSync(envFilePath, "utf8") : "";
  const commentMap = {
    LOGTO_SCOPES: "# Logto 未带 prompt=consent 时会忽略 offline_access；refresh_token 由 SPA alwaysIssueRefreshToken=true 稳定签发并轮换",
  };
  const nextEnv = upsertEnvText(existing, {
    LOGTO_ISSUER: issuer,
    LOGTO_ENDPOINT: endpoint,
    LOGTO_CLIENT_ID: app.id,
    LOGTO_INTERNAL_URL: internalUrl,
    LOGTO_RESOURCE: resourceIndicator,
    LOGTO_SCOPES: scopes,
    LOGTO_ADMIN_USERNAME: username,
    LOGTO_ENV_FILE: resolvedLogtoEnv,
  }, commentMap);
  writeFile0600(envFilePath, nextEnv);

  const result = {
    ok: true,
    issuer,
    endpoint,
    clientId: app.id,
    internalUrl,
    resource: resourceIndicator,
    scopes,
    authorizationEndpoint: provider.authorizationEndpoint,
    tokenEndpoint: provider.tokenEndpoint,
    initialSub: atClaims.sub,
    refreshVerified: true,
    resourceJwtVerified: jwtVerified,
    forgedRejectedWith: rejectedCode,
    envFile: envFilePath,
    logtoEnvFile: resolvedLogtoEnv,
  };
  console.log("[logto-setup] 完成:", JSON.stringify(result, null, 2));
  return result;

  async function tokenPostExchange(fl) {
    return fl.tokenPost({ grant_type: "authorization_code", client_id: app.id, code: fl.code, redirect_uri: fl.redirectUri, code_verifier: fl.codeVerifier });
  }
}

async function ensureAdminConsole(logtoEnvPath, logtoEnv, saveLogtoEnv, taskmasterUsername) {
  try {
    // Admin tenant runs on 13102 and matches localhost URL only over HTTP localhost (no X-Forwarded-Proto override).
    const adminBase = "http://localhost:13102";
    await psqlRun(logtoEnvPath, logtoEnv, `
      UPDATE sign_in_experiences SET password_policy = jsonb_set(COALESCE(password_policy, '{}'::jsonb), '{rejects,pwned}', 'false'::jsonb, true) WHERE tenant_id = 'admin';
    `);
    // Check existing admin users via SQL (count) so we never duplicate first-admin registration.
    const baseDir = path.dirname(path.dirname(path.resolve(logtoEnvPath)));
    const psqlBin = path.join(baseDir, "pgsql-root/usr/lib/postgresql/17/bin/psql");
    const out = execFileSync(psqlBin, [logtoEnv.DB_URL, "-X", "-tAc", "SELECT count(*) FROM users WHERE tenant_id='admin';"], {
      env: { ...process.env, LD_LIBRARY_PATH: `${baseDir}/pgsql-root/usr/lib/x86_64-linux-gnu:${baseDir}/lib/x86_64-linux-gnu` },
    }).toString().trim();
    if (Number(out) > 0) {
      logtoEnv.LOGTO_ADMIN_CONSOLE_USERNAME = logtoEnv.LOGTO_ADMIN_CONSOLE_USERNAME || "admin";
      saveLogtoEnv(logtoEnv);
      console.log(`[logto-setup] Admin Console 管理员已存在（count=${out}），跳过重复创建`);
      return;
    }

    const adminUser = "admin";
    const adminPass = logtoEnv.LOGTO_ADMIN_CONSOLE_PASSWORD || randomPassword();
    const cookies = createCookieJar();
    async function req(route, opts = {}) {
      const res = await fetch(`${adminBase}${route}`, {
        ...opts,
        headers: { Cookie: cookies.header(), ...(opts.headers || {}) },
        redirect: "manual",
        signal: AbortSignal.timeout(20000),
      });
      cookies.absorb(res);
      return res;
    }
    const appHeaders = { "Content-Type": "application/json", "Logto-App-Id": "admin-console" };
    const verifier = crypto.randomBytes(32).toString("base64url");
    const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
    const params = new URLSearchParams({
      client_id: "admin-console", response_type: "code",
      redirect_uri: "https://logto-admin.eating-shits.dynv6.net/console/callback",
      scope: "openid profile email", state: crypto.randomBytes(12).toString("base64url"),
      code_challenge: challenge, code_challenge_method: "S256",
    });
    const ar = await req(`/oidc/auth?${params}`);
    await ar.text();
    if (ar.status !== 303) throw new Error(`admin authorize 返回 HTTP ${ar.status}`);
    const initR = await req("/api/experience", { method: "PUT", headers: appHeaders, body: JSON.stringify({ interactionEvent: "Register" }) });
    if (initR.status !== 204) throw new Error(`admin init Register 返回 HTTP ${initR.status}`);
    for (const body of [{ type: "username", value: adminUser }, { type: "password", value: adminPass }]) {
      const r = await req("/api/experience/profile", { method: "POST", headers: appHeaders, body: JSON.stringify(body) });
      if (r.status >= 300) throw new Error(`admin profile ${body.type} 失败 HTTP ${r.status}`);
    }
    await req("/api/experience/identification", { method: "POST", headers: appHeaders, body: JSON.stringify({}) });
    const sR = await req("/api/experience/submit", { method: "POST", headers: appHeaders });
    if (sR.status !== 200) throw new Error(`admin register submit 失败 HTTP ${sR.status}: ${(await sR.text()).slice(0, 200)}`);
    logtoEnv.LOGTO_ADMIN_CONSOLE_USERNAME = adminUser;
    logtoEnv.LOGTO_ADMIN_CONSOLE_PASSWORD = adminPass;
    saveLogtoEnv(logtoEnv);
    console.log(`[logto-setup] 已创建 Admin Console 初始管理员: ${adminUser}`);
  } catch (err) {
    console.warn(`[logto-setup] 跳过 Admin Console 自动初始化（可手动访问 /console/welcome 创建）: ${err.message}`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  // Node 20 内置同名 `--env-file` 参数：若未加 `--` 分隔符，Node 会把它放进 process.execArgv 而非 process.argv。
  // 两种形式（`--env-file x`、`--env-file=x` 以及 `-- --env-file x`）都兼容，默认 `./.env`。
  const allArgs = [...process.execArgv, ...process.argv.slice(2)];
  let envFile = path.resolve(process.cwd(), ".env");
  for (let i = 0; i < allArgs.length; i++) {
    if (allArgs[i] === "--env-file" && allArgs[i + 1]) envFile = path.resolve(allArgs[i + 1]);
    else if (allArgs[i].startsWith("--env-file=")) envFile = path.resolve(allArgs[i].slice("--env-file=".length));
  }
  try {
    await provisionLogto({ envFile });
  } catch (err) {
    console.error("setup-logto failed:", err.message);
    process.exit(1);
  }
}
