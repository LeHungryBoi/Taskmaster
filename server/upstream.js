// Proxy authenticated requests to LM Studio, injecting LMSTUDIO_API_KEY server-side only.

import { Readable } from "node:stream";

const MAX_BODY_BYTES = 16 * 1024 * 1024;

function isAllowedUpstreamCall(method, subPath) {
  if (subPath === "models" || subPath.startsWith("models/")) return method === "GET" || method === "HEAD";
  if (["chat/completions", "completions", "embeddings"].includes(subPath)) return method === "POST";
  return false;
}

function readRequestBody(req, limitBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > limitBytes) {
        reject(Object.assign(new Error("Request body too large"), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

export function resolveUpstreamUrl(lmStudioBaseUrl, restPath, search = "") {
  const subPath = String(restPath || "").replace(/^\/+/, "");
  return { subPath, url: `${lmStudioBaseUrl}/${subPath}${search || ""}` };
}

export async function forwardToLmStudio({ req, res, restPath, search = "", lmStudioBaseUrl, apiKey, fetchImpl = fetch }) {
  const { subPath, url } = resolveUpstreamUrl(lmStudioBaseUrl, restPath, search);
  if (!isAllowedUpstreamCall(req.method, subPath)) {
    res.writeHead(404, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    res.end(JSON.stringify({ error: "not_found", message: "This endpoint is not exposed by the Taskmaster gateway." }));
    return;
  }

  let body;
  if (req.method !== "GET" && req.method !== "HEAD") {
    try {
      body = await readRequestBody(req);
    } catch (err) {
      const status = err.statusCode || 400;
      if (!res.writableEnded) {
        res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "bad_request", message: err.message }));
      }
      return;
    }
  }

  const abortController = new AbortController();
  const timeout = setTimeout(() => abortController.abort(), 180000);
  req.on("close", () => {
    if (!res.writableEnded) abortController.abort();
  });

  try {
    const upstream = await fetchImpl(url, {
      method: req.method,
      headers: {
        "Content-Type": req.headers["content-type"] || "application/json",
        Accept: req.headers.accept || "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: body && body.length ? body : undefined,
      signal: abortController.signal,
    });
    clearTimeout(timeout);

    const headers = {
      "Content-Type": upstream.headers.get("content-type") || "application/json",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    };
    res.writeHead(upstream.status, headers);
    if (!upstream.body || req.method === "HEAD") {
      res.end();
      return;
    }
    Readable.fromWeb(upstream.body).pipe(res);
  } catch (err) {
    clearTimeout(timeout);
    if (res.writableEnded) return;
    const isTimeout = err.name === "AbortError" || err.name === "TimeoutError";
    res.writeHead(isTimeout ? 504 : 502, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    res.end(JSON.stringify({ error: isTimeout ? "upstream_timeout" : "upstream_error", message: "LM Studio backend unreachable" }));
  }
}
