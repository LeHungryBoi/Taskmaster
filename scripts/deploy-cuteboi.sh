#!/usr/bin/env bash
# LEGACY user-space PID-mode code sync + service restart on cuteboi (no root, never edits Caddyfile).
# Primary deployment is now Docker Compose: scripts/deploy-compose.sh (see docs/POCKET_ID.md).
# This script still syncs code (including Compose files) and Caddy import config, but refuses
# to restart host-PID services if Compose containers for this project are already running
# (prevents port conflicts or two Pocket ID processes opening the same SQLite DB).
#
# Usage:
#   bash deploy-cuteboi.sh [--user]
#
# Caddy configuration lives in a standalone file caddy/taskmaster.caddy (repo) which is
# imported by ONE top-level line in the main Caddyfile:
#   import /data/taskmaster-caddy/*.caddy
# Once the import directory exists and is owned by this user (one-time root setup), this script
# also copies caddy/taskmaster.caddy into it. Reload Caddy afterwards with reload-caddy-import.sh
# (uses admin API 127.0.0.1:2019, no root needed).

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SRC_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

if [ "$(id -u)" -eq 0 ]; then
  echo "Run as normal user (fatty), NOT root/sudo. This script never touches root-owned files." >&2
  exit 1
fi

RUN_USER="$(id -un)"
HOME_DIR="$(getent passwd "$RUN_USER" | cut -d: -f6)"
PROJECT_DIR="${TASKMASTER_HOME:-$HOME_DIR/data/taskmaster}"
CADDY_IMPORT_DIR="${TASKMASTER_CADDY_DIR:-$HOME_DIR/data/caddy/data/taskmaster-caddy}"

echo "1/3 Syncing code into $PROJECT_DIR ..."
mkdir -p "$PROJECT_DIR/caddy"
for sub in web server; do
  mkdir -p "$PROJECT_DIR/$sub"
  if [ "$(cd "$SRC_ROOT/$sub" && pwd -P)" != "$(cd "$PROJECT_DIR/$sub" && pwd -P)" ]; then
    cp -a "$SRC_ROOT/$sub/." "$PROJECT_DIR/$sub/"
  fi
done
if [ -f "$SRC_ROOT/caddy/taskmaster.caddy" ] && [ "$(cd "$SRC_ROOT/caddy" && pwd -P)" != "$(cd "$PROJECT_DIR/caddy" && pwd -P)" ]; then
  cp -a "$SRC_ROOT/caddy/taskmaster.caddy" "$PROJECT_DIR/caddy/taskmaster.caddy"
fi
mkdir -p "$PROJECT_DIR/scripts"
for f in deploy-cuteboi.sh deploy-compose.sh rollback-docker.sh pocketid-user-service.sh setup-pocket-id.mjs rollback-caddy-pocketid.sh reload-caddy-import.sh; do
  if [ -f "$SCRIPT_DIR/$f" ] && [ "$(cd "$SCRIPT_DIR" && pwd -P)" != "$PROJECT_DIR/scripts" ]; then
    cp -a "$SCRIPT_DIR/$f" "$PROJECT_DIR/scripts/$f"
  fi
done
for f in docker-compose.yml Dockerfile .dockerignore; do
  if [ -f "$SRC_ROOT/$f" ] && [ "$(cd "$SRC_ROOT" && pwd -P)" != "$PROJECT_DIR" ]; then
    cp -a "$SRC_ROOT/$f" "$PROJECT_DIR/$f"
  fi
done
chmod +x "$PROJECT_DIR/scripts/"*.sh
sed -i 's/\r$//' "$PROJECT_DIR/scripts/"*.sh "$PROJECT_DIR/scripts/setup-pocket-id.mjs" "$PROJECT_DIR/web/"*.js "$PROJECT_DIR/server/"*.js "$PROJECT_DIR/caddy/taskmaster.caddy" 2>/dev/null || true

if [ -d "$CADDY_IMPORT_DIR" ] && [ -w "$CADDY_IMPORT_DIR" ]; then
  cp "$PROJECT_DIR/caddy/taskmaster.caddy" "$CADDY_IMPORT_DIR/taskmaster.caddy"
  echo "Copied taskmaster.caddy into import directory: $CADDY_IMPORT_DIR"
else
  echo "Note: $CADDY_IMPORT_DIR does not exist or is not yet writable by $RUN_USER; skipped Caddy import dir sync."
fi

