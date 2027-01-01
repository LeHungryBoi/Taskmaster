#!/usr/bin/env bash
# Deploy Taskmaster Pocket ID web app + token-verifying gateway on cuteboi.
#
# Modes:
#   bash deploy-cuteboi.sh --user
#     Unprivileged user mode. Syncs code into ~/data/taskmaster and restarts user-space
#     Pocket ID + gateway via pocketid-user-service.sh. Touches NOTHING outside ~/data/taskmaster.
#
#   sudo bash deploy-cuteboi.sh
#     Root deploy mode. Syncs code into the user's ~/data/taskmaster, restarts user services
#     as that user, backs up Caddyfile into ~/data/taskmaster/backups/<date-purpose>/, replaces
#     the idempotent '# BEGIN TASKMASTER WEB' block so /taskmaster/* reverse-proxies to the
#     gateway on 127.0.0.1:18081 (never static file_server bypass), validates & reloads Caddy,
#     and automatically restores the backup if validation/reload fails.
#
# Safety:
#   - Never modifies nftables / firewall rules, never restarts the Caddy container, never touches Memos routes.
#   - Never writes or changes LMSTUDIO_API_KEY or ENCRYPTION_KEY in .env (use setup-pocket-id.mjs for client config).
#   - --print-caddy-block prints the Caddy block and exits without touching any file.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SRC_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

