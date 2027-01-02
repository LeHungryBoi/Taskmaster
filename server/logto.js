// Logto (v1.47+) OIDC provider integration for the Taskmaster gateway.
// Zero external dependencies: node builtins + shared jwt-verifier helpers.
//
// Token formats in Logto (实测 v1.47.0):
// - Pure OIDC scopes (`openid profile email ...`) yield an OPAQUE access token (43 chars) for /oidc/me.
//   Web Token Exchange without `resource` also yields an opaque token even when authorize had resource.
//   Opaque tokens are verified server-side via RFC 7662 introspection at `<issuerPath>/token/introspection`
//   over loopback (`LOGTO_INTERNAL_URL`), binding `client_id`, `iss`, `exp`, `sub` and `openid` scope.
// - Resource-bound access tokens (e.g. obtained by passing `resource` on refresh) are ES384 JWTs
//   (`typ: at+jwt`, `aud` = API resource indicator, `client_id` = SPA client id, no `openid` in scope).
//   JWTs are verified locally against JWKS from `<internalUrl><issuerPath>/jwks`.

import crypto from "node:crypto";
import { splitJwt, verifyJwtSignature, TokenVerifyError } from "./jwt-verifier.js";

const ALLOWED_ALGS = new Set(["ES384", "ES256", "RS256", "PS256", "EdDSA"]);
const CLOCK_TOLERANCE_SEC = 60;

function stripSlash(value) {
  return String(value || "").trim().replace(/\/+$/, "");
}

function timeoutSignal(ms) {
  return typeof AbortSignal.timeout === "function" ? AbortSignal.timeout(ms) : undefined;
}

function decodeEs384(jwk, signingInput, signature) {
  let key;
  try {
    key = crypto.createPublicKey({ key: jwk, format: "jwk" });
  } catch {
    throw new TokenVerifyError("invalid_key", "Cannot construct EC public key from JWK");
  }
  const data = Buffer.isBuffer(signingInput) ? signingInput : Buffer.from(signingInput);
  let ok = false;
  try {
    ok = crypto.verify("sha384", data, { key, dsaEncoding: "ieee-p1363" }, signature);
  } catch {
    ok = false;
  }
  if (!ok) throw new TokenVerifyError("invalid_signature", "Token signature verification failed");
  return true;
}

export function readLogtoConfig(env = process.env) {
  const endpoint = stripSlash(env.LOGTO_ENDPOINT);
  const issuer = stripSlash(env.LOGTO_ISSUER) || (endpoint ? `${endpoint}/oidc` : "");
  const clientId = String(env.LOGTO_CLIENT_ID || "").trim();
  if (!issuer || !clientId) return null;

  const scopes = String(env.LOGTO_SCOPES || "openid profile email offline_access").trim();
  const internalUrl = stripSlash(env.LOGTO_INTERNAL_URL) || stripSlash(endpoint) || issuer;
  const resource = stripSlash(env.LOGTO_RESOURCE);

  return {
    issuer,
    endpoint: endpoint || (issuer.endsWith("/oidc") ? issuer.slice(0, -5) : issuer),
    clientId,
    internalUrl,
    scopes: scopes || "openid profile email offline_access",
    resource,
    adminUsername: String(env.LOGTO_ADMIN_USERNAME || "master").trim() || "master",
  };
}

