// Configuration loading and .env parsing (pure logic, no side effects at import time).

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readZitadelConfig, createZitadelProvider } from "./zitadel.js";
import { readLogtoConfig, createLogtoProvider } from "./logto.js";

export function parseDotEnv(text) {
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

export function loadEnvFile(envFile) {
  if (!envFile || !fs.existsSync(envFile)) return {};
  return parseDotEnv(fs.readFileSync(envFile, "utf8"));
}

function stripTrailingSlash(url) {
  return String(url || "").trim().replace(/\/+$/, "");
}

export function normalizeBasePath(basePath) {
  const raw = String(basePath || "").trim();
  if (!raw || raw === "/") return "";
  const withLead = raw.startsWith("/") ? raw : `/${raw}`;
  return withLead.replace(/\/+$/, "");
}

export function defaultEnvFilePath() {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, "..", ".env");
}

export function readConfig({ env = process.env, envFile = defaultEnvFilePath() } = {}) {
  const merged = { ...loadEnvFile(envFile), ...env };
  const issuer = stripTrailingSlash(merged.POCKET_ID_ISSUER);
  const clientId = String(merged.POCKET_ID_CLIENT_ID || "").trim();
  const lmStudioApiKey = String(merged.LMSTUDIO_API_KEY || "").trim();
  const errors = [];
  if (!issuer || !/^https?:\/\//i.test(issuer)) errors.push("POCKET_ID_ISSUER must be an http(s) URL");
  if (!clientId) errors.push("POCKET_ID_CLIENT_ID is required");
  if (!lmStudioApiKey) errors.push("LMSTUDIO_API_KEY is required (store it in .env, never in browser code)");
  if (errors.length) {
    throw new Error("Gateway configuration error: " + errors.join("; "));
  }

  const internalBaseUrl = stripTrailingSlash(merged.POCKET_ID_INTERNAL_URL) || issuer;
  const jwksUrl = merged.POCKET_ID_JWKS_URL || `${internalBaseUrl}/.well-known/jwks.json`;
  const lmStudioBaseUrl = stripTrailingSlash(merged.LMSTUDIO_BASE_URL || "http://8G.local:1234/v1");
  const scopes = String(merged.POCKET_ID_SCOPES || "openid profile email offline_access").trim();

  // Server-only Pocket ID API key for local passkey registration (never sent to browser).
  // Defaults to STATIC_API_KEY from pocket-id/pocket-id.env next to gateway .env on cuteboi.
  const envDir = path.dirname(envFile || defaultEnvFilePath());
  const pocketEnvFile = merged.POCKET_ID_ENV_FILE || path.join(envDir, "pocket-id", "pocket-id.env");
  const pocketEnv = loadEnvFile(pocketEnvFile);
  const pocketIdApiKey = String(
    merged.POCKET_ID_API_KEY || merged.STATIC_API_KEY || pocketEnv.STATIC_API_KEY || ""
  ).trim();

  const authProviders = {};
  const zitadelCfg = readZitadelConfig(merged);
  if (zitadelCfg) authProviders.zitadel = createZitadelProvider(zitadelCfg);
  const logtoCfg = readLogtoConfig(merged);
  if (logtoCfg) authProviders.logto = createLogtoProvider(logtoCfg);

  return {
    issuer,
    clientId,
    internalBaseUrl,
    jwksUrl,
    pocketIdApiKey,
    registerUsername: String(merged.POCKET_ID_REGISTER_USERNAME || "master").trim() || "master",
    registerTtl: String(merged.POCKET_ID_REGISTER_TTL || "30m").trim() || "30m",
    lmStudioBaseUrl,
    lmStudioApiKey,
    scopes,
    authProviders,
    host: String(merged.HOST || "127.0.0.1").trim(),
    port: Number.parseInt(merged.PORT || "18081", 10),
    basePath: normalizeBasePath(merged.PUBLIC_BASE_PATH || ""),
    webDir: path.resolve(merged.WEB_DIR || path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "web")),
  };
}

export function publicAuthConfig(config, accessMode = "public") {
  const local = accessMode === "local";
  const providers = {
    pocketid: {
      name: "pocketid",
      label: "Pocket ID",
      issuer: config.issuer,
      clientId: config.clientId,
      authorizationEndpoint: `${config.issuer}/authorize`,
      tokenEndpoint: `${config.issuer}/api/oidc/token`,
      endSessionEndpoint: `${config.issuer}/api/oidc/end-session`,
      revocationEndpoint: `${config.issuer}/api/oidc/revoke`,
      scopes: config.scopes,
      extraParams: {},
      allowRegistration: local && Boolean(config.pocketIdApiKey),
      registrationLabel: "注册 / 绑定 Passkey（仅本地 Local）",
      registrationHint: "仅限本地网络：在新标签页打开 Pocket ID 绑定 Passkey（指纹/人脸/安全密钥），完成后回到本页登录。",
      description: "纯 Passkey 轻量认证（原有方案，保留作对照）。",
    },
  };
  for (const [name, p] of Object.entries(config.authProviders || {})) {
    if (!p || !p.issuer) continue;
    providers[name] = {
      name: p.name || name,
      label: p.label || name,
      issuer: p.issuer,
      clientId: p.clientId,
      authorizationEndpoint: p.authorizationEndpoint,
      tokenEndpoint: p.tokenEndpoint,
      endSessionEndpoint: p.endSessionEndpoint || "",
      revocationEndpoint: p.revocationEndpoint || "",
      scopes: p.scopes,
      extraParams: p.extraParams || {},
      allowRegistration: local && Boolean(p.allowRegistration),
      registrationLabel: p.registrationLabel || "注册 / 绑定 Passkey（仅本地）",
      registrationHint: p.registrationHint || "在新标签页完成注册或绑定 Passkey 后回到本页登录。",
      signupUrl: p.signupUrl || p.issuer,
      description: p.description || "",
    };
  }
  return {
    issuer: config.issuer,
    clientId: config.clientId,
    authorizationEndpoint: `${config.issuer}/authorize`,
    tokenEndpoint: `${config.issuer}/api/oidc/token`,
    endSessionEndpoint: `${config.issuer}/api/oidc/end-session`,
    revocationEndpoint: `${config.issuer}/api/oidc/revoke`,
    scopes: config.scopes,
    accessMode: local ? "local" : "public",
    allowRegistration: local && Boolean(config.pocketIdApiKey),
    providers,
  };
}
