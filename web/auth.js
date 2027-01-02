// Pure OIDC Authorization Code + PKCE (S256) helpers for Pocket ID public clients.
// No DOM, no storage side effects: safe to import and unit-test in Node and the browser.

export function bytesToBase64Url(bytes) {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function randomUrlSafe(byteLength = 32, cryptoImpl = globalThis.crypto) {
  const bytes = new Uint8Array(byteLength);
  cryptoImpl.getRandomValues(bytes);
  return bytesToBase64Url(bytes);
}

export async function deriveCodeChallenge(codeVerifier, cryptoImpl = globalThis.crypto) {
  const data = new TextEncoder().encode(codeVerifier);
  const digest = await cryptoImpl.subtle.digest("SHA-256", data);
  return bytesToBase64Url(new Uint8Array(digest));
}

export async function createPkcePair(cryptoImpl = globalThis.crypto) {
  const codeVerifier = randomUrlSafe(32, cryptoImpl);
  const codeChallenge = await deriveCodeChallenge(codeVerifier, cryptoImpl);
  return { codeVerifier, codeChallenge };
}

export function buildAuthorizeUrl({
  authorizationEndpoint,
  clientId,
  redirectUri,
  scopes = "openid profile email offline_access",
  state,
  codeChallenge,
  extraParams = {},
}) {
  const url = new URL(authorizationEndpoint);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("scope", scopes);
  url.searchParams.set("state", state);
  url.searchParams.set("code_challenge", codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  for (const [k, v] of Object.entries(extraParams)) {
    if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, String(v));
  }
  return url.toString();
}

export function decodeJwtPayload(jwt) {
  try {
    const parts = String(jwt || "").split(".");
    if (parts.length !== 3) return null;
    const b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
    const bytes = Uint8Array.from(atob(padded), (ch) => ch.charCodeAt(0));
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return null;
  }
}

function extractDisplayUser(idToken, fallbackSub = "") {
  const claims = decodeJwtPayload(idToken) || {};
  const name = claims.name || claims.display_name || claims.preferred_username || claims.email || "用户";
  return {
    sub: claims.sub || fallbackSub,
    name,
    username: claims.preferred_username || "",
    email: claims.email || "",
    picture: claims.picture || "",
  };
}

export function normalizeTokenResponse(data, nowMs = Date.now(), previous = null) {
  if (!data || typeof data.access_token !== "string" || !data.access_token) {
    throw new Error("令牌响应缺少 access_token");
  }
  const expiresInSec = Number(data.expires_in || 3600);
  const accessClaims = decodeJwtPayload(data.access_token) || {};
  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token || (previous && previous.refreshToken) || "",
    idToken: data.id_token || (previous && previous.idToken) || "",
    expiresAt: nowMs + expiresInSec * 1000,
    scope: data.scope || "",
    user: data.id_token ? extractDisplayUser(data.id_token, accessClaims.sub) : (previous ? previous.user : null),
  };
}

async function postTokenRequest(tokenEndpoint, params, fetchImpl = fetch) {
  const body = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== "") body.set(k, v);
  }
  const res = await fetchImpl(tokenEndpoint, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: body.toString(),
  });
  const text = await res.text();
  let json = {};
  try { json = JSON.parse(text); } catch { /* non-JSON error body */ }
  if (!res.ok) {
    const err = new Error(json.error_description || json.error || `令牌端点返回 HTTP ${res.status}`);
    err.status = res.status;
    err.code = json.error || "token_request_failed";
    throw err;
  }
  return json;
}

export async function exchangeCodeForTokens({
  tokenEndpoint,
  clientId,
  code,
  redirectUri,
  codeVerifier,
  extraParams = {},
  fetchImpl = fetch,
}) {
  const data = await postTokenRequest(tokenEndpoint, {
    grant_type: "authorization_code",
    client_id: clientId,
    code,
    redirect_uri: redirectUri,
    code_verifier: codeVerifier,
    ...extraParams,
  }, fetchImpl);
  return normalizeTokenResponse(data);
}

export async function refreshAccessToken({ tokenEndpoint, clientId, refreshToken, fetchImpl = fetch }) {
  const data = await postTokenRequest(tokenEndpoint, {
    grant_type: "refresh_token",
    client_id: clientId,
    refresh_token: refreshToken,
  }, fetchImpl);
  return normalizeTokenResponse(data, Date.now(), { refreshToken });
}

export async function revokeToken({ revocationEndpoint, clientId, token, fetchImpl = fetch }) {
  if (!token || !revocationEndpoint) return false;
  try {
    const body = new URLSearchParams({ client_id: clientId, token });
    const res = await fetchImpl(revocationEndpoint, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: body.toString(),
    });
    return res.ok;
  } catch {
    return false;
  }
}

export function isSessionUsable(session, nowMs = Date.now(), skewMs = 30000) {
  return Boolean(session && session.accessToken && Number(session.expiresAt) - skewMs > nowMs);
}

export function buildRedirectUri(locationLike) {
  const origin = locationLike.origin;
  let pathname = locationLike.pathname || "/";
  if (pathname.endsWith("/index.html")) pathname = pathname.slice(0, -"index.html".length);
  if (!pathname.endsWith("/")) pathname += "/";
  return origin + pathname;
}

