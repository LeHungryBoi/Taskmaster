#!/usr/bin/env python3
"""离线检查 caddy/zitadel.caddy（不需要网络或 caddy 二进制）。

校验内容：
1. 顶层站点 host 唯一且只含 `zitadel.eating-shits.dynv6.net`，不出现裸域 `eating-shits.dynv6.net`。
2. 管理路径 ACL 存在、remote_ip 白名单与 Pocket ID 完全一致、非白名单返回 404。
3. ACL 绝不误伤公开 OIDC / discovery / JWKS / Login V2 passkey 登录路径。
4. 路由优先级符合官方 v4.23.2 Traefik 标签（/ -> login rewrite、/ui/v2/login* -> login、
   /api* -> strip prefix 后 API、兜底 API），API 代理均带 h2c 传输。
"""

from __future__ import annotations

import re
import shutil
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
ZITADEL_CADDY = ROOT / "caddy" / "zitadel.caddy"

ALLOWED_RANGES = (
    "127.0.0.0/8 ::1 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 "
    "100.64.0.0/10 fe80::/10 fd7a:115c:a1e0::/48 2408:8248:602:de00::/64 2408:8248:607:9760::/64"
)

PUBLIC_LOGIN_URLS = [
    "/",
    "/ui/v2/login",
    "/ui/v2/login/",
    "/ui/v2/login/login",
    "/ui/v2/login/loginname",
    "/ui/v2/login/passkey",
    "/ui/v2/login/passkey/set",
    "/ui/v2/login/password",
    "/ui/v2/login/healthy",
    "/ui/v2/login/ready",
    "/.well-known/openid-configuration",
    "/.well-known/jwks.json",
    "/oauth/v2/authorize",
    "/oauth/v2/token",
    "/oauth/v2/keys",
    "/oauth/v2/revoke",
    "/oauth/v2/introspect",
    "/oidc/v1/userinfo",
    "/oidc/v1/end_session",
    "/v2/sessions",
    "/v2/oidc/auth_requests/V2_123",
]

LOCAL_ONLY_URLS = [
    "/ui/console",
    "/ui/console/",
    "/ui/console/users",
    "/admin/v1",
    "/admin/v1/orgs/me",
    "/admin/v1/policies/login",
    "/management/v1",
    "/management/v1/users",
    "/management/v1/projects/123/apps",
    "/management/v1/policies/login",
]


def path_matches(pattern: str, path: str) -> bool:
    return path.startswith(pattern[:-1]) if pattern.endswith("*") else path == pattern


def block_at(text: str, start: int) -> str:
    depth = 0
    for i in range(start, len(text)):
        if text[i] == "{":
            depth += 1
        elif text[i] == "}":
            depth -= 1
            if depth == 0:
                return text[start : i + 1]
    raise AssertionError("Unbalanced braces in Caddyfile")


def main() -> None:
    text = ZITADEL_CADDY.read_text(encoding="utf-8")

    # 1. 站点地址唯一性
    site_hosts = re.findall(r"^([A-Za-z0-9.-]+)\s*\{", text, re.MULTILINE)
    assert site_hosts == ["zitadel.eating-shits.dynv6.net"], site_hosts
    assert "eating-shits.dynv6.net" not in site_hosts

    # 2. ACL matcher 与白名单
    m = re.search(r"^[ \t]*@zitadelAdminOnly path (.+)$", text, re.MULTILINE)
    assert m, "Missing @zitadelAdminOnly matcher"
    patterns = m.group(1).split()
    for url in LOCAL_ONLY_URLS:
        assert any(path_matches(p, url) for p in patterns), f"Admin path not covered: {url}"
    for url in PUBLIC_LOGIN_URLS:
        assert not any(path_matches(p, url) for p in patterns), f"Public login path wrongly blocked: {url}"

    acl_block_m = re.search(r"handle @zitadelAdminOnly \{", text)
    assert acl_block_m
    acl_block = block_at(text, text.index("{", acl_block_m.start()))
    ip_m = re.search(r"@zitadelLanAllowed remote_ip (.+)$", acl_block, re.MULTILINE)
    assert ip_m, "Missing @zitadelLanAllowed remote_ip matcher"
    assert " ".join(ip_m.group(1).split()) == ALLOWED_RANGES, ip_m.group(1)
    assert "respond 404" in acl_block, "Non-LAN clients must get 404"

    # 3. 路由 handle 顺序与上游目标
    handles = []
    for hm in re.finditer(r"^  (?:handle(?:\s+(@\w+))?)\s*\{", text, re.MULTILINE):
        handles.append((hm.group(1) or "default", block_at(text, text.index("{", hm.start()))))
    order = [name for name, _ in handles]
    assert order[:5] == ["@zitadelAdminOnly", "@zitadelRoot", "@zitadelLoginUI", "@zitadelApiAlias", "default"], order

    bodies = dict(handles)
    assert "rewrite * /ui/v2/login/" in bodies["@zitadelRoot"]
    assert "http://127.0.0.1:14122" in bodies["@zitadelRoot"]
    assert "http://127.0.0.1:14122" in bodies["@zitadelLoginUI"]
    assert "uri strip_prefix /api" in bodies["@zitadelApiAlias"]
    assert "http://127.0.0.1:14121" in bodies["@zitadelApiAlias"]
    assert "http://127.0.0.1:14121" in bodies["default"]
    for name in ("@zitadelAdminOnly", "@zitadelApiAlias", "default"):
        assert "versions h2c 1.1" in bodies[name], f"{name} must proxy with h2c transport"
    for name, body in handles:
        assert "X-Forwarded-Proto https" in body, f"{name} must forward X-Forwarded-Proto"

    # 4. 若本机恰好有 caddy，则额外做真实 adapt 预检（可选）
    caddy_bin = shutil.which("caddy")
    if caddy_bin:
        proc = subprocess.run([caddy_bin, "adapt", "--adapter", "caddyfile"], input=text, text=True, capture_output=True)
        assert proc.returncode == 0, proc.stderr

    print("OK: caddy/zitadel.caddy offline ACL & routing checks passed")


if __name__ == "__main__":
    main()
