// ZITADEL v4 幂等自动配置脚本（Node 20+，零 npm 依赖，可独立 scp 到服务器运行）。
//
// 完成内容：
// 1) 确保登录策略启用 Passkey（passwordlessType=PASSWORDLESS_TYPE_ALLOWED）并保留密码兜底；
// 2) 确保目标用户（默认 master）存在、密码已知且无需下次修改（密码存 0600 文件）；
// 3) 确保 OIDC Public 客户端（auth_method=none、强制 PKCE、JWT access token）配置正确的回调地址；
// 4) 用真实用户密码走完整 Session + Authorization Code + PKCE S256 换取 token，核对真实 JWT 形态；
// 5) 写入非敏感配置到 --env-file（保留 LMSTUDIO_API_KEY、POCKET_ID_* 等），PAT 写入 data/zitadel.env（0600）。
//
// 用法：
//   node scripts/setup-zitadel.mjs --env-file ./.env.taskmaster --base-dir ~/data/zitadel

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { pathToFileURL } from "node:url";

function stripSlash(value) {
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

export function upsertEnvText(text, updates) {
  const lines = String(text || "").split(/\r?\n/);
  const remaining = new Map(Object.entries(updates).filter(([, v]) => v !== undefined && v !== null && v !== ""));
  const out = [];
  for (const line of lines) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=/);
    if (m && remaining.has(m[1])) {
      out.push(`${m[1]}=${remaining.get(m[1])}`);
      remaining.delete(m[1]);
    } else if (line.trim() !== "" || out.length) {
      out.push(line);
    }
  }
  for (const [k, v] of remaining) out.push(`${k}=${v}`);
  return out.join("\n").replace(/\n+$/, "") + "\n";
}

function writeSecretFile(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, { mode: 0o600 });
  try { fs.chmodSync(filePath, 0o600); } catch {}
}

function writeEnvFile(filePath, content) {
  fs.writeFileSync(filePath, content, { mode: 0o600 });
  try { fs.chmodSync(filePath, 0o600); } catch {}
}

function readTrim(filePath) {
  try { return fs.readFileSync(filePath, "utf8").trim(); } catch { return ""; }
}

function generatePassword() {
  // 长度 28，满足大小写/数字/符号复杂度，纯 ASCII 便于输入。
  const rand = crypto.randomBytes(18).toString("hex").slice(0, 20);
  return `Zt${rand}!7aB`;
}

function decodeJwtPart(part) {
  return JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
}

function matchUser(users, username) {
  const list = Array.isArray(users) ? users : [];
  return (
    list.find((u) =>
      u.username === username ||
      u.preferredLoginName === username ||
      (Array.isArray(u.loginNames) && u.loginNames.includes(username))
    ) ||
    list.find((u) =>
      (typeof u.username === "string" && u.username.startsWith(`${username}@`)) ||
      (Array.isArray(u.loginNames) && u.loginNames.some((l) => l.startsWith(`${username}@`))) ||
      u.human?.email?.email === username
    )
  );
}

