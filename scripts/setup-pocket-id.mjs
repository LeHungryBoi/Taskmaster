// Idempotent Pocket ID provisioning for Taskmaster via REST API and STATIC_API_KEY (or admin X-API-Key).
// Creates/updates: user group, admin user (if none), public PKCE OIDC client restricted to the group,
// writes non-secret client config into .env (preserving LMSTUDIO_API_KEY), and mints a one-time login link.
//
// Usage (Node 20+):
//   POCKET_ID_URL=http://127.0.0.1:1411 \
//   POCKET_ID_PUBLIC_URL=https://pocketid.example.com \
//   POCKET_ID_API_KEY=<STATIC_API_KEY> \
//   TASKMASTER_CALLBACK_URL=https://taskmaster.example.com/ \
//   ENV_FILE=./.env \
//   node scripts/setup-pocket-id.mjs

import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseDotEnv } from "../server/config.js";

const CLIENT_CREATE_FIELDS = [
  "accessTokenDurationMinutes", "backchannelLogoutURL", "callbackURLs", "credentials",
  "darkLogoUrl", "deviceCodeEnabled", "disabled", "hasDarkLogo", "hasLogo", "isGroupRestricted",
  "isPublic", "launchURL", "logoUrl", "logoutCallbackURLs", "notes", "pkceEnabled",
  "refreshTokenDurationMinutes", "requiresPushedAuthorizationRequests", "requiresReauthentication",
  "skipConsent", "tokenSigningAlg",
];

function pickClientFields(src) {
  const out = { name: src.name };
  for (const k of CLIENT_CREATE_FIELDS) {
    if (src[k] !== undefined) out[k] = src[k];
  }
  return out;
}

