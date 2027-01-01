// Pocket ID access token verification (RFC 9068 JWT via Pocket ID JWKS).
// Pure verification logic separated from JWKS HTTP fetching so unit tests can run offline.

import crypto from "node:crypto";

export class TokenVerifyError extends Error {
  constructor(code, message) {
    super(message || code);
    this.name = "TokenVerifyError";
    this.code = code;
  }
}

const SUPPORTED_ALGS = new Set(["RS256", "PS256", "ES256", "EdDSA"]);
const ALLOWED_KEY_TYPES = new Set(["RSA", "EC", "OKP"]);

function decodeBase64UrlJson(part) {
  let buf;
  try {
    const normalized = part.replace(/-/g, "+").replace(/_/g, "/");
    buf = Buffer.from(normalized, "base64");
  } catch {
    throw new TokenVerifyError("token_malformed", "Invalid base64url segment");
  }
  try {
    return JSON.parse(buf.toString("utf8"));
  } catch {
    throw new TokenVerifyError("token_malformed", "Invalid JSON segment");
  }
}

export function splitJwt(token) {
  if (typeof token !== "string" || token.split(".").length !== 3) {
    throw new TokenVerifyError("token_malformed", "Token must have three segments");
  }
  const [headerPart, payloadPart, signaturePart] = token.split(".");
  const header = decodeBase64UrlJson(headerPart);
  const payload = decodeBase64UrlJson(payloadPart);
  const signature = Buffer.from(signaturePart.replace(/-/g, "+").replace(/_/g, "/"), "base64");
  return { header, payload, signature, signingInput: Buffer.from(`${headerPart}.${payloadPart}`, "utf8") };
}

export function verifyJwtSignature(jwk, header, signingInput, signature) {
  const alg = header.alg;
  if (!SUPPORTED_ALGS.has(alg)) throw new TokenVerifyError("unsupported_alg", `Unsupported alg: ${alg}`);
  if (!jwk || !ALLOWED_KEY_TYPES.has(jwk.kty)) {
    throw new TokenVerifyError("invalid_key", "JWKS key has unsupported type");
  }
  let key;
  try {
    key = crypto.createPublicKey({ key: jwk, format: "jwk" });
  } catch {
    throw new TokenVerifyError("invalid_key", "Cannot construct public key from JWK");
  }

  const data = Buffer.isBuffer(signingInput) ? signingInput : Buffer.from(signingInput);
  let ok = false;
  if (alg === "RS256") {
    ok = crypto.verify("sha256", data, key, signature);
  } else if (alg === "PS256") {
    ok = crypto.verify(
      "sha256",
      data,
      { key, padding: crypto.constants.RSA_PKCS1_PSS_PADDING, saltLength: crypto.constants.RSA_PSS_SALTLEN_DIGEST },
      signature
    );
  } else if (alg === "ES256") {
    ok = crypto.verify("sha256", data, { key, dsaEncoding: "ieee-p1363" }, signature);
  } else if (alg === "EdDSA") {
    ok = crypto.verify(null, data, key, signature);
  }
  if (!ok) throw new TokenVerifyError("invalid_signature", "Token signature verification failed");
  return true;
}

export function validateAccessTokenClaims(
  header,
  payload,
  { issuer, clientId, clockToleranceSec = 60, nowSec = Math.floor(Date.now() / 1000) }
) {
  if (header.typ && !["at+jwt", "application/at+jwt"].includes(String(header.typ).toLowerCase())) {
    throw new TokenVerifyError("invalid_token_type", "Expected typ=at+jwt");
  }
  const normIss = (s) => String(s || "").replace(/\/+$/, "");
  if (normIss(payload.iss) !== normIss(issuer)) {
    throw new TokenVerifyError("invalid_issuer", "Token issuer mismatch");
  }
  if (typeof payload.exp !== "number" || nowSec - clockToleranceSec >= payload.exp) {
    throw new TokenVerifyError("token_expired", "Token is expired or missing exp");
  }
  if (typeof payload.nbf === "number" && nowSec + clockToleranceSec < payload.nbf) {
    throw new TokenVerifyError("token_not_yet_valid", "Token is not yet valid");
  }
  const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (!aud.includes(clientId)) {
    throw new TokenVerifyError("invalid_audience", "Token audience does not include this client");
  }
  if (payload.client_id !== clientId) {
    throw new TokenVerifyError("invalid_client", "Token client_id does not match this client");
  }
  if (typeof payload.sub !== "string" || !payload.sub || payload.sub.startsWith("client-")) {
    throw new TokenVerifyError("invalid_subject", "Token must represent a user, not a client-credentials token");
  }
  const scopes = Array.isArray(payload.scp)
    ? payload.scp
    : String(payload.scope || "").split(/\s+/).filter(Boolean);
  if (!scopes.includes("openid")) {
    throw new TokenVerifyError("insufficient_scope", "Token must include the openid scope");
  }
  return payload;
}

export function createTokenVerifier({
  issuer,
  clientId,
  jwksUrl,
  fetchImpl = fetch,
  clockToleranceSec = 60,
  cacheTtlMs = 10 * 60 * 1000,
  kidRefetchCooldownMs = 15000,
}) {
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
          signal: AbortSignal.timeout(10000),
          headers: { Accept: "application/json" },
        });
        if (!res.ok) throw new TokenVerifyError("jwks_unavailable", `JWKS fetch failed with HTTP ${res.status}`);
        const doc = await res.json();
        if (!Array.isArray(doc.keys)) throw new TokenVerifyError("jwks_unavailable", "JWKS response has no keys array");
        cachedKeys = doc.keys;
        lastFetchAt = Date.now();
        return cachedKeys;
      } catch (err) {
        if (err instanceof TokenVerifyError) throw err;
        throw new TokenVerifyError("jwks_unavailable", `JWKS fetch error: ${err.message}`);
      } finally {
        inflight = null;
      }
    })();
    return inflight;
  }

  async function findSigningKey(kid) {
    let keys = await fetchJwks(false);
    let key = kid ? keys.find((k) => k.kid === kid) : keys.length === 1 ? keys[0] : null;
    // Refetch on unknown kid (key rotation), throttled by kidRefetchCooldownMs.
    if (!key && kid && Date.now() - lastFetchAt > kidRefetchCooldownMs) {
      keys = await fetchJwks(true);
      key = keys.find((k) => k.kid === kid);
    }
    if (!key) throw new TokenVerifyError("unknown_kid", "No matching signing key in JWKS");
    return key;
  }

  async function verifyAccessToken(token, { nowSec } = {}) {
    const parsed = splitJwt(token);
    if (!SUPPORTED_ALGS.has(parsed.header.alg)) {
      throw new TokenVerifyError("unsupported_alg", "Algorithm not allowed");
    }
    const jwk = await findSigningKey(parsed.header.kid);
    verifyJwtSignature(jwk, parsed.header, parsed.signingInput, parsed.signature);
    return validateAccessTokenClaims(parsed.header, parsed.payload, {
      issuer,
      clientId,
      clockToleranceSec,
      nowSec,
    });
  }

  return { verifyAccessToken, fetchJwks };
}