print_caddy_block() {
  cat <<'EOF'
  # BEGIN TASKMASTER WEB
  redir /taskmaster /taskmaster/

  handle_path /taskmaster/* {
    reverse_proxy http://127.0.0.1:18081 {
      flush_interval -1
    }
  }
  # END TASKMASTER WEB
EOF
}

if [ "${1:-}" = "--print-caddy-block" ]; then
  print_caddy_block
  exit 0
fi

USER_MODE=0
if [ "${1:-}" = "--user" ]; then
  USER_MODE=1
fi

if [ "$USER_MODE" = "0" ] && [ "$(id -u)" -ne 0 ]; then
  echo "Run without root using: bash $0 --user" >&2
  echo "Or for the Caddy cutover: sudo bash $0" >&2
  exit 1
fi

if [ "$USER_MODE" = "1" ]; then
  RUN_USER="$(id -un)"
else
  RUN_USER="${TASKMASTER_USER:-${SUDO_USER:-}}"
  if [ -z "$RUN_USER" ] || [ "$RUN_USER" = "root" ]; then
    echo "ERROR: run via 'sudo bash deploy-cuteboi.sh' from a non-root login (e.g. fatty), or set TASKMASTER_USER." >&2
    exit 1
  fi
fi

HOME_DIR="$(getent passwd "$RUN_USER" | cut -d: -f6)"
PROJECT_DIR="$HOME_DIR/data/taskmaster"
CADDYFILE="$HOME_DIR/data/caddy/Caddyfile"

run_as_user() {
  if [ "$(id -u)" -eq 0 ]; then
    runuser -u "$RUN_USER" -- "$@"
  else
    "$@"
  fi
}

echo "1/4 Syncing code into $PROJECT_DIR ..."
mkdir -p "$PROJECT_DIR"
for sub in web server; do
  mkdir -p "$PROJECT_DIR/$sub"
  if [ "$(cd "$SRC_ROOT/$sub" && pwd -P)" != "$(cd "$PROJECT_DIR/$sub" && pwd -P)" ]; then
    cp -a "$SRC_ROOT/$sub/." "$PROJECT_DIR/$sub/"
  fi
done
mkdir -p "$PROJECT_DIR/scripts"
for f in deploy-cuteboi.sh pocketid-user-service.sh setup-pocket-id.mjs rollback-caddy-pocketid.sh; do
  if [ -f "$SCRIPT_DIR/$f" ] && [ "$(cd "$SCRIPT_DIR" && pwd -P)" != "$PROJECT_DIR/scripts" ]; then
    cp -a "$SCRIPT_DIR/$f" "$PROJECT_DIR/scripts/$f"
  fi
done
chmod +x "$PROJECT_DIR/scripts/"*.sh
sed -i 's/\r$//' "$PROJECT_DIR/scripts/"*.sh "$PROJECT_DIR/scripts/setup-pocket-id.mjs" 2>/dev/null || true
if [ "$(id -u)" -eq 0 ]; then
  chown -R "$RUN_USER:$(id -gn "$RUN_USER")" "$PROJECT_DIR/web" "$PROJECT_DIR/server" "$PROJECT_DIR/scripts"
fi

echo "2/4 Restarting user-space Pocket ID + gateway ..."
run_as_user bash "$PROJECT_DIR/scripts/pocketid-user-service.sh" restart all
sleep 2
for i in $(seq 1 20); do
  if curl -fsS -m 2 http://127.0.0.1:18081/healthz -o /dev/null 2>/dev/null; then
    echo "Gateway healthy on 127.0.0.1:18081"
    break
  fi
  sleep 1
done
if ! curl -fsS -m 3 http://127.0.0.1:18081/healthz -o /dev/null; then
  echo "ERROR: gateway failed to become healthy; see $PROJECT_DIR/logs/gateway.log" >&2
  exit 1
fi

write_maintenance_md() {
  cat > "$PROJECT_DIR/MAINTENANCE.md" <<EOF
# Taskmaster 项目维护说明（Pocket ID 模式）

> 由 deploy-cuteboi.sh 于 $(date -Iseconds) 更新；所属主机：$(hostname)。

## 布局与运行状态

- 项目目录：\`$PROJECT_DIR\`（web/、server/、scripts/、pocket-id/、logs/、run/、backups/）
- 密钥配置（0600，不进 git）：
  - \`$PROJECT_DIR/.env\`：\`LMSTUDIO_API_KEY\`、\`LMSTUDIO_BASE_URL\`、\`POCKET_ID_ISSUER\`、\`POCKET_ID_INTERNAL_URL\`、\`POCKET_ID_CLIENT_ID\`
  - \`$PROJECT_DIR/pocket-id/pocket-id.env\`：Pocket ID \`APP_URL\`、\`ENCRYPTION_KEY\`、\`STATIC_API_KEY\`、端口
- 数据库：\`$PROJECT_DIR/pocket-id/db/\`（必须与 pocket-id.env 的 ENCRYPTION_KEY 一起备份）
- 用户态进程（由 fatty 运行，监听本机回环）：
  - Pocket ID：\`pocket-id/pocket-id.env\` 里的 PORT（默认 14111）
  - 网关：\`127.0.0.1:18081\`

## 常用操作

\`\`\`bash
# 查看/启停/重启用户态服务（不需要 root）
bash $PROJECT_DIR/scripts/pocketid-user-service.sh status

# 仅同步代码并重启用户态服务（不碰系统 Caddy）
bash $PROJECT_DIR/scripts/deploy-cuteboi.sh --user

# 正式上线 Caddy（备份 Caddyfile、反代 /taskmaster/ 到网关、失败自动回滚）
sudo bash $PROJECT_DIR/scripts/deploy-cuteboi.sh

# 回滚 Caddyfile（加 --stop-services 可同时停掉用户态服务）
sudo bash $PROJECT_DIR/scripts/rollback-caddy-pocketid.sh --stop-services
\`\`\`

安全说明：未登录时网页不发起任何 /v1 请求（避免 CrowdSec 401 封禁）；LM Studio 的 API Key 只由网关注入，绝不下发浏览器。完整文档见仓库 \`docs/POCKET_ID.md\`。
EOF
}

if [ "$USER_MODE" = "1" ]; then
  write_maintenance_md
  echo "User-only deploy complete. Caddy/system files were not touched."
  exit 0
fi

echo "3/4 Backing up and updating Caddyfile ($CADDYFILE) ..."
if [ ! -f "$CADDYFILE" ]; then
  echo "ERROR: Caddyfile not found at $CADDYFILE (user services already running and healthy)." >&2
  exit 1
fi
STAMP="$(date +%Y%m%d-%H%M%S)-caddy-taskmaster-deploy"
BK_DIR="$PROJECT_DIR/backups/$STAMP"
mkdir -p "$BK_DIR" "$PROJECT_DIR/run"
cp -a "$CADDYFILE" "$BK_DIR/Caddyfile"
echo "$BK_DIR/Caddyfile" > "$PROJECT_DIR/run/last-caddy-backup"

python3 - "$CADDYFILE" <<'PYEOF'
import sys

path = sys.argv[1]
with open(path, encoding="utf-8") as f:
    text = f.read()

start_marker = "  # BEGIN TASKMASTER WEB"
end_marker = "  # END TASKMASTER WEB"
block = """  # BEGIN TASKMASTER WEB
  redir /taskmaster /taskmaster/

  handle_path /taskmaster/* {
    reverse_proxy http://127.0.0.1:18081 {
      flush_interval -1
    }
  }
  # END TASKMASTER WEB"""

if start_marker in text and end_marker in text:
    s = text.index(start_marker)
    e = text.index(end_marker) + len(end_marker)
    text = text[:s].rstrip() + "\n\n" + block + "\n\n" + text[e:].lstrip()
else:
    anchor = "  handle {\n    reverse_proxy 127.0.0.1:5230\n  }"
    if anchor not in text:
        sys.exit("ERROR: Memos handle anchor not found; Caddyfile untouched")
    text = text.replace(anchor, block + "\n" + anchor, 1)

with open(path, "w", encoding="utf-8") as f:
    f.write(text)
PYEOF

echo "4/4 Validating and reloading Caddy (auto-rollback on failure) ..."
rollback_caddy() {
  echo "Rolling back Caddyfile from $BK_DIR/Caddyfile ..."
  cp -a "$BK_DIR/Caddyfile" "$CADDYFILE"
  docker exec caddy caddy validate --config /etc/caddy/Caddyfile || true
  docker exec caddy caddy reload --config /etc/caddy/Caddyfile || true
}
if ! docker exec caddy caddy validate --config /etc/caddy/Caddyfile; then
  rollback_caddy
  exit 1
fi
if ! docker exec caddy caddy reload --config /etc/caddy/Caddyfile; then
  rollback_caddy
  exit 1
fi
sleep 1
HTTP_CODE="$(curl -s -o /dev/null -w '%{http_code}' -m 5 http://127.0.0.1/taskmaster/ -H 'Host: eating-shits.dynv6.net' || true)"
if [ "$HTTP_CODE" != "308" ] && [ "$HTTP_CODE" != "200" ]; then
  echo "Unexpected HTTP status from Caddy after reload: $HTTP_CODE" >&2
  rollback_caddy
  exit 1
fi

echo "Deploy + Caddy cutover complete."
echo "Public URL: https://eating-shits.dynv6.net/taskmaster/"
echo "Caddy backup: $BK_DIR/Caddyfile"
echo "Rollback: sudo bash $PROJECT_DIR/scripts/rollback-caddy-pocketid.sh"
