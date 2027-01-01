#!/usr/bin/env python3
"""Local test server mirroring the production Caddy routing for Taskmaster web.

- Serves ./web at http://127.0.0.1:18081/taskmaster/
- Proxies /taskmaster/v1/* -> LM Studio http://127.0.0.1:1234/v1/* (strips only /taskmaster)
- Enforces Bearer auth on /taskmaster/v1/* just like Caddy does in production.

Usage:
    TASKMASTER_DEV_TOKEN=test-token python3 scripts/dev_web_server.py
"""

import http.server
import os
import socketserver
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent / "web"
UPSTREAM = os.environ.get("TASKMASTER_UPSTREAM", "http://127.0.0.1:1234").rstrip("/")
TOKEN = os.environ.get("TASKMASTER_DEV_TOKEN", "test-token")
PORT = int(os.environ.get("TASKMASTER_DEV_PORT", "18081"))

MIME = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml",
}


class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        pass

    def _send(self, code, body=b"", content_type="application/json"):
        self.send_response(code)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        self.route()

    def do_POST(self):
        self.route()

    def route(self):
        path = self.path.split("?", 1)[0]
        if path == "/taskmaster":
            self.send_response(302)
            self.send_header("Location", "/taskmaster/")
            self.end_headers()
            return

        if path.startswith("/taskmaster/v1/"):
            if self.headers.get("Authorization") != f"Bearer {TOKEN}":
                self._send(401, b'{"error":"unauthorized"}')
                return
            upstream_url = UPSTREAM + path[len("/taskmaster"):]
            length = int(self.headers.get("Content-Length", "0"))
            data = self.rfile.read(length) if length else None
            headers = {"Content-Type": "application/json"}
            if self.headers.get("Authorization"):
                headers["Authorization"] = self.headers["Authorization"]
            req = urllib.request.Request(upstream_url, data=data, headers=headers, method=self.command)
            try:
                with urllib.request.urlopen(req, timeout=300) as resp:
                    body = resp.read()
                    self._send(resp.status, body, resp.headers.get("Content-Type", "application/json"))
            except urllib.error.HTTPError as e:
                self._send(e.code, e.read())
            except Exception as e:
                self._send(502, str(e).encode())
            return

        if path.startswith("/taskmaster/"):
            rel = path[len("/taskmaster/"):] or "index.html"
            target = (ROOT / rel).resolve()
            if not str(target).startswith(str(ROOT.resolve())) or not target.is_file():
                self._send(404, b"not found", "text/plain; charset=utf-8")
                return
            self._send(200, target.read_bytes(), MIME.get(target.suffix, "application/octet-stream"))
            return

        self._send(404, b"not found", "text/plain; charset=utf-8")


if __name__ == "__main__":
    socketserver.ThreadingTCPServer.allow_reuse_address = True
    with socketserver.ThreadingTCPServer(("127.0.0.1", PORT), Handler) as httpd:
        print(f"Dev server at http://127.0.0.1:{PORT}/taskmaster/ (token={TOKEN})")
        httpd.serve_forever()
