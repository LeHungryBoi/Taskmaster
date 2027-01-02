// HTTP server wiring: auth config, token-verified LM Studio proxy, static web client.

import http from "node:http";
import { publicAuthConfig } from "./config.js";
import { classifyAccessMode } from "./access.js";
import { mintLocalRegisterUrl } from "./local-register.js";
import { createTokenVerifier, TokenVerifyError } from "./jwt-verifier.js";
import { createMultiTokenVerifier } from "./providers.js";
import { forwardToLmStudio } from "./upstream.js";
import { serveStaticFile } from "./static-files.js";

async function readJsonBody(req, limitBytes = 16384) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limitBytes) return {};
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { return {}; }
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
    "Vary": "X-Taskmaster-Access-Mode",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(body);
}

// Accepts both basePath-prefixed URLs (behind Caddy) and unprefixed URLs (direct loopback access).
function normalizeRequestPath(pathname, basePath) {
  if (basePath && (pathname === basePath || pathname.startsWith(basePath + "/"))) {
    return pathname.slice(basePath.length) || "/";
  }
  return pathname;
}

function extractBearer(req) {
  const header = String(req.headers.authorization || "");
  if (!header.startsWith("Bearer ")) return "";
  return header.slice("Bearer ".length).trim();
}

export function createGatewayServer({ config, verifier, fetchImpl = fetch }) {
  const pocketIdVerifier = createTokenVerifier({
    issuer: config.issuer,
    clientId: config.clientId,
    jwksUrl: config.jwksUrl,
    fetchImpl,
  });
  const tokenVerifier =
    verifier ||
    createMultiTokenVerifier({
      pocketIdVerifier,
      providers: config.authProviders || {},
      pocketIssuer: config.issuer,
    });

  return http.createServer(async (req, res) => {
    let url;
    try {
      url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
    } catch {
      sendJson(res, 400, { error: "bad_request" });
      return;
    }

    const { pathname, search } = url;
    const basePath = config.basePath || "";

    if (basePath && pathname === basePath) {
      res.writeHead(308, { Location: `${basePath}/${search}` });
      res.end();
      return;
    }

    const relPath = normalizeRequestPath(pathname, basePath);

    try {
      if (relPath === "/healthz" && req.method === "GET") {
        sendJson(res, 200, { ok: true });
        return;
      }
      if (relPath === "/api/auth-config" && req.method === "GET") {
        sendJson(res, 200, publicAuthConfig(config, classifyAccessMode(req)));
        return;
      }
      if (relPath === "/api/register-local" && req.method === "POST") {
        if (classifyAccessMode(req) !== "local") {
          sendJson(res, 404, { error: "not_found" });
          return;
        }
        const bodyProvider = String(req.headers["content-type"] || "").includes("application/json")
          ? (await readJsonBody(req)).provider
          : undefined;
        const providerName = String(url.searchParams.get("provider") || bodyProvider || "pocketid").trim();
        if (providerName === "pocketid") {
          if (!config.pocketIdApiKey) {
            sendJson(res, 503, { error: "registration_unavailable" });
            return;
          }
          try {
            const registerUrl = await mintLocalRegisterUrl({ config, fetchImpl });
            sendJson(res, 200, { registerUrl });
          } catch {
            sendJson(res, 502, { error: "registration_failed" });
          }
          return;
        }
        const provider = (config.authProviders || {})[providerName];
        if (!provider || typeof provider.mintLocalRegisterUrl !== "function") {
          sendJson(res, 404, { error: "provider_not_found" });
          return;
        }
        if (provider.allowRegistration === false) {
          sendJson(res, 503, { error: "registration_unavailable" });
          return;
        }
        try {
          const registerUrl = await provider.mintLocalRegisterUrl({ fetchImpl });
          if (new URL(registerUrl).origin !== new URL(provider.issuer).origin) {
            sendJson(res, 502, { error: "registration_origin_mismatch" });
            return;
          }
          sendJson(res, 200, { registerUrl });
        } catch {
          sendJson(res, 502, { error: "registration_failed" });
        }
        return;
      }
      if (relPath === "/v1" || relPath.startsWith("/v1/")) {
        const token = extractBearer(req);
        if (!token) {
          sendJson(res, 401, { error: "unauthorized", code: "missing_token" });
          return;
        }
        let claims;
        try {
          claims = await tokenVerifier.verifyAccessToken(token);
        } catch (err) {
          const code = err instanceof TokenVerifyError ? err.code : "invalid_token";
          sendJson(res, 401, { error: "unauthorized", code });
          return;
        }
        req.authUser = claims.sub;
        const restPath = relPath.slice("/v1/".length);
        await forwardToLmStudio({
          req,
          res,
          restPath,
          search,
          lmStudioBaseUrl: config.lmStudioBaseUrl,
          apiKey: config.lmStudioApiKey,
          fetchImpl,
        });
        return;
      }

      if (req.method === "GET" || req.method === "HEAD") {
        serveStaticFile({ req, res, webDir: config.webDir, relPath });
        return;
      }
      sendJson(res, 405, { error: "method_not_allowed" });
    } catch (err) {
      if (!res.writableEnded) {
        sendJson(res, 500, { error: "internal_error", message: "Gateway request failed" });
      }
    }
  });
}
