#!/usr/bin/env python3
"""Offline checks for root docker-compose.yml, Dockerfile, and .dockerignore (no Docker daemon needed).

Requires PyYAML (`python -c "import yaml"`).
"""

from pathlib import Path
import re
import sys

import yaml

ROOT = Path(__file__).resolve().parent.parent
SECRET_KEYS = {
    "ENCRYPTION_KEY",
    "STATIC_API_KEY",
    "POCKET_ID_API_KEY",
    "LMSTUDIO_API_KEY",
    "POCKET_ID_CLIENT_SECRET",
}


def norm_env(env):
    if isinstance(env, dict):
        return {str(k): str(v) for k, v in env.items()}
    out = {}
    for item in env or []:
        k, _, v = str(item).partition("=")
        out[k] = v
    return out


def mount_pairs(service):
    pairs = []
    for vol in service.get("volumes", []) or []:
        if isinstance(vol, str):
            parts = vol.split(":")
            pairs.append((parts[0], parts[1], parts[2] if len(parts) > 2 else ""))
        elif isinstance(vol, dict):
            pairs.append((vol.get("source", ""), vol.get("target", ""), vol.get("read_only", False) and "ro" or ""))
    return pairs


def main():
    failures = []

    def check(cond, msg):
        if not cond:
            failures.append(msg)

    compose_raw = (ROOT / "docker-compose.yml").read_text(encoding="utf-8")
    compose = yaml.safe_load(compose_raw)
    check(isinstance(compose, dict) and "services" in compose, "docker-compose.yml must define services")

    services = compose.get("services") or {}
    for name in ("pocket-id", "taskmaster-gateway"):
        check(name in services, f"missing service {name}")

    pid = services.get("pocket-id") or {}
    gw = services.get("taskmaster-gateway") or {}

    for name, svc in (("pocket-id", pid), ("taskmaster-gateway", gw)):
        check(svc.get("network_mode") == "host", f"{name}: network_mode must be host")
        check(svc.get("restart") == "unless-stopped", f"{name}: restart must be unless-stopped")
        check(str(svc.get("user")) == "1000:1000", f"{name}: user must be '1000:1000'")
        env = norm_env(svc.get("environment"))
        check(env.get("TZ") == "Asia/Shanghai", f"{name}: TZ must be Asia/Shanghai")
        overlap = SECRET_KEYS & set(env)
        check(not overlap, f"{name}: secret keys must not be set in container environment: {overlap}")

    # Pocket ID service
    check(pid.get("image") == "ghcr.io/pocket-id/pocket-id:v3", "pocket-id: image must be ghcr.io/pocket-id/pocket-id:v3")
    check(pid.get("container_name") == "pocket-id", "pocket-id: container_name mismatch")
    check("./pocket-id/pocket-id.env" in (pid.get("env_file") or []), "pocket-id: env_file must include ./pocket-id/pocket-id.env")
    check(("./pocket-id", "/pocket-id-data") in [(s, t) for s, t, _ in mount_pairs(pid)], "pocket-id: ./pocket-id must mount at /pocket-id-data")
    pid_env = norm_env(pid.get("environment"))
    check(pid_env.get("DB_CONNECTION_STRING") == "/pocket-id-data/db", "pocket-id: DB_CONNECTION_STRING must be container path")
    check(pid_env.get("CACHE_PATH") == "/pocket-id-data/cache", "pocket-id: CACHE_PATH must be container path")
    check(pid_env.get("UPLOAD_PATH") == "/pocket-id-data/uploads", "pocket-id: UPLOAD_PATH must be container path")
    check(pid_env.get("PORT") == "14111", "pocket-id: PORT must override to 14111")
    check(pid_env.get("HOST") == "127.0.0.1", "pocket-id: HOST must override to 127.0.0.1")
    for key in ("DB_CONNECTION_STRING", "CACHE_PATH", "UPLOAD_PATH"):
        check("/home/" not in pid_env.get(key, "") and "/pocket-id-data" in pid_env.get(key, ""), f"pocket-id: {key} leaks host path")
    check("healthcheck" not in pid, "pocket-id: healthcheck should be omitted (CLI healthcheck defaults to port 1411)")

    # Gateway service
    check(bool(gw.get("build")), "gateway: build must be set")
    check(gw.get("container_name") == "taskmaster-gateway", "gateway: container_name mismatch")
    depends = gw.get("depends_on") or []
    if isinstance(depends, dict):
        depends = list(depends)
    check("pocket-id" in depends, "gateway: depends_on must include pocket-id")
    mounts = mount_pairs(gw)
    check(any(s == "./.env" and t == "/app/.env" and m == "ro" for s, t, m in mounts), "gateway: ./.env must mount read-only at /app/.env")
    check(
        any(s == "./pocket-id/pocket-id.env" and t == "/run/pocket-id.env" and m == "ro" for s, t, m in mounts),
        "gateway: pocket-id.env must mount read-only at /run/pocket-id.env",
    )
    gw_env = norm_env(gw.get("environment"))
    check(gw_env.get("POCKET_ID_ENV_FILE") == "/run/pocket-id.env", "gateway: POCKET_ID_ENV_FILE must be /run/pocket-id.env")
    check(gw_env.get("POCKET_ID_INTERNAL_URL") == "http://127.0.0.1:14111", "gateway: POCKET_ID_INTERNAL_URL mismatch")
    check(gw_env.get("HOST") == "127.0.0.1" and gw_env.get("PORT") == "18081", "gateway: HOST/PORT must be 127.0.0.1/18081")
    check(gw_env.get("POCKET_ID_ISSUER") is None, "gateway: POCKET_ID_ISSUER should come from .env (not hardcoded)")
    hc = gw.get("healthcheck") or {}
    hc_test = hc.get("test") or []
    check(isinstance(hc_test, list) and "node" in hc_test and any("18081/healthz" in str(x) for x in hc_test), "gateway: healthcheck must probe node fetch on 127.0.0.1:18081/healthz")

    # Dockerfile
    dockerfile = (ROOT / "Dockerfile").read_text(encoding="utf-8")
    check(re.search(r"(?m)^FROM (?:public\.ecr\.aws/docker/library/)?node:(22|24)-slim\b", dockerfile) is not None, "Dockerfile: base image must be maintained Node LTS slim (22 or 24)")
    check(re.search(r"(?m)^COPY\s+server/\s+\./server/", dockerfile) is not None, "Dockerfile: must COPY server/ explicitly")
    check(re.search(r"(?m)^COPY\s+web/\s+\./web/", dockerfile) is not None, "Dockerfile: must COPY web/ explicitly")
    check(not re.search(r"(?m)^\s*(COPY|ADD)\s+\.\s", dockerfile), "Dockerfile: must never `COPY . .`")
    check('CMD ["node", "server/index.js"]' in dockerfile, "Dockerfile: CMD must run node server/index.js")
    check(re.search(r"(?m)^USER\s+1000:1000\b", dockerfile) is not None, "Dockerfile: USER must be 1000:1000")
    check("libnss-mdns" in dockerfile, "Dockerfile: libnss-mdns needed for 8G.local mDNS resolution")
    for needle in ("sk-lm-", "ENCRYPTION_KEY=", "STATIC_API_KEY="):
        check(needle not in dockerfile and needle not in compose_raw, f"hardcoded secret-like value found: {needle}")

    # .dockerignore
    ignore_lines = [
        line.strip()
        for line in (ROOT / ".dockerignore").read_text(encoding="utf-8").splitlines()
        if line.strip() and not line.strip().startswith("#")
    ]
    ignore_set = {line.rstrip("/") for line in ignore_lines}
    for required in (".env", ".env.*", "pocket-id", "logs", "run", "backups", ".git", ".local", ".codebuddy", "node_modules"):
        check(required in ignore_set, f".dockerignore missing exclusion: {required}")

    # Shell scripts must use LF and contain no CR characters
    for rel in ("scripts/deploy-compose.sh", "scripts/rollback-docker.sh", "scripts/deploy-cuteboi.sh", "scripts/rollback-caddy-pocketid.sh", "scripts/pocketid-user-service.sh"):
        raw = (ROOT / rel).read_bytes()
        check(b"\r" not in raw, f"{rel} must use LF line endings")

    if failures:
        for f in failures:
            print(f"FAIL: {f}", file=sys.stderr)
        sys.exit(1)
    print(f"PASS: compose config, Dockerfile, .dockerignore and LF checks ({len(ignore_lines)} dockerignore entries)")


if __name__ == "__main__":
    main()
