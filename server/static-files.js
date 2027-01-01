// Safe static file serving from the public web/ directory only.

import fs from "node:fs";
import path from "node:path";

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".ico": "image/x-icon",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};

const SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "same-origin",
  "Cache-Control": "no-cache",
};

export function resolveStaticFile(webDir, rawRelPath) {
  let rel;
  try {
    rel = decodeURIComponent(rawRelPath || "/");
  } catch {
    return null;
  }
  if (rel.includes("\0") || rel.includes("\\")) return null;
  const segments = rel.split("/").filter(Boolean);
  if (segments.some((s) => s.startsWith(".") || s === "..")) return null;

  const base = path.resolve(webDir);
  const candidate = path.resolve(base, ...segments);
  if (candidate !== base && !candidate.startsWith(base + path.sep)) return null;

  if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
    const indexFile = path.join(candidate, "index.html");
    return fs.existsSync(indexFile) ? indexFile : null;
  }
  if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;

  const last = segments[segments.length - 1] || "";
  const looksLikePage = !path.extname(last);
  if (looksLikePage) {
    const fallback = path.join(base, "index.html");
    return fs.existsSync(fallback) ? fallback : null;
  }
  return null;
}

export function serveStaticFile({ req, res, webDir, relPath }) {
  const file = resolveStaticFile(webDir, relPath);
  if (!file) {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8", ...SECURITY_HEADERS });
    res.end("Not found");
    return;
  }
  const ext = path.extname(file).toLowerCase();
  const type = MIME_TYPES[ext] || "application/octet-stream";
  const body = fs.readFileSync(file);
  res.writeHead(200, { "Content-Type": type, "Content-Length": body.length, ...SECURITY_HEADERS });
  if (req.method === "HEAD") res.end();
  else res.end(body);
}