export async function provisionZitadel(opts = {}, { fetchImpl = fetch } = {}) {
  const baseDir = path.resolve(opts.baseDir || process.env.ZITADEL_HOME || path.join(os.homedir(), "data", "zitadel"));
  const dataDir = path.join(baseDir, "data");
  const zitadelEnvPath = path.join(dataDir, "zitadel.env");
  const zitadelEnv = fs.existsSync(zitadelEnvPath) ? parseDotEnv(fs.readFileSync(zitadelEnvPath, "utf8")) : {};

  const domain = opts.domain || zitadelEnv.ZITADEL_EXTERNALDOMAIN || "zitadel.eating-shits.dynv6.net";
  const issuer = stripSlash(opts.issuer || process.env.ZITADEL_PUBLIC_ISSUER || `https://${domain}`);
  const internalUrl = stripSlash(opts.internalUrl || process.env.ZITADEL_INTERNAL_URL || "http://127.0.0.1:14121");
  const scopes = String(opts.scopes || process.env.ZITADEL_SCOPES || "openid profile email offline_access").trim();
  const username = opts.username || process.env.ZITADEL_REGISTER_USERNAME || "master";
  const email = opts.email || process.env.ZITADEL_REGISTER_EMAIL || "master@zitadel.local";
  const clientName = opts.clientName || "Taskmaster";
  const redirectUris = opts.redirectUris || [
    "https://taskmaster-alts.eating-shits.dynv6.net/",
    "https://taskmaster.eating-shits.dynv6.net/",
    "http://localhost:8080/",
  ];
  const postLogoutRedirectUris = opts.postLogoutRedirectUris || [
    "https://taskmaster-alts.eating-shits.dynv6.net/",
    "https://taskmaster.eating-shits.dynv6.net/",
  ];

  const patFile = opts.patFile || process.env.ZITADEL_PAT_FILE || path.join(baseDir, "bootstrap", "login-client.pat");
  const pat = String(opts.pat || process.env.ZITADEL_PAT || readTrim(patFile)).trim();
  if (!pat) throw new Error(`未找到 login-client PAT（查找路径: ${patFile}）`);

  const issuerUrl = new URL(issuer);
  const fwd = {
    Host: issuerUrl.host,
    "X-Forwarded-Host": issuerUrl.host,
    "X-Forwarded-Proto": issuerUrl.protocol.replace(":", "") || "https",
  };

  async function api(method, route, { token, body, form } = {}) {
    const headers = { Accept: "application/json", ...fwd };
    if (token) headers.Authorization = `Bearer ${token}`;
    let payload;
    if (form) {
      headers["Content-Type"] = "application/x-www-form-urlencoded";
      payload = new URLSearchParams(form).toString();
    } else if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      payload = JSON.stringify(body);
    }
    const res = await fetchImpl(`${internalUrl}${route}`, {
      method,
      headers,
      ...(payload !== undefined ? { body: payload } : {}),
      signal: typeof AbortSignal.timeout === "function" ? AbortSignal.timeout(20000) : undefined,
    });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = null; }
    if (!res.ok && res.status !== 201) {
      const msg = (data && (data.message || data.error_description || data.error)) || text.slice(0, 200);
      const err = new Error(`${method} ${route} 失败 HTTP ${res.status}: ${msg}`);
      err.status = res.status;
      throw err;
    }
    return { status: res.status, data, location: res.headers.get("location") || "" };
  }

  async function listAllUsers() {
    const out = [];
    let offset = 0;
    for (let page = 0; page < 10; page += 1) {
      const { data } = await api("POST", "/v2/users", { token: pat, body: { query: { limit: 100, offset } } });
      const rows = Array.isArray(data?.result) ? data.result : [];
      out.push(...rows);
      if (rows.length < 100) break;
      offset += 100;
    }
    return out;
  }

  // 完整 Authorization Code + PKCE S256：密码建 Session -> authorize -> CreateCallback -> 换 token。
  async function pkceLogin({ clientId, redirectUri, scope, loginName, password }) {
    const { data: session } = await api("POST", "/v2/sessions", {
      token: pat,
      body: { checks: { user: { loginName }, password: { password } } },
    });
    if (!session?.sessionId || !session?.sessionToken) throw new Error("创建 Session 未返回 sessionId/sessionToken");

    const verifier = crypto.randomBytes(32).toString("base64url");
    const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
    const authorizeUrl = new URL(`${internalUrl}/oauth/v2/authorize`);
    for (const [k, v] of Object.entries({
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: "code",
      scope,
      state: `setup-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`,
      code_challenge: challenge,
      code_challenge_method: "S256",
    })) authorizeUrl.searchParams.set(k, v);

    const ar = await fetchImpl(authorizeUrl, { method: "GET", headers: fwd, redirect: "manual" });
    const loc = ar.headers.get("location") || "";
    if (ar.status !== 302 && ar.status !== 303) throw new Error(`authorize 返回非跳转状态 HTTP ${ar.status}`);
    const locUrl = new URL(loc, issuer);

    let callbackUrl = "";
    const authReqId = locUrl.searchParams.get("authRequest") || locUrl.searchParams.get("auth_request");
    if (authReqId) {
      const { data: cb } = await api("POST", `/v2/oidc/auth_requests/${encodeURIComponent(authReqId)}`, {
        token: pat,
        body: { session: { sessionId: session.sessionId, sessionToken: session.sessionToken } },
      });
      callbackUrl = cb?.callbackUrl || "";
    } else if (locUrl.searchParams.get("code")) {
      callbackUrl = loc;
    } else {
      throw new Error(`authorize 跳转地址不含 authRequest: ${locUrl.pathname}`);
    }

    const cbUrl = new URL(callbackUrl);
    if (cbUrl.searchParams.get("error")) {
      throw new Error(`授权回调返回错误: ${cbUrl.searchParams.get("error")} ${cbUrl.searchParams.get("error_description") || ""}`);
    }
    const code = cbUrl.searchParams.get("code");
    if (!code) throw new Error("授权回调缺少 code");

    const { data: tokens } = await api("POST", "/oauth/v2/token", {
      form: {
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri,
        client_id: clientId,
        code_verifier: verifier,
      },
    });
    if (!tokens?.access_token) throw new Error("token 端点未返回 access_token");
    const parts = tokens.access_token.split(".");
    const header = parts.length === 3 ? decodeJwtPart(parts[0]) : null;
    const payload = parts.length === 3 ? decodeJwtPart(parts[1]) : null;
    return { tokens, header, payload };
  }

  // 1. 查询默认项目与内置 Management Console 客户端（PAT 具备只读权限）
  const { data: projectsData } = await api("POST", "/management/v1/projects/_search", { token: pat, body: {} });
  const projects = projectsData?.result || [];
  const project = projects.find((p) => p.name === "ZITADEL") || projects[0];
  if (!project?.id) throw new Error("未找到默认项目 ZITADEL");
  const projectId = project.id;
  const orgId = project.details?.resourceOwner || "";

  const { data: appsData } = await api("POST", `/management/v1/projects/${projectId}/apps/_search`, { token: pat, body: {} });
  const apps = appsData?.result || [];
  const consoleApp = apps.find((a) => a.name === "Management Console" && a.oidcConfig);
  if (!consoleApp) throw new Error("未找到内置 Management Console OIDC 应用，无法引导管理员 token");
  const consoleClientId = consoleApp.oidcConfig.clientId;
  const consoleRedirects = consoleApp.oidcConfig.redirectUris || [];
  const consoleRedirect = consoleRedirects.find((u) => u.startsWith(`${issuer}/`)) || consoleRedirects[0];

  // 2. 定位目标用户并确定其已知密码
  let users = await listAllUsers();
  let targetUser = matchUser(users, username);
  const masterPasswordFile = path.join(dataDir, "master-password");

  const passwordCandidates = [
    opts.password,
    process.env.ZITADEL_MASTER_PASSWORD,
    readTrim(masterPasswordFile),
    zitadelEnv.ZITADEL_FIRSTINSTANCE_ORG_HUMAN_PASSWORD,
  ].filter((v, i, arr) => v && arr.indexOf(v) === i);

  // initial-credentials.txt 兜底（解析“密码: xxx”）
  try {
    const txt = fs.readFileSync(path.join(dataDir, "initial-credentials.txt"), "utf8");
    const m = txt.match(/密码[:：]\s*(\S+)/);
    if (m && !passwordCandidates.includes(m[1])) passwordCandidates.push(m[1]);
  } catch {}

  let workingPassword = "";
  let adminToken = "";
  let lastAuthError = "";
  for (const pwd of passwordCandidates) {
    if (!targetUser) break;
    const loginNames = [...new Set([
      targetUser.preferredLoginName,
      ...(targetUser.loginNames || []),
      targetUser.username,
    ].filter(Boolean))];
    for (const loginName of loginNames) {
      try {
        const result = await pkceLogin({
          clientId: consoleClientId,
          redirectUri: consoleRedirect,
          scope: "openid profile email urn:zitadel:iam:org:project:id:zitadel:aud",
          loginName,
          password: pwd,
        });
        // 验证具备管理策略读取权限（IAM_OWNER）
        await api("GET", "/management/v1/policies/login", { token: result.tokens.access_token });
        workingPassword = pwd;
        adminToken = result.tokens.access_token;
        break;
      } catch (err) {
        lastAuthError = err.message;
      }
    }
    if (adminToken) break;
  }

  // 若目标用户非管理员或密码无法自动验证，尝试用 master 管理员密码获取 admin token
  if (!adminToken && targetUser && username !== "master") {
    const masterUser = matchUser(users, "master");
    for (const pwd of passwordCandidates) {
      if (!masterUser || adminToken) break;
      try {
        const result = await pkceLogin({
          clientId: consoleClientId,
          redirectUri: consoleRedirect,
          scope: "openid profile email urn:zitadel:iam:org:project:id:zitadel:aud",
          loginName: masterUser.preferredLoginName || masterUser.username,
          password: pwd,
        });
        await api("GET", "/management/v1/policies/login", { token: result.tokens.access_token });
        adminToken = result.tokens.access_token;
      } catch {}
    }
  }

  if (!adminToken) {
    throw new Error(`无法取得 ZITADEL 管理员 token（密码候选均未通过鉴权）。最后错误: ${lastAuthError}`);
  }

  // 创建缺失用户，或确保密码与已知密码一致（必要时通过管理接口重置，免下次改密）
  let passwordReset = false;
  if (!targetUser) {
    const newPass = opts.password || generatePassword();
    await api("POST", "/v2/users/human", {
      token: adminToken,
      body: {
        username,
        organization: orgId ? { orgId } : undefined,
        profile: { givenName: username, familyName: "Taskmaster" },
        email: { email, isVerified: true },
        password: { password: newPass, changeRequired: false },
      },
    });
    users = await listAllUsers();
    targetUser = matchUser(users, username);
    if (!targetUser) throw new Error("创建用户后仍无法检索到该用户");
    workingPassword = newPass;
    passwordReset = true;
  } else if (!workingPassword) {
    // 目标用户密码已变更或未知：用管理员权限重置为新的随机强密码，确保脚本可验证登录
    workingPassword = generatePassword();
    await api("POST", `/management/v1/users/${encodeURIComponent(targetUser.userId)}/password`, {
      token: adminToken,
      body: { password: workingPassword, noChangeRequired: true },
    });
    passwordReset = true;
  }
  if (passwordReset) writeSecretFile(masterPasswordFile, `${workingPassword}\n`);
  else writeSecretFile(masterPasswordFile, `${workingPassword}\n`);

  // 3. 确保登录策略开启 Passkey（passwordlessType）并保留密码登录兜底
  const { data: loginPolicyData } = await api("GET", "/management/v1/policies/login", { token: adminToken });
  const policy = loginPolicyData?.policy || {};
  const policyOk =
    policy.passwordlessType === "PASSWORDLESS_TYPE_ALLOWED" &&
    policy.allowUsernamePassword !== false;
  if (!policyOk) {
    const allowedFields = [
      "allowUsernamePassword", "allowRegister", "allowExternalIdp", "forceMfa", "passwordlessType",
      "hidePasswordReset", "ignoreUnknownUsernames", "defaultRedirectUri", "passwordCheckLifetime",
      "externalLoginCheckLifetime", "mfaInitSkipLifetime", "secondFactorCheckLifetime",
      "multiFactorCheckLifetime", "allowDomainDiscovery", "disableLoginWithEmail",
      "disableLoginWithPhone", "forceMfaLocalOnly",
    ];
    const body = {};
    for (const k of allowedFields) if (policy[k] !== undefined) body[k] = policy[k];
    body.allowUsernamePassword = true;
    body.passwordlessType = "PASSWORDLESS_TYPE_ALLOWED";
    await api("PUT", "/admin/v1/policies/login", { token: adminToken, body });
  }

  // 4. 确保 OIDC Public 客户端（PKCE 强制、auth_method=none、JWT access token）
  const desiredOidc = {
    redirectUris: [...new Set(redirectUris)],
    responseTypes: ["OIDC_RESPONSE_TYPE_CODE"],
    grantTypes: ["OIDC_GRANT_TYPE_AUTHORIZATION_CODE", "OIDC_GRANT_TYPE_REFRESH_TOKEN"],
    appType: "OIDC_APP_TYPE_USER_AGENT",
    authMethodType: "OIDC_AUTH_METHOD_TYPE_NONE",
    postLogoutRedirectUris: [...new Set(postLogoutRedirectUris)],
    devMode: false,
    accessTokenType: "OIDC_TOKEN_TYPE_JWT",
  };

  const appsNow = (await api("POST", `/management/v1/projects/${projectId}/apps/_search`, { token: adminToken, body: {} })).data.result || [];
  let app = appsNow.find((a) => a.name === clientName && a.oidcConfig);
  let clientId = "";
  if (!app) {
    const created = (await api("POST", `/management/v1/projects/${projectId}/apps/oidc`, {
      token: adminToken,
      body: { name: clientName, ...desiredOidc },
    })).data;
    clientId = created.clientId;
    app = { id: created.appId, oidcConfig: desiredOidc };
  } else {
    clientId = app.oidcConfig.clientId;
    const cur = app.oidcConfig;
    const mergedRedirect = [...new Set([...(cur.redirectUris || []), ...desiredOidc.redirectUris])];
    const mergedLogout = [...new Set([...(cur.postLogoutRedirectUris || []), ...desiredOidc.postLogoutRedirectUris])];
    const mergedGrants = [...new Set([...(cur.grantTypes || []), ...desiredOidc.grantTypes])];
    const needsUpdate =
      cur.authMethodType !== desiredOidc.authMethodType ||
      cur.appType !== desiredOidc.appType ||
      cur.accessTokenType !== desiredOidc.accessTokenType ||
      Boolean(cur.devMode) !== false ||
      JSON.stringify(cur.responseTypes || []) !== JSON.stringify(desiredOidc.responseTypes) ||
      JSON.stringify(mergedRedirect) !== JSON.stringify(cur.redirectUris || []) ||
      JSON.stringify(mergedLogout) !== JSON.stringify(cur.postLogoutRedirectUris || []) ||
      JSON.stringify(mergedGrants) !== JSON.stringify(cur.grantTypes || []);

    if (needsUpdate) {
      const body = {
        redirectUris: mergedRedirect,
        responseTypes: desiredOidc.responseTypes,
        grantTypes: mergedGrants,
        appType: desiredOidc.appType,
        authMethodType: desiredOidc.authMethodType,
        postLogoutRedirectUris: mergedLogout,
        devMode: false,
        accessTokenType: desiredOidc.accessTokenType,
        accessTokenRoleAssertion: Boolean(cur.accessTokenRoleAssertion),
        idTokenRoleAssertion: Boolean(cur.idTokenRoleAssertion),
        idTokenUserinfoAssertion: Boolean(cur.idTokenUserinfoAssertion),
        clockSkew: cur.clockSkew || "0s",
        additionalOrigins: cur.additionalOrigins || [],
        skipNativeAppSuccessPage: Boolean(cur.skipNativeAppSuccessPage),
      };
      await api("PUT", `/management/v1/projects/${projectId}/apps/${app.id}/oidc_config`, { token: adminToken, body });
    }
  }

  // 5. 用目标用户密码在 Taskmaster 客户端上走完整 PKCE 验证真实 access token 结构
  const verifyResult = await pkceLogin({
    clientId,
    redirectUri: desiredOidc.redirectUris[0],
    scope: scopes,
    loginName: targetUser.preferredLoginName || targetUser.username,
    password: workingPassword,
  });
  const { header, payload } = verifyResult;
  if (!header || !payload || !header.alg || header.alg.startsWith("A")) {
    throw new Error(`Taskmaster access token 不是预期的 JWT（header=${JSON.stringify(header)}），请检查 accessTokenType=JWT 配置`);
  }
  if (String(payload.iss).replace(/\/+$/, "") !== issuer) throw new Error("实测 token iss 与配置 issuer 不一致");
  const audList = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (!audList.includes(clientId)) throw new Error("实测 token aud 不含 clientId");

  // 6. 持久化密钥与非敏感配置
  const envSecretExisting = fs.existsSync(zitadelEnvPath) ? fs.readFileSync(zitadelEnvPath, "utf8") : "";
  writeEnvFile(zitadelEnvPath, upsertEnvText(envSecretExisting, { ZITADEL_PAT: pat }));
  // upsertEnvText 对含特殊字符值不加引号，PAT 为 base64url 安全字符，但为保险统一给该行加双引号
  const secretTxt = fs.readFileSync(zitadelEnvPath, "utf8").replace(/^ZITADEL_PAT=(?!")(.*)$/m, 'ZITADEL_PAT="$1"');
  writeEnvFile(zitadelEnvPath, secretTxt);

  const initialCredPath = path.join(dataDir, "initial-credentials.txt");
  if (fs.existsSync(initialCredPath) && passwordReset && username === "master") {
    const updated = fs.readFileSync(initialCredPath, "utf8").replace(/(密码[:：]\s*)\S+/, `$1${workingPassword}`);
    writeSecretFile(initialCredPath, updated);
  }

  const envFile = path.resolve(opts.envFile || process.env.ZITADEL_ENV_OUTPUT || "./.env");
  const existingEnv = fs.existsSync(envFile) ? fs.readFileSync(envFile, "utf8") : "";
  const nextEnv = upsertEnvText(existingEnv, {
    ZITADEL_ISSUER: issuer,
    ZITADEL_CLIENT_ID: clientId,
    ZITADEL_INTERNAL_URL: internalUrl,
    ZITADEL_SCOPES: scopes,
    ZITADEL_ENV_FILE: zitadelEnvPath,
    ZITADEL_REGISTER_USERNAME: username,
  });
  fs.mkdirSync(path.dirname(envFile), { recursive: true });
  writeEnvFile(envFile, nextEnv);

  return {
    ok: true,
    issuer,
    internalUrl,
    clientId,
    projectId,
    scopes,
    username,
    userId: targetUser.userId,
    loginName: targetUser.preferredLoginName || targetUser.username,
    envFile,
    zitadelEnvFile: zitadelEnvPath,
    masterPasswordFile,
    tokenShape: {
      header,
      payloadKeys: Object.keys(payload || {}).sort(),
      audCount: audList.length,
      hasClientIdClaim: Boolean(payload?.client_id),
      scopeClaimPresent: Boolean(payload?.scope || payload?.scp),
    },
  };
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--env-file") out.envFile = argv[++i];
    else if (a === "--base-dir") out.baseDir = argv[++i];
    else if (a === "--issuer") out.issuer = argv[++i];
    else if (a === "--internal-url") out.internalUrl = argv[++i];
    else if (a === "--username") out.username = argv[++i];
    else if (a === "--password-file") out.passwordFile = argv[++i];
    else if (a === "--help" || a === "-h") {
      console.log("用法: node scripts/setup-zitadel.mjs [--env-file ./.env] [--base-dir ~/data/zitadel] [--issuer https://...] [--internal-url http://127.0.0.1:14121] [--username master]");
      process.exit(0);
    }
  }
  if (out.passwordFile && !out.password) out.password = readTrim(out.passwordFile);
  return out;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.envFile) process.env.ZITADEL_ENV_OUTPUT = path.resolve(opts.envFile);
  provisionZitadel(opts)
    .then((result) => {
      console.log("ZITADEL 配置完成：");
      console.log(JSON.stringify(result, null, 2));
    })
    .catch((err) => {
      console.error("setup-zitadel 失败:", err.message);
      process.exit(1);
    });
}