function upsertEnvText(text, updates) {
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

export { upsertEnvText };

export async function provisionPocketId(opts, fetchImpl = fetch) {
  const apiBase = opts.apiUrl.replace(/\/+$/, "");
  const publicBase = (opts.publicUrl || opts.apiUrl).replace(/\/+$/, "");
  const headers = { "X-API-Key": opts.apiKey, "Content-Type": "application/json" };

  async function api(method, route, body) {
    const res = await fetchImpl(`${apiBase}${route}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = text.slice(0, 300); }
    if (!res.ok && res.status !== 204) {
      const detail = (data && (data.detail || data.error || data.message)) || text.slice(0, 200);
      throw new Error(`${method} ${route} failed: HTTP ${res.status} (${detail})`);
    }
    return data;
  }

  const asList = (v) => (Array.isArray(v) ? v : Array.isArray(v?.data) ? v.data : []);

  // 1. Group
  const groupName = opts.groupName || "taskmaster-users";
  let groups = asList(await api("GET", `/api/admin/user-groups?pagination%5Blimit%5D=100&search=${encodeURIComponent(groupName)}`));
  let group = groups.find((g) => g.name === groupName);
  if (!group) {
    group = await api("POST", "/api/admin/user-groups", { name: groupName, friendlyName: "Taskmaster Users" });
  }

  // 2. User (create admin if user does not exist)
  const username = opts.username || "master";
  const email = opts.email || "master@example.com";
  let users = asList(await api("GET", `/api/admin/users?pagination%5Blimit%5D=100&search=${encodeURIComponent(username)}`));
  let user = users.find((u) => u.username === username);
  if (!user) {
    user = await api("POST", "/api/admin/users", {
      username,
      email,
      emailVerified: true,
      displayName: username,
      isAdmin: true,
      userGroupIds: [group.id],
    });
  }

  // Ensure membership in group without dropping existing members
  const groupDetail = await api("GET", `/api/admin/user-groups/${group.id}`);
  const memberIds = new Set((groupDetail.users || []).map((u) => u.id || u));
  memberIds.add(user.id);
  await api("PUT", `/api/admin/user-groups/${group.id}/users`, { userIds: [...memberIds] });

  // 3. Public OIDC client with PKCE
  const callbackUrls = [...new Set(opts.callbackUrls.filter(Boolean))];
  const clientName = opts.clientName || "Taskmaster Web";
  let clients = asList(await api("GET", `/api/admin/clients?pagination%5Blimit%5D=100`));
  let client = clients.find((c) => c.name === clientName);
  const desired = {
    name: clientName,
    isPublic: true,
    pkceEnabled: true,
    skipConsent: true,
    isGroupRestricted: true,
    callbackURLs: callbackUrls,
    logoutCallbackURLs: callbackUrls,
    requiresReauthentication: false,
    requiresPushedAuthorizationRequests: false,
    notes: client ? (client.notes || "") : "Provisioned by Taskmaster setup-pocket-id.mjs",
  };
  if (client) {
    const body = { ...pickClientFields(client), ...desired };
    client = await api("PUT", `/api/admin/clients/${client.id}`, body);
  } else {
    client = await api("POST", "/api/admin/clients", { ...desired });
  }
  await api("PUT", `/api/admin/clients/${client.id}/allowed-user-groups`, { userGroupIds: [group.id] });

  // 3.5 Defense in depth: disable public self-signup in Pocket ID itself.
  // Passkey registration from public internet is additionally blocked by Caddy's LAN-only ACL.
  const cfgRaw = await api("GET", "/api/admin/application-configuration");
  const cfgItems = Array.isArray(cfgRaw) ? cfgRaw : Array.isArray(cfgRaw?.items) ? cfgRaw.items : [];
  if (cfgItems.length) {
    const cfgBody = {};
    for (const item of cfgItems) {
      if (item && item.key) cfgBody[item.key] = item.value;
    }
    if (cfgBody.allowUserSignups !== "disabled") {
      cfgBody.allowUserSignups = "disabled";
      await api("PUT", "/api/admin/application-configuration", cfgBody);
    }
  }

  // 4. One-time login link (to bootstrap passkey enrollment without password)
  let loginUrl = "";
  if (opts.createLoginLink !== false) {
    const oat = await api("POST", `/api/admin/users/${user.id}/one-time-access-token`, { ttl: opts.loginTtl || "24h" });
    loginUrl = `${publicBase}/lc/${oat.token}`;
  }

  // 5. Persist non-secret config into .env (preserving LMSTUDIO_API_KEY)
  if (opts.envFile) {
    const existing = fs.existsSync(opts.envFile) ? fs.readFileSync(opts.envFile, "utf8") : "";
    const next = upsertEnvText(existing, {
      POCKET_ID_ISSUER: publicBase,
      POCKET_ID_INTERNAL_URL: opts.internalUrl || apiBase,
      POCKET_ID_CLIENT_ID: client.id,
      ...(opts.lmStudioBaseUrl ? { LMSTUDIO_BASE_URL: opts.lmStudioBaseUrl } : {}),
      ...(opts.publicBasePath ? { PUBLIC_BASE_PATH: opts.publicBasePath } : {}),
    });
    fs.writeFileSync(opts.envFile, next, { mode: 0o600 });
    try { fs.chmodSync(opts.envFile, 0o600); } catch {}
  }

  return {
    issuer: publicBase,
    clientId: client.id,
    callbackUrls,
    groupName: group.name,
    username: user.username,
    userId: user.id,
    loginUrl,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const callbackUrl = process.env.TASKMASTER_CALLBACK_URL || "http://localhost:18081/";
  const extraCallbacks = (process.env.TASKMASTER_EXTRA_CALLBACK_URLS || "")
    .split(",").map((s) => s.trim()).filter(Boolean);
  try {
    const result = await provisionPocketId({
      apiUrl: process.env.POCKET_ID_URL || "http://127.0.0.1:1411",
      publicUrl: process.env.POCKET_ID_PUBLIC_URL || process.env.POCKET_ID_URL || "http://localhost:1411",
      internalUrl: process.env.POCKET_ID_INTERNAL_URL,
      apiKey: process.env.POCKET_ID_API_KEY,
      username: process.env.TASKMASTER_USERNAME || "master",
      email: process.env.TASKMASTER_EMAIL || "master@example.com",
      groupName: process.env.TASKMASTER_GROUP || "taskmaster-users",
      callbackUrls: [callbackUrl, ...extraCallbacks],
      lmStudioBaseUrl: process.env.LMSTUDIO_BASE_URL,
      publicBasePath: process.env.PUBLIC_BASE_PATH,
      envFile: process.env.ENV_FILE || "",
    });
    console.log(JSON.stringify(result, null, 2));
  } catch (err) {
    console.error("setup-pocket-id failed:", err.message);
    process.exit(1);
  }
}
