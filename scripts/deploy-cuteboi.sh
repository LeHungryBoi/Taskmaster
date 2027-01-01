#!/usr/bin/env bash
# Deploy Taskmaster static web page + Caddy reverse proxy route on cuteboi.
# Run ON cuteboi with sudo (from the project user, so SUDO_USER gives the home dir):
#   sudo bash deploy-cuteboi.sh [WEB_SRC_DIR]
#
# Layout (cuteboi convention: project state under ~/data/<project>):
#   ~/data/taskmaster/                 canonical project install dir
#     ├── web/                         deployed static web files
#     ├── token                        Bearer token (mode 600, auto-generated; never passed via CLI)
#     ├── pairing.svg                  phone-pairing QR code (mode 600, contains the token)
#     ├── MAINTENANCE.md               project-level maintenance notes (regenerated on deploy)
#     └── scripts/                     deploy-cuteboi.sh, pair.mjs, qr.mjs
#   ~/data/caddy/                      existing Caddy container dir (root-owned)
#     ├── Caddyfile                    Taskmaster block generated from token file
#     └── data/taskmaster/             files served as /data/taskmaster inside Caddy
#
# Caddy's ./data:/data volume is reused, so docker-compose.yml is NOT modified and the
# Caddy container is NOT restarted; Memos keeps running outside the Taskmaster paths.

set -euo pipefail

if [ "$(id -u)" -ne 0 ]; then
  echo "ERROR: run this script with sudo (it updates Caddy's config and reloads the caddy container)." >&2
  exit 1
fi

RUN_USER="${TASKMASTER_USER:-${SUDO_USER:-$(id -un)}}"
if [ "$RUN_USER" = "root" ] && [ -z "${TASKMASTER_USER:-}" ]; then
  echo "ERROR: run via 'sudo bash ...' from the project user (e.g. fatty), or set TASKMASTER_USER." >&2
  exit 1
fi
HOME_DIR="$(getent passwd "$RUN_USER" | cut -d: -f6 || true)"
if [ -z "$HOME_DIR" ] || [ ! -d "$HOME_DIR" ]; then
  echo "ERROR: cannot resolve home directory for user '$RUN_USER'." >&2
  exit 1
fi
RUN_GROUP="$(id -gn "$RUN_USER")"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$HOME_DIR/data/taskmaster"
WEB_INSTALL_DIR="$PROJECT_DIR/web"
TOKEN_FILE="$PROJECT_DIR/token"
PAIRING_SVG="$PROJECT_DIR/pairing.svg"
MAINTENANCE_FILE="$PROJECT_DIR/MAINTENANCE.md"
CADDY_DIR="$HOME_DIR/data/caddy"
CADDY_SERVE_DIR="$CADDY_DIR/data/taskmaster"
CADDYFILE="$CADDY_DIR/Caddyfile"
PAIR_SCRIPT="$SCRIPT_DIR/pair.mjs"
PUBLIC_URL="${TASKMASTER_PUBLIC_URL:-https://eating-shits.dynv6.net/taskmaster/}"

WEB_SRC="${1:-}"
if [ -z "$WEB_SRC" ]; then
  WEB_SRC="$(cd "$SCRIPT_DIR/../web" && pwd)"
fi
if [ ! -f "$WEB_SRC/index.html" ]; then
  echo "Cannot find index.html in $WEB_SRC" >&2
  exit 1
fi
if [ ! -f "$CADDYFILE" ]; then
  echo "Cannot find Caddyfile at $CADDYFILE" >&2
  exit 1
fi

echo "1/6 Preparing $PROJECT_DIR and token file ..."
install -d -m 755 -o "$RUN_USER" -g "$RUN_GROUP" "$PROJECT_DIR" "$WEB_INSTALL_DIR"
if [ ! -s "$TOKEN_FILE" ]; then
  NEW_TOKEN="$(python3 -c 'import secrets; print(secrets.token_urlsafe(32))')"
  (umask 077; printf '%s\n' "$NEW_TOKEN" > "$TOKEN_FILE")
  echo "Generated new Bearer token at $TOKEN_FILE (mode 600)."
