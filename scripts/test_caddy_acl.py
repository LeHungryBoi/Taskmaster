#!/usr/bin/env python3
"""Offline tests for Pocket ID local-only registration ACL and Caddyfile merge.

Usage: python3 scripts/test_caddy_acl.py   (or python on Windows with Git Bash bash available)
"""

from __future__ import annotations

import os
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))

import importlib.util  # noqa: E402

spec = importlib.util.spec_from_file_location("update_caddyfile", ROOT / "scripts" / "update-caddyfile.py")
mod = importlib.util.module_from_spec(spec)
assert spec.loader is not None
spec.loader.exec_module(mod)

BASH = "bash"

SAMPLE_CADDYFILE = """eating-shits.dynv6.net {
  encode gzip

  # /api, /auth/admin: loopback / LAN / Tailscale only; everything else gets 404.
  @adminPath path /auth/admin /auth/admin/*

  handle @adminPath {
    @adminAllowed remote_ip 127.0.0.0/8 ::1 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 100.64.0.0/10 fe80::/10 fd7a:115c:a1e0::/48 2408:8248:602:de00::/64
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

  header {
    X-Frame-Options "SAMEORIGIN"
  }
}
"""

ADMIN_ALLOWED_RANGES = "127.0.0.0/8 ::1 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 100.64.0.0/10 fe80::/10 fd7a:115c:a1e0::/48 2408:8248:602:de00::/64"

REQUIRED_LOCAL_ONLY = [
    "/signup",
    "/signup/*",
    "/st",
    "/st/*",
    "/settings/account",
    "/settings/admin",
    "/settings/admin/*",
    "/api/signup",
    "/api/signup/*",
    "/api/webauthn/register",
    "/api/webauthn/register/*",
    "/api/webauthn/reauthenticate",
    "/api/webauthn/credentials",
    "/api/webauthn/credentials/*",
    "/api/admin",
    "/api/admin/*",
]


def run_script(*args: str, env: dict[str, str] | None = None) -> str:
    proc = subprocess.run(
        [BASH, "scripts/deploy-cuteboi.sh", *args],
        cwd=ROOT,
        capture_output=True,
        text=True,
        env={**os.environ, **(env or {})},
        check=True,
    )
    return proc.stdout.replace("\r\n", "\n")


def path_matches(pattern: str, path: str) -> bool:
    # Caddy `path` matcher: exact match unless wildcard `*` at end of segment.
    if pattern.endswith("*"):
        return path.startswith(pattern[:-1])
    return path == pattern


def check_matcher_covers(pid_block: str) -> None:
    lines = [ln.strip() for ln in pid_block.splitlines()]
    matcher_line = next((ln for ln in lines if ln.startswith("@pidLocalOnly path ")), None)
    assert matcher_line, f"Missing @pidLocalOnly path matcher in:\n{pid_block}"
    patterns = matcher_line.split()[2:]

    for req in REQUIRED_LOCAL_ONLY:
        assert req in patterns, f"Required local-only pattern {req} missing from matcher"

    local_only_urls = [
        "/signup", "/signup/", "/signup/add-passkey", "/signup/setup", "/signup/welcome",
        "/st/abc123token", "/settings/account",
        "/settings/admin", "/settings/admin/users", "/settings/admin/application-configuration",
        "/api/signup", "/api/signup/setup",
        "/api/webauthn/register/start", "/api/webauthn/register/finish",
        "/api/webauthn/reauthenticate",
        "/api/webauthn/credentials", "/api/webauthn/credentials/cred-id-1",
        "/api/admin/users", "/api/admin/application-configuration", "/api/admin/signup-tokens",
    ]
    for u in local_only_urls:
        assert any(path_matches(p, u) for p in patterns), f"Registration/admin path must be local-only: {u}"

    # Public internet must still be able to log in via OIDC + passkey (none of these may match local-only matcher).
    public_login_urls = [
        "/", "/login", "/login/alternative", "/login/alternative/code", "/login/alternative/email",
        "/authorize", "/end-session", "/interaction", "/interaction/xyz",
        "/api/webauthn/login/start", "/api/webauthn/login/finish",
        "/api/oidc/token", "/api/oidc/revoke", "/api/oidc/userinfo", "/api/oidc/introspect",
        "/.well-known/openid-configuration", "/.well-known/jwks.json", "/.well-known/passkey-endpoints",
        "/api/application-configuration", "/api/application-assets/logo", "/api/application-assets/favicon",
        "/api/clients/some-client/logo", "/api/features", "/api/version/current",
        "/api/one-time-access-token", "/lc/one-time-code", "/logout",
    ]
    for u in public_login_urls:
        matched = any(path_matches(p, u) for p in patterns)
        assert not matched, f"Login path must NOT be blocked from public internet: {u}"


