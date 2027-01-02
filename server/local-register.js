// Mints a short-lived Pocket ID one-time login URL (/lc/<token>) for verified local clients.
// Uses Pocket ID's admin REST API over the loopback internal URL with X-API-Key, which is
// read server-side only and never sent to the browser. The returned link lands the user
// on Pocket ID's /signup/add-passkey page (allowed by Caddy's LAN-only ACL) so they can
// bind a passkey to the target account, then return to Taskmaster to log in.

function asList(value) {
  if (Array.isArray(value)) return value;
  if (Array.isArray(value?.data)) return value.data;
  return [];
}

export function buildRegisterUrl(publicBaseUrl, token) {
  const base = String(publicBaseUrl || "").replace(/\/+$/, "");
  const redirect = encodeURIComponent("/signup/add-passkey");
  return `${base}/lc/${encodeURIComponent(token)}?redirect=${redirect}`;
}

export async function mintLocalRegisterUrl({ config, fetchImpl = fetch }) {
  const apiBase = (config.internalBaseUrl || config.issuer).replace(/\/+$/, "");
  const username = config.registerUsername || "master";
  const ttl = config.registerTtl || "30m";
  const timeout = (ms) => (typeof AbortSignal.timeout === "function" ? AbortSignal.timeout(ms) : undefined);

  async function adminApi(method, route, body) {
    const res = await fetchImpl(`${apiBase}${route}`, {
      method,
      headers: {
        "X-API-Key": config.pocketIdApiKey,
        "Content-Type": "application/json",
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: timeout(8000),
    });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = null; }
    if (!res.ok && res.status !== 204) {
      throw new Error(`Pocket ID admin ${method} ${route} failed (HTTP ${res.status})`);
    }
    return data;
  }

  const users = asList(await adminApi("GET", `/api/admin/users?pagination%5Blimit%5D=100&search=${encodeURIComponent(username)}`));
  const user = users.find((u) => u && u.username === username);
  if (!user || !user.id) throw new Error(`Pocket ID user "${username}" not found`);

  const oat = await adminApi("POST", `/api/admin/users/${encodeURIComponent(user.id)}/one-time-access-token`, { ttl });
  if (!oat || typeof oat.token !== "string" || !oat.token) throw new Error("Pocket ID did not return a one-time token");
  return buildRegisterUrl(config.issuer, oat.token);
}