fi
chown "$RUN_USER:$RUN_GROUP" "$TOKEN_FILE"
chmod 600 "$TOKEN_FILE"
TOKEN="$(tr -d '\r\n' < "$TOKEN_FILE")"
if ! [[ "$TOKEN" =~ ^[A-Za-z0-9._~-]{16,}$ ]]; then
  echo "ERROR: $TOKEN_FILE must contain a single token of at least 16 chars (A-Za-z0-9._~-)." >&2
  exit 1
fi

echo "2/6 Copying web files to $WEB_INSTALL_DIR and $CADDY_SERVE_DIR ..."
WEB_ASSETS=(index.html styles.css app.js llm.js tools.js)
WEB_SRC_REAL="$(cd "$WEB_SRC" && pwd -P)"
WEB_INSTALL_REAL="$(cd "$WEB_INSTALL_DIR" && pwd -P)"
for f in "${WEB_ASSETS[@]}"; do
  if [ ! -f "$WEB_SRC/$f" ]; then
    echo "Missing web asset: $WEB_SRC/$f" >&2
    exit 1
  fi
  if [ "$WEB_SRC_REAL" != "$WEB_INSTALL_REAL" ]; then
    install -m 644 -o "$RUN_USER" -g "$RUN_GROUP" "$WEB_SRC/$f" "$WEB_INSTALL_DIR/$f"
  else
    chown "$RUN_USER:$RUN_GROUP" "$WEB_INSTALL_DIR/$f"
    chmod 644 "$WEB_INSTALL_DIR/$f"
  fi
done
install -d -m 755 "$CADDY_SERVE_DIR"
for f in "${WEB_ASSETS[@]}"; do
  install -m 644 "$WEB_INSTALL_DIR/$f" "$CADDY_SERVE_DIR/$f"
done

echo "3/6 Backing up and updating Caddyfile ..."
cp -a "$CADDYFILE" "$CADDYFILE.bak.taskmaster.$(date +%s)"
python3 - "$CADDYFILE" "$TOKEN_FILE" <<'PYEOF'
import sys

path, token_file = sys.argv[1], sys.argv[2]
with open(token_file, encoding="utf-8") as f:
    token = f.read().strip()
with open(path, encoding="utf-8") as f:
    text = f.read()

start_marker = "  # BEGIN TASKMASTER WEB"
end_marker = "  # END TASKMASTER WEB"
if start_marker in text and end_marker in text:
    s = text.index(start_marker)
    e = text.index(end_marker) + len(end_marker)
    text = text[:s] + text[e:]
    while "\n\n\n" in text:
        text = text.replace("\n\n\n", "\n\n")

block = f"""{start_marker}
  redir /taskmaster /taskmaster/

  handle /taskmaster/v1/* {{
    uri strip_prefix /taskmaster
    @tmAuth header Authorization "Bearer {token}"
    handle @tmAuth {{
      reverse_proxy http://127.0.0.1:18080 {{
        flush_interval -1
      }}
    }}
    handle {{
      respond 401
    }}
  }}

  handle_path /taskmaster/* {{
    root * /data/taskmaster
    file_server
  }}
{end_marker}
"""

anchor = "  handle {\n    reverse_proxy 127.0.0.1:5230\n  }"
if anchor not in text:
    sys.exit("ERROR: anchor Memos handle block not found; Caddyfile left unchanged")

text = text.replace(anchor, block + "\n" + anchor, 1)
with open(path, "w", encoding="utf-8") as f:
    f.write(text)
print("Caddyfile updated.")
PYEOF

echo "4/6 Validating and reloading Caddy ..."
docker exec caddy caddy validate --config /etc/caddy/Caddyfile
docker exec caddy caddy reload --config /etc/caddy/Caddyfile

echo "5/6 Writing project-level $MAINTENANCE_FILE ..."
cat > "$MAINTENANCE_FILE" <<EOF
# Taskmaster 项目维护说明