def check_admin_ranges(pid_block: str) -> None:
    expected = f"@pidLocalAllowed remote_ip {ADMIN_ALLOWED_RANGES}"
    assert expected in pid_block, f"remote_ip ACL must match /auth/admin ranges exactly; got block:\n{pid_block}"
    assert "respond 404" in pid_block, "Disallowed public clients must get 404 just like /auth/admin"


def main() -> None:
    subprocess.run(["bash", "-n", "scripts/deploy-cuteboi.sh"], cwd=ROOT, check=True)
    subprocess.run(["bash", "-n", "scripts/pocketid-user-service.sh"], cwd=ROOT, check=True)
    subprocess.run(["bash", "-n", "scripts/rollback-caddy-pocketid.sh"], cwd=ROOT, check=True)

    tm_block = run_script("--print-caddy-block").rstrip("\n")
    pid_block = run_script("--print-pocketid-block").rstrip("\n")
    check_matcher_covers(pid_block)
    check_admin_ranges(pid_block)
    assert "pocketid.eating-shits.dynv6.net {" in pid_block

    # Custom domain override
    custom_pid = run_script("--print-pocketid-block", env={"POCKET_ID_DOMAIN": "id.example.test"}).rstrip("\n")
    assert "id.example.test {" in custom_pid

    # Merge into realistic Caddyfile
    merged1 = mod.update_caddyfile(SAMPLE_CADDYFILE, tm_block, pid_block)
    merged2 = mod.update_caddyfile(merged1, tm_block, pid_block)
    assert merged1 == merged2, "Second merge must be byte-for-byte idempotent"

    assert merged1.count("# BEGIN TASKMASTER WEB") == 1
    assert merged1.count("# BEGIN POCKETID SITE") == 1
    assert "handle_path /taskmaster/*" in merged1
    assert "file_server" not in merged1
    # /auth/admin ACL block must remain intact and untouched
    assert "@adminPath path /auth/admin /auth/admin/*" in merged1
    assert "@adminAllowed remote_ip " + ADMIN_ALLOWED_RANGES in merged1
    assert "reverse_proxy 127.0.0.1:5230" in merged1
    # Taskmaster block must appear inside the main site block (before Memos handle), Pocket ID site block after closing brace
    tm_pos = merged1.index("# BEGIN TASKMASTER WEB")
    memos_pos = merged1.index("  handle {\n    reverse_proxy 127.0.0.1:5230\n  }")
    pid_site_pos = merged1.index("pocketid.eating-shits.dynv6.net {")
    assert tm_pos < memos_pos < pid_site_pos

    # Missing Memos anchor and no existing markers -> raises ValueError, leaves file on disk untouched
    bad_caddy = "other.example.com {\n  reverse_proxy 127.0.0.1:9999\n}\n"
    try:
        mod.update_caddyfile(bad_caddy, tm_block, pid_block)
        raise AssertionError("Expected ValueError when anchor missing and markers absent")
    except ValueError:
        pass

    with tempfile.TemporaryDirectory() as tmp:
        caddy_path = Path(tmp) / "Caddyfile"
        tm_path = Path(tmp) / "tm.caddy"
        pid_path = Path(tmp) / "pid.caddy"
        caddy_path.write_text(bad_caddy, encoding="utf-8")
        tm_path.write_text(tm_block, encoding="utf-8")
        pid_path.write_text(pid_block, encoding="utf-8")
        proc = subprocess.run(
            [sys.executable, str(ROOT / "scripts" / "update-caddyfile.py"), str(caddy_path), str(tm_path), str(pid_path)],
            capture_output=True,
            text=True,
        )
        assert proc.returncode != 0, "CLI must fail non-zero on missing anchor"
        assert caddy_path.read_text(encoding="utf-8") == bad_caddy, "Failed CLI run must not modify Caddyfile on disk"

        caddy_path.write_text(SAMPLE_CADDYFILE, encoding="utf-8")
        proc2 = subprocess.run(
            [sys.executable, str(ROOT / "scripts" / "update-caddyfile.py"), str(caddy_path), str(tm_path), str(pid_path)],
            capture_output=True,
            text=True,
        )
        assert proc2.returncode == 0, proc2.stderr
        assert proc2.returncode == 0 and "# BEGIN POCKETID SITE" in caddy_path.read_text(encoding="utf-8")

    print("PASS: Caddy ACL paths, remote_ip ranges, and Caddyfile merge idempotency/safety verified.")


if __name__ == "__main__":
    main()