export function createLogtoProvider(cfg, { fetchImpl = fetch } = {}) {
  if (!cfg || !cfg.issuer || !cfg.clientId) {
    throw new Error("createLogtoProvider requires issuer and clientId");
  }
  const issuer = stripSlash(cfg.issuer);
  const clientId = String(cfg.clientId).trim();
  const issuerUrl = new URL(issuer);
  const issuerPath = issuerUrl.pathname.replace(/\/+$/, ""); // "/oidc" for Logto
  const publicOrigin = issuerUrl.origin; // "https://logto.eating-shits.dynv6.net"
  const internalBase = stripSlash(cfg.internalUrl || cfg.endpoint || issuer);
  // Logto OIDC discovery (实测): issuer is `<publicOrigin>/oidc`, endpoints live under `/oidc/*`.
  const jwksUrl = `${internalBase}${issuerPath}/jwks`;
  const introspectionUrl = `${internalBase}${issuerPath}/token/introspection`;
  const resource = stripSlash(cfg.resource);

  let cachedKeys = [];
  let lastJwksFetchAt = 0;
  let inflightJwks = null;

  async function fetchJwks(force = false) {
    const now = Date.now();
    if (!force && cachedKeys.length && now - lastJwksFetchAt < 10 * 60 * 1000) return cachedKeys;
    if (inflightJwks) return inflightJwks;
    inflightJwks = (async () => {
      try {
        const res = await fetchImpl(jwksUrl, {
          headers: { Accept: "application/json" },
          signal: timeoutSignal(10000),
        });
        if (!res.ok) throw new TokenVerifyError("jwks_unavailable", `JWKS fetch failed (HTTP ${res.status})`);
        const doc = await res.json();
        if (!Array.isArray(doc.keys)) throw new TokenVerifyError("jwks_unavailable", "JWKS missing keys array");
        cachedKeys = doc.keys;
        lastJwksFetchAt = Date.now();
        return cachedKeys;
      } catch (err) {
        if (err instanceof TokenVerifyError) throw err;
        throw new TokenVerifyError("jwks_unavailable", `JWKS fetch error: ${err.message}`);
      } finally {
        inflightJwks = null;
      }
    })();
    return inflightJwks;
  }

  async function findSigningKey(kid) {
    let keys = await fetchJwks(false);
    let key = kid ? keys.find((k) => k.kid === kid) : keys.length === 1 ? keys[0] : null;
    if (!key && kid && Date.now() - lastJwksFetchAt > 15000) {
      keys = await fetchJwks(true);
      key = keys.find((k) => k.kid === kid);
    }
    if (!key) throw new TokenVerifyError("unknown_kid", "No matching signing key in Logto JWKS");
    return key;
  }

  function validateJwtClaims(header, payload, nowSec) {
    if (header.typ && !["at+jwt", "application/at+jwt"].includes(String(header.typ).toLowerCase())) {
      throw new TokenVerifyError("invalid_token_type", "Expected typ=at+jwt");
    }
    if (String(payload.iss || "").replace(/\/+$/, "") !== issuer) {
      throw new TokenVerifyError("invalid_issuer", "Token issuer mismatch");
    }
    if (typeof payload.exp !== "number" || nowSec - CLOCK_TOLERANCE_SEC >= payload.exp) {
      throw new TokenVerifyError("token_expired", "Token is expired or missing exp");
    }
    if (typeof payload.nbf === "number" && nowSec + CLOCK_TOLERANCE_SEC < payload.nbf) {
      throw new TokenVerifyError("token_not_yet_valid", "Token is not yet valid");
    }
    const expectedAud = resource || clientId;
    const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    if (!aud.includes(expectedAud)) {
      throw new TokenVerifyError("invalid_audience", "Token audience mismatch");
    }
    const tokenClient = payload.client_id || payload.azp;
    if (tokenClient !== clientId) {
      throw new TokenVerifyError("invalid_client", "Token client_id/azp does not match this SPA client");
    }
    if (typeof payload.sub !== "string" || !payload.sub || payload.sub === clientId) {
      throw new TokenVerifyError("invalid_subject", "Token must represent an end user subject");
    }
    return payload;
  }

  async function verifyJwtAccessToken(token, nowSec) {
    const { header, payload, signature, signingInput } = splitJwt(token);
    if (!ALLOWED_ALGS.has(header.alg)) {
      throw new TokenVerifyError("unsupported_alg", `Unsupported JWT alg: ${header.alg}`);
    }
    const jwk = await findSigningKey(header.kid);
    if (header.alg === "ES384") {
      if (jwk.alg && jwk.alg !== "ES384") throw new TokenVerifyError("invalid_key", "JWK alg mismatch");
      decodeEs384(jwk, signingInput, signature);
    } else {
      verifyJwtSignature(jwk, header, signingInput, signature);
    }
    return validateJwtClaims(header, payload, nowSec);
  }

  async function verifyOpaqueAccessToken(token, nowSec) {
    let res;
    try {
      const body = new URLSearchParams({ token, client_id: clientId });
      res = await fetchImpl(introspectionUrl, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
        body: body.toString(),
        signal: timeoutSignal(10000),
      });
    } catch (err) {
      throw new TokenVerifyError("introspection_unavailable", `Introspection request failed: ${err.message}`);
    }
    if (!res.ok) {
      throw new TokenVerifyError("introspection_unavailable", `Introspection failed with HTTP ${res.status}`);
    }
    const data = await res.json().catch(() => null);
    if (!data || data.active !== true) {
      throw new TokenVerifyError("token_inactive", "Token is inactive or rejected by introspection");
    }
    const tokenClient = data.client_id || data.azp;
    if (tokenClient !== clientId) {
      throw new TokenVerifyError("invalid_client", "Introspected token belongs to another client");
    }
    if (data.iss && String(data.iss).replace(/\/+$/, "") !== issuer) {
      throw new TokenVerifyError("invalid_issuer", "Introspected token issuer mismatch");
    }
    if (typeof data.exp !== "number" || nowSec - CLOCK_TOLERANCE_SEC >= data.exp) {
      throw new TokenVerifyError("token_expired", "Introspected token is expired or missing exp");
    }
    if (typeof data.sub !== "string" || !data.sub) {
      throw new TokenVerifyError("invalid_subject", "Introspected token missing user subject");
    }
    const scopes = Array.isArray(data.scope) ? data.scope : String(data.scope || "").split(/\s+/).filter(Boolean);
    if (!scopes.includes("openid")) {
      throw new TokenVerifyError("insufficient_scope", "Opaque access token must include openid scope");
    }
    return data;
  }

  async function verifyAccessToken(token) {
    if (typeof token !== "string" || !token.trim()) {
      throw new TokenVerifyError("token_malformed", "Access token must be a non-empty string");
    }
    const nowSec = Math.floor(Date.now() / 1000);
    if (token.split(".").length === 3) return verifyJwtAccessToken(token, nowSec);
    return verifyOpaqueAccessToken(token, nowSec);
  }

  const accountPasskeyUrl = `${publicOrigin}/account/passkey/add`;

  return {
    name: "logto",
    label: "Logto",
    issuer,
    clientId,
    authorizationEndpoint: `${issuer}/auth`,
    tokenEndpoint: `${issuer}/token`,
    endSessionEndpoint: `${issuer}/session/end`,
    revocationEndpoint: `${issuer}/token/revocation`,
    scopes: cfg.scopes || "openid profile email offline_access",
    extraParams: resource ? { resource } : {},
    allowRegistration: true,
    registrationLabel: "自助注册 Logto 账号 / Passkey",
    registrationHint: "支持用户名密码自助注册，登录后可绑定 Passkey 免密登录",
    signupUrl: `${publicOrigin}/account`,
    description: "用户名密码自助注册并引导绑定 Passkey，也支持 Passkey 一键免密登录",
    verifyAccessToken,
    mintLocalRegisterUrl: async ({ fetchImpl: _fetchImpl = fetch } = {}) => accountPasskeyUrl,
  };
}
