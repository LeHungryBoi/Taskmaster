// Multi-provider OIDC registry: Pocket ID (legacy default) + ZITADEL + Logto.
// Routes incoming access tokens to the verifier of the matching `iss` ONLY to select
// the key set; each provider then performs full signature + claim verification.

import { createTokenVerifier, splitJwt, TokenVerifyError } from "./jwt-verifier.js";

function normIssuer(url) {
  return String(url || "").trim().replace(/\/+$/, "");
}

// Whitelist of non-secret fields safe to send to browser JavaScript.
const PUBLIC_PROVIDER_FIELDS = [
  "name",
  "label",
  "issuer",
  "clientId",
  "authorizationEndpoint",
  "tokenEndpoint",
  "endSessionEndpoint",
  "revocationEndpoint",
  "scopes",
  "extraParams",
  "allowRegistration",
  "registrationLabel",
  "registrationHint",
  "signupUrl",
  "description",
];

export function createMultiTokenVerifier({ pocketIdVerifier, providers = {}, pocketIssuer = "" }) {
  const issuers = new Map();
  const pidIss = normIssuer(pocketIssuer || providers.pocketid?.issuer);
  if (pidIss && pocketIdVerifier) issuers.set(pidIss, pocketIdVerifier);
  for (const [name, p] of Object.entries(providers)) {
    if (name !== "pocketid" && p && p.issuer && typeof p.verifyAccessToken === "function") {
      issuers.set(normIssuer(p.issuer), p);
    }
  }

  async function verifyAccessToken(token) {
    let payload;
    try {
      payload = splitJwt(token).payload;
    } catch {
      throw new TokenVerifyError("token_malformed", "Token could not be parsed");
    }
    const verifier = issuers.get(normIssuer(payload.iss));
    if (!verifier) {
      throw new TokenVerifyError("invalid_issuer", "Token issuer is not an enabled authentication provider");
    }
    return verifier.verifyAccessToken(token);
  }

  return { verifyAccessToken };
}
