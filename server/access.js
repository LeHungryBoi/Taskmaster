// Local-vs-public access classification for the gateway (pure logic).
// Caddy overwrites X-Taskmaster-Access-Mode on every proxied request from its own
// remote_ip ACL (@localClient == @pidLocalAllowed), so clients behind Caddy cannot spoof it.

const ACCESS_HEADER = "x-taskmaster-access-mode";

export function isLoopbackAddress(address) {
  const value = String(address || "").trim().toLowerCase();
  return value === "::1" || value === "::ffff:127.0.0.1" || value.startsWith("127.");
}

export function classifyAccessMode(req) {
  const raw = req?.headers?.[ACCESS_HEADER];
  const headerValue = String(Array.isArray(raw) ? raw[0] : raw || "").trim().toLowerCase();
  const fromLoopback = isLoopbackAddress(req?.socket?.remoteAddress);
  // Explicit "public" from Caddy always wins (Caddy itself connects from 127.0.0.1).
  if (headerValue === "public") return "public";
  // Only honor "local" (or direct-loopback fallback) when the TCP peer is on loopback.
  if (headerValue === "local") return fromLoopback ? "local" : "public";
  return fromLoopback ? "local" : "public";
}

export const ACCESS_MODE_HEADER = ACCESS_HEADER;
