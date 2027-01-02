// Offline unit tests for Pocket ID access token verification (RS256, ES256, PS256, claims, key rotation).

import crypto from "node:crypto";
import assert from "node:assert/strict";
import { createTokenVerifier, TokenVerifyError } from "../server/jwt-verifier.js";

const ISSUER = "https://id.example.com";
const CLIENT_ID = "taskmaster-public-client";

function b64u(buf) {
  return Buffer.from(buf).toString("base64url");
}

function makeKeypair(kind = "rsa") {
  if (kind === "ec") return crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  return crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
}

function signToken({ privateKey, kid, alg = "RS256", payload, typ = "at+jwt" }) {
  const header = b64u(JSON.stringify({ alg, kid, typ }));
  const body = b64u(JSON.stringify(payload));
  const input = Buffer.from(`${header}.${body}`);
  let sig;
  if (alg === "RS256") sig = crypto.sign("sha256", input, privateKey);
  else if (alg === "PS256") {
    sig = crypto.sign("sha256", input, { key: privateKey, padding: crypto.constants.RSA_PKCS1_PSS_PADDING, saltLength: crypto.constants.RSA_PSS_SALTLEN_DIGEST });
  } else if (alg === "ES256") sig = crypto.sign("sha256", input, { key: privateKey, dsaEncoding: "ieee-p1363" });
  else throw new Error("unsupported test alg " + alg);
  return `${header}.${body}.${b64u(sig)}`;
}

function baseClaims(overrides = {}) {
  const now = Math.floor(Date.now() / 1000);
  return {
    iss: ISSUER,
    aud: [CLIENT_ID, ISSUER],
    client_id: CLIENT_ID,
    sub: "user-123",
    iat: now,
    exp: now + 3600,
    scope: "openid profile",
    scp: ["openid", "profile"],
    ...overrides,
  };
}

async function expectCode(promise, code) {
  await assert.rejects(promise, (err) => {
    assert.ok(err instanceof TokenVerifyError, `Expected TokenVerifyError, got ${err}`);
    assert.equal(err.code, code, `Expected code ${code}, got ${err.code}: ${err.message}`);
    return true;
  });
}

async function main() {
  for (const [kind, alg] of [["rsa", "RS256"], ["rsa", "PS256"], ["ec", "ES256"]]) {
    const { publicKey, privateKey } = makeKeypair(kind);
    const jwk = { ...publicKey.export({ format: "jwk" }), kid: "key-1", alg, use: "sig" };
    let fetches = 0;
    let currentKeys = [jwk];
    const fetchImpl = async (url) => {
      fetches++;
      assert.equal(url, `${ISSUER}/.well-known/jwks.json`);
      return { ok: true, status: 200, json: async () => ({ keys: currentKeys }) };
    };
    const verifier = createTokenVerifier({
      issuer: ISSUER, clientId: CLIENT_ID, jwksUrl: `${ISSUER}/.well-known/jwks.json`,
      fetchImpl, kidRefetchCooldownMs: 0,
    });

    const good = signToken({ privateKey, kid: "key-1", alg, payload: baseClaims() });
    const claims = await verifier.verifyAccessToken(good);
    assert.equal(claims.sub, "user-123");
    await verifier.verifyAccessToken(good);
    assert.equal(fetches, 1, "JWKS should be cached for repeated tokens");

    await expectCode(verifier.verifyAccessToken(signToken({ privateKey, kid: "key-1", alg, payload: baseClaims({ iss: "https://evil.example.com" }) })), "invalid_issuer");
    await expectCode(verifier.verifyAccessToken(signToken({ privateKey, kid: "key-1", alg, payload: baseClaims({ aud: ["other-client"] }) })), "invalid_audience");
    await expectCode(verifier.verifyAccessToken(signToken({ privateKey, kid: "key-1", alg, payload: baseClaims({ client_id: "other-client" }) })), "invalid_client");
    await expectCode(verifier.verifyAccessToken(signToken({ privateKey, kid: "key-1", alg, payload: baseClaims({ exp: Math.floor(Date.now() / 1000) - 3600 }) })), "token_expired");
    await expectCode(verifier.verifyAccessToken(signToken({ privateKey, kid: "key-1", alg, payload: baseClaims({ sub: "client-" + CLIENT_ID }) })), "invalid_subject");
    await expectCode(verifier.verifyAccessToken(signToken({ privateKey, kid: "key-1", alg, payload: baseClaims({ scope: "profile", scp: ["profile"] }) })), "insufficient_scope");

    const parts = good.split(".");
    const tamperedPayload = b64u(JSON.stringify(baseClaims({ sub: "attacker" })));
    await expectCode(verifier.verifyAccessToken(`${parts[0]}.${tamperedPayload}.${parts[2]}`), "invalid_signature");

    const noneTok = `${b64u(JSON.stringify({ alg: "none", typ: "at+jwt" }))}.${b64u(JSON.stringify(baseClaims()))}.`;
    await expectCode(verifier.verifyAccessToken(noneTok), "unsupported_alg");

    // Key rotation: unknown kid triggers JWKS refetch and verifies with new key
    const { publicKey: pub2, privateKey: priv2 } = makeKeypair(kind);
    currentKeys = [{ ...pub2.export({ format: "jwk" }), kid: "key-2", alg, use: "sig" }];
    const rotated = await verifier.verifyAccessToken(signToken({ privateKey: priv2, kid: "key-2", alg, payload: baseClaims() }));
    assert.equal(rotated.sub, "user-123");
    assert.ok(fetches >= 2, "Unknown kid should trigger a JWKS refetch");

    console.log(`PASS ${alg} signature, claim checks, tamper/alg:none rejection, JWKS cache & rotation`);
  }
  console.log("ALL jwt-verifier unit tests passed.");
}

main().catch((err) => { console.error(err); process.exit(1); });
