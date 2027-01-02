#!/usr/bin/env python3
"""Offline checks for the standalone caddy/taskmaster.caddy file.

Verifies:
- Standalone site addresses never duplicate main Caddyfile's `eating-shits.dynv6.net`
  (which Caddy rejects with `ambiguous site definition`).
- `@pidLocalOnly` matcher covers every passkey-registration / management path and
  never matches any login / OIDC / JWKS path.
- `remote_ip` allowlist equals `/auth/admin` ranges verbatim, with `respond 404`.
- Main Caddyfile + one `import` line referencing taskmaster.caddy passes real `caddy adapt`
  (if caddy binary or CADDY_BIN env is available).
"""

from __future__ import annotations

import ipaddress
import json
import os
import re
import shutil
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
TASKMASTER_CADDY = ROOT / "caddy" / "taskmaster.caddy"

ADMIN_ALLOWED_RANGES = (
    "127.0.0.0/8 ::1 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 "
    "100.64.0.0/10 fe80::/10 fd7a:115c:a1e0::/48 2408:8248:602:de00::/64 2408:8248:607:9760::/64"
)

LOCAL_ONLY_URLS = [
    "/signup", "/signup/", "/signup/add-passkey", "/signup/setup", "/signup/welcome",
    "/st/abc123token", "/settings/account",
    "/settings/admin", "/settings/admin/users", "/settings/admin/application-configuration",
    "/api/signup", "/api/signup/setup",
    "/api/webauthn/register/start", "/api/webauthn/register/finish",
    "/api/webauthn/reauthenticate",
    "/api/webauthn/credentials", "/api/webauthn/credentials/cred-id-1",
    "/api/admin/users", "/api/admin/application-configuration", "/api/admin/signup-tokens",
]

PUBLIC_LOGIN_URLS = [
    "/", "/login", "/login/alternative", "/login/alternative/code", "/login/alternative/email",
    "/authorize", "/end-session", "/interaction", "/interaction/xyz",
    "/api/webauthn/login/start", "/api/webauthn/login/finish",
    "/api/oidc/token", "/api/oidc/revoke", "/api/oidc/userinfo", "/api/oidc/introspect",
    "/.well-known/openid-configuration", "/.well-known/jwks.json", "/.well-known/passkey-endpoints",
    "/api/application-configuration", "/api/application-assets/logo", "/api/application-assets/favicon",
    "/api/clients/some-client/logo", "/api/features", "/api/version/current",
    "/api/one-time-access-token", "/lc/one-time-code", "/logout",
]

MAIN_CADDY_SAMPLE = """eating-shits.dynv6.net {
  encode gzip

  @adminPath path /auth/admin /auth/admin/*
  handle @adminPath {
    @adminAllowed remote_ip 127.0.0.0/8 ::1
    handle @adminAllowed {
      reverse_proxy 127.0.0.1:5230
    }
    handle {
      respond 404
    }
  }

  handle {
    reverse_proxy 127.0.0.1:5230
  }
}
"""


def path_matches(pattern: str, path: str) -> bool:
    return path.startswith(pattern[:-1]) if pattern.endswith("*") else path == pattern