if docker compose -f "$PROJECT_DIR/docker-compose.yml" ps --status running -q 2>/dev/null | grep -q . \
   || sudo -n docker compose -f "$PROJECT_DIR/docker-compose.yml" ps --status running -q 2>/dev/null | grep -q .; then
  echo "2/3 Compose containers are running for this project: skipping legacy PID restart."
  echo "Rebuild and restart Compose mode with: bash $PROJECT_DIR/scripts/deploy-compose.sh"
  exit 0
fi

echo "2/3 Restarting legacy user-space Pocket ID + gateway ..."
bash "$PROJECT_DIR/scripts/pocketid-user-service.sh" restart all
for i in $(seq 1 25); do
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

echo "3/3 Writing MAINTENANCE.md ..."
cat > "$PROJECT_DIR/MAINTENANCE.md" <<EOF
# Taskmaster 项目维护说明（Pocket ID 模式，Caddy 独立文件 import）

> 由 deploy-cuteboi.sh 于 $(date -Iseconds) 更新；所属主机：$(hostname)。

## 布局与运行状态

- 项目目录：\`$PROJECT_DIR\`（web/、server/、scripts/、caddy/、pocket-id/、logs/、run/、backups/）
- 密钥配置（0600，不进 git）：
  - \`$PROJECT_DIR/.env\`：\`LMSTUDIO_API_KEY\`、\`LMSTUDIO_BASE_URL\`、\`POCKET_ID_ISSUER\`、\`POCKET_ID_INTERNAL_URL\`、\`POCKET_ID_CLIENT_ID\`
  - \`$PROJECT_DIR/pocket-id/pocket-id.env\`：Pocket ID \`APP_URL\`、\`ENCRYPTION_KEY\`、\`STATIC_API_KEY\`、端口
- 用户态进程（普通用户运行，只监听本机回环）：
  - Pocket ID：\`pocket-id/pocket-id.env\` 里的 PORT（默认 \`127.0.0.1:14111\`）
  - 网关：\`127.0.0.1:18081\`

## Caddy 独立配置文件（与主 Caddyfile / Memos 隔离）

- 规范源文件（仓库内）：\`caddy/taskmaster.caddy\`，部署后副本：\`$PROJECT_DIR/caddy/taskmaster.caddy\`。
- 实际生效目录（宿主路径）：\`$CADDY_IMPORT_DIR/taskmaster.caddy\`（容器内对应 \`/data/taskmaster-caddy/taskmaster.caddy\`，复用已有 \`/data\` 挂载，不改 docker-compose）。
- 主 \`Caddyfile\` 仅在文件末尾多一行（原有 Memos 和 \`/auth/admin\` 块原封不动）：
  \`import /data/taskmaster-caddy/*.caddy\`
- 该文件包含两个**独立主机名**站点（切勿在这里再写 \`eating-shits.dynv6.net\`，会报 \`ambiguous site definition\`）：
  - \`taskmaster.eating-shits.dynv6.net\` → 网关 \`127.0.0.1:18081\`
  - \`pocketid.eating-shits.dynv6.net\` → Pocket ID \`127.0.0.1:14111\`，其中注册相关路径（\`/signup*\`、\`/st/*\`、\`/settings/account\`、\`/api/webauthn/register*\`、\`/api/webauthn/reauthenticate\`、\`/api/webauthn/credentials*\`、\`/api/signup*\`）与管理后台（\`/settings/admin*\`、\`/api/admin*\`）仅允许与 \`/auth/admin\` 相同的 \`remote_ip\` 内网白名单访问，公网返回 \`404\`；登录路径公网开放。

## 常用操作（都不需要 root）

\`\`\`bash
# 同步代码并重启用户态服务（若 import 目录可写，也同步 taskmaster.caddy）
bash $PROJECT_DIR/scripts/deploy-cuteboi.sh

# 改完 taskmaster.caddy 后通过 Caddy admin API 校验并热加载（自动备份旧 JSON 配置，失败不影响现网）
bash $PROJECT_DIR/scripts/reload-caddy-import.sh

# 回滚 Taskmaster 的 Caddy 路由（把 taskmaster.caddy 移出 *.caddy 匹配并 reload；主 Caddyfile 一行不动）
bash $PROJECT_DIR/scripts/rollback-caddy-pocketid.sh

# 彻底连 import 一行也删掉（需要 root 改主 Caddyfile）并可选停服务：
sudo bash $PROJECT_DIR/scripts/rollback-caddy-pocketid.sh --remove-import-line --stop-services
\`\`\`

安全说明：未登录时网页只显示全屏登录页、不请求 \`/v1\`；\`LMSTUDIO_API_KEY\` 只由网关注入；Pocket ID \`allowUserSignups=disabled\` 由 setup-pocket-id.mjs 保持。
EOF
echo "User-only deploy complete. Caddyfile/docker were not touched."