> 由 \`deploy-cuteboi.sh\` 自动生成；最后部署时间：$(date -Iseconds)
> 所属主机：$(hostname)。全局主机维护见 \`~/data/MAINTENANCE.md\`。

## 目录与配置

| 项目 | 路径 |
|------|------|
| 项目安装目录 | \`$PROJECT_DIR\` |
| 静态网页源（规范位置） | \`$WEB_INSTALL_DIR\` |
| 访问令牌（0600） | \`$TOKEN_FILE\` |
| 手机配对二维码（0600，含令牌） | \`$PAIRING_SVG\` |
| 本说明 | \`$MAINTENANCE_FILE\` |
| Caddy 实际托管目录 | \`$CADDY_SERVE_DIR\`（容器内 \`/data/taskmaster\`） |
| Caddyfile | \`$CADDYFILE\`（\`# BEGIN TASKMASTER WEB\` 块） |
| 公网地址 | \`$PUBLIC_URL\` |
| 后端隧道端口 | cuteboi \`127.0.0.1:18080\` -> Windows \`127.0.0.1:1234\`（LM Studio） |

令牌只保存在 \`$TOKEN_FILE\`（不进 git、不通过命令行参数传递）；Caddyfile 中的
Bearer 行由部署脚本根据该文件生成。更换令牌：删除 \`$TOKEN_FILE\` 后重新运行部署命令，
旧手机需要重新扫码配对。

## 常用操作

\`\`\`bash
# 重新部署（更新网页、同步 Caddyfile、重载 Caddy、重写本说明并生成配对二维码）
sudo bash $PROJECT_DIR/scripts/deploy-cuteboi.sh

# 仅重新生成手机配对二维码（终端二维码 + SVG）
node $PROJECT_DIR/scripts/pair.mjs --token-file $TOKEN_FILE --svg $PAIRING_SVG

# 校验 / 热重载 Caddy
sudo docker exec caddy caddy validate --config /etc/caddy/Caddyfile
sudo docker exec caddy caddy reload --config /etc/caddy/Caddyfile
\`\`\`

## Windows 侧反向隧道

Windows 代码目录下的 \`scripts/taskmaster-tunnel.ps1\` 通过 SSH 主动连接
\`eating-shits.dynv6.net:222\` 并建立 \`-R 127.0.0.1:18080:127.0.0.1:1234\`。
cuteboi 不需要解析 Windows 的 IP；Windows 局域网 IP 变化不影响隧道。
cuteboi 的 \`/etc/nftables.conf\` 已在公网放行 TCP 222 供反向隧道使用；
若之后收紧防火墙，必须保留该放行，否则隧道连接会超时。
注意：cuteboi 的 sshd 目前仍允许密码登录，建议后续改为仅公钥认证。

## 安全注意

- \`/taskmaster/v1/*\` 缺少或错误 Bearer 时由 Caddy 直接返回 401。Caddy JSON 访问日志
  写入 \`/dev/shm/caddy/access.log\`，CrowdSec 的 \`LePresidente/http-generic-401-bf\`
  会因短时间多次 401 封禁来源 IP 约 4 小时（全端口），没有额外 API 联动。
  网页端在未设置令牌时不发请求，设置页的“测试连接”也有客户端冷却。
- 配对链接使用 URL fragment（\`#token=...\`），不会进入 HTTP 请求或 Caddy 访问日志；
  \`pairing.svg\` 含有令牌，保持 0600 权限，不要公开上传。
EOF
chown "$RUN_USER:$RUN_GROUP" "$MAINTENANCE_FILE"
chmod 644 "$MAINTENANCE_FILE"

echo "6/6 Generating phone pairing QR ..."
if command -v node >/dev/null 2>&1 && [ -f "$PAIR_SCRIPT" ] && [ -f "$SCRIPT_DIR/qr.mjs" ]; then
  node "$PAIR_SCRIPT" --base-url "$PUBLIC_URL" --token-file "$TOKEN_FILE" --svg "$PAIRING_SVG"
  chown "$RUN_USER:$RUN_GROUP" "$PAIRING_SVG"
  chmod 600 "$PAIRING_SVG"
else
  echo "WARNING: node or scripts/pair.mjs missing; skipped QR generation." >&2
fi

echo ""
echo "DONE. Open $PUBLIC_URL on your phone, or scan the QR code above."
echo "Token file: $TOKEN_FILE (mode 600); QR SVG: $PAIRING_SVG (mode 600)."