def main() -> None:
    text = TASKMASTER_CADDY.read_text(encoding="utf-8")

    # 1. Top-level site addresses must be distinct and must NOT redeclare main site host
    site_hosts = re.findall(r"^([A-Za-z0-9.-]+)\s*\{", text, re.MULTILINE)
    assert sorted(site_hosts) == ["pocketid.eating-shits.dynv6.net", "taskmaster.eating-shits.dynv6.net"], site_hosts
    assert "eating-shits.dynv6.net" not in site_hosts

    # 2. ACL matcher coverage
    m = re.search(r"^[ \t]*@pidLocalOnly path (.+)$", text, re.MULTILINE)
    assert m, "Missing @pidLocalOnly matcher"
    patterns = m.group(1).split()
    for u in LOCAL_ONLY_URLS:
        assert any(path_matches(p, u) for p in patterns), f"Registration path not local-only: {u}"
    for u in PUBLIC_LOGIN_URLS:
        assert not any(path_matches(p, u) for p in patterns), f"Login path must stay public: {u}"

    # 3. remote_ip ranges identical to /auth/admin + 404 fallback + proxy targets
    assert f"@pidLocalAllowed remote_ip {ADMIN_ALLOWED_RANGES}" in text
    assert "respond 404" in text
    assert "reverse_proxy http://127.0.0.1:18082" in text
    assert "reverse_proxy http://127.0.0.1:14111" in text
    assert "file_server" not in text

    # 3b. Gateway access-mode classification matcher uses the EXACT same CIDRs as registration ACL,
    # and sets/overrides X-Taskmaster-Access-Mode on both local and public reverse_proxy branches.
    ml = re.search(r"^[ \t]*@localClient remote_ip (.+)$", text, re.MULTILINE)
    ma = re.search(r"^[ \t]*@pidLocalAllowed remote_ip (.+)$", text, re.MULTILINE)
    assert ml and ma, "Missing @localClient or @pidLocalAllowed remote_ip matcher"
    assert ml.group(1).strip() == ma.group(1).strip() == ADMIN_ALLOWED_RANGES

    tm_block = text.split("pocketid.eating-shits.dynv6.net")[0]
    assert "handle @localClient" in tm_block
    assert "header_up X-Taskmaster-Access-Mode local" in tm_block
    assert "header_up X-Taskmaster-Access-Mode public" in tm_block
    assert tm_block.count("header_up X-Taskmaster-Access-Mode") == 2

    # CIDR math check: home IPv6 and LAN ranges included, arbitrary public IPv4/IPv6 excluded.
    networks = [ipaddress.ip_network(c) for c in ADMIN_ALLOWED_RANGES.split()]
    for ip in ("127.0.0.1", "192.168.1.50", "10.1.2.3", "100.64.1.1", "2408:8248:607:9760:abcd::5"):
        addr = ipaddress.ip_address(ip)
        assert any(addr in n for n in networks), f"Expected local IP missing from ACL: {ip}"
    for ip in ("8.8.8.8", "203.0.113.7", "2001:4860:4860::8888"):
        addr = ipaddress.ip_address(ip)
        assert not any(addr in n for n in networks), f"Public IP unexpectedly allowed: {ip}"

    # 4. Real `caddy adapt` on main Caddyfile + single import line (skip if caddy absent)
    caddy_bin = os.environ.get("CADDY_BIN") or shutil.which("caddy")
    if caddy_bin:
        tmp = ROOT / ".local" / "caddy-file-test"
        tmp.mkdir(parents=True, exist_ok=True)
        (tmp / "Caddyfile").write_text(f"{MAIN_CADDY_SAMPLE}\nimport {TASKMASTER_CADDY.as_posix()}\n", encoding="utf-8")
        proc = subprocess.run(
            [caddy_bin, "adapt", "--config", str(tmp / "Caddyfile"), "--adapter", "caddyfile"],
            capture_output=True, text=True,
        )
        assert proc.returncode == 0, f"caddy adapt failed: {proc.stderr}"
        adapted = json.loads(proc.stdout)
        assert adapted.get("apps", {}).get("http"), "adapted config missing http app"
        # Empty glob dir must also be valid
        (tmp / "empty" ).mkdir(exist_ok=True)
        (tmp / "Caddyfile").write_text(f"{MAIN_CADDY_SAMPLE}\nimport {(tmp / 'empty' / '*.caddy').as_posix()}\n", encoding="utf-8")
        proc2 = subprocess.run(
            [caddy_bin, "adapt", "--config", str(tmp / "Caddyfile"), "--adapter", "caddyfile"],
            capture_output=True, text=True,
        )
        assert proc2.returncode == 0, f"caddy adapt on empty glob failed: {proc2.stderr}"

    print("PASS: caddy/taskmaster.caddy hosts, ACL paths, remote_ip ranges, and import adaptation verified.")


if __name__ == "__main__":
    main()
