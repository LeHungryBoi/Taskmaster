#!/usr/bin/env python3
"""Offline checks for caddy/logto.caddy (no network, no Caddy binary required)."""

import pathlib
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
CADDY_FILE = ROOT / "caddy" / "logto.caddy"

REQUIRED_CIDRS = [
    "127.0.0.0/8",
    "::1",
    "10.0.0.0/8",
    "172.16.0.0/12",
    "192.168.0.0/16",
    "100.64.0.0/10",
    "fe80::/10",
    "fd7a:115c:a1e0::/48",
    "2408:8248:602:de00::/64",
    "2408:8248:607:9760::/64",
]


def extract_site(text: str, address: str) -> str:
    lines = text.splitlines()
    for idx, line in enumerate(lines):
        if line.strip() == f"{address} {{":
            depth = 0
            out = []
            for sub in lines[idx:]:
                # Strip inline comments (Caddy comments start with #)
                code = sub.split("#", 1)[0]
                depth += code.count("{") - code.count("}")
                out.append(sub)
                if depth == 0 and len(out) > 1:
                    return "\n".join(out)
            raise AssertionError(f"Unclosed site block: {address}")
    raise AssertionError(f"Missing top-level site block: {address}")


def main() -> None:
    raw = CADDY_FILE.read_bytes()
    assert b"\r" not in raw, "logto.caddy must use LF line endings"
    text = raw.decode("utf-8")

    site_headers = {line.strip() for line in text.splitlines() if line.strip().endswith("{")}
    assert "eating-shits.dynv6.net {" not in site_headers, "Must not define bare eating-shits.dynv6.net block"
    assert "pocketid.eating-shits.dynv6.net {" not in site_headers, "Must not redefine Pocket ID site"
    assert "taskmaster.eating-shits.dynv6.net {" not in site_headers, "Must not redefine Taskmaster site"

    logto = extract_site(text, "logto.eating-shits.dynv6.net")
    assert "http://127.0.0.1:13101" in logto, "logto must reverse_proxy to 127.0.0.1:13101"
    assert "header_up X-Forwarded-Proto https" in logto
    assert "header_up Host {host}" in logto
    assert "encode gzip" in logto
    assert "remote_ip" not in logto, "logto public site must not restrict OIDC/registration/account paths by IP"
    assert "respond 404" not in logto, "logto public site must not 404 login/registration paths"

    admin = extract_site(text, "logto-admin.eating-shits.dynv6.net")
    assert "http://127.0.0.1:13102" in admin, "logto-admin must reverse_proxy to 127.0.0.1:13102"
    assert "remote_ip" in admin, "logto-admin must have a remote_ip ACL"
    assert "respond 404" in admin, "logto-admin must respond 404 to non-whitelisted IPs"
    assert "header_up X-Forwarded-Proto https" in admin
    for cidr in REQUIRED_CIDRS:
        assert cidr in admin, f"logto-admin ACL missing CIDR {cidr}"

    print("test_logto_caddy: OK (2 independent sites, admin LAN ACL + 404, public Logto open for OIDC/Passkey)")


if __name__ == "__main__":
    try:
        main()
    except AssertionError as exc:
        print(f"test_logto_caddy FAILED: {exc}", file=sys.stderr)
        sys.exit(1)
