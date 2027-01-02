#!/usr/bin/env bash
# Unprivileged user-space service script for Pocket ID + Taskmaster gateway.
# Everything stays inside TASKMASTER_HOME (default ~/data/taskmaster):
#   - PID files in run/
#   - logs in logs/
#   - Pocket ID SQLite DB and encryption secrets in pocket-id/
# No root, no systemd, no Docker, no Caddy/firewall changes.
#
# Usage:
#   bash scripts/pocketid-user-service.sh init            # generate pocket-id/pocket-id.env if missing
#   bash scripts/pocketid-user-service.sh start [all|pocket-id|gateway]
#   bash scripts/pocketid-user-service.sh stop  [all|pocket-id|gateway]
#   bash scripts/pocketid-user-service.sh restart [all|pocket-id|gateway]
#   bash scripts/pocketid-user-service.sh status

set -euo pipefail

BASE_DIR="${TASKMASTER_HOME:-$HOME/data/taskmaster}"
PID_DIR="$BASE_DIR/run"
LOG_DIR="$BASE_DIR/logs"
PID_BIN_DIR="$BASE_DIR/pocket-id/bin"
PID_CONF="$BASE_DIR/pocket-id/pocket-id.env"
PID_DATA="$BASE_DIR/pocket-id/db"
PID_CACHE="$BASE_DIR/pocket-id/cache"
PID_UPLOADS="$BASE_DIR/pocket-id/uploads"

mkdir -p "$PID_DIR" "$LOG_DIR" "$PID_DATA" "$PID_CACHE" "$PID_UPLOADS" "$PID_BIN_DIR"

rand_b64() {
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -hex 32 | tr -d '\r\n'
  else
    node -e 'process.stdout.write(require("crypto").randomBytes(32).toString("hex"))'
  fi
}

init_conf() {
  if [ ! -s "$PID_CONF" ]; then
    local port="${POCKET_ID_PORT:-14111}"
    local app_url="${POCKET_ID_PUBLIC_URL:-http://localhost:${port}}"
    umask 077
    cat > "$PID_CONF" <<EOF
APP_URL=$app_url
PORT=$port
HOST=127.0.0.1
ENCRYPTION_KEY=$(rand_b64)
STATIC_API_KEY=$(rand_b64)
DB_CONNECTION_STRING=$PID_DATA
CACHE_PATH=$PID_CACHE
UPLOAD_PATH=$PID_UPLOADS
TRUST_PROXY=127.0.0.1,::1
EOF
    chmod 600 "$PID_CONF"
    echo "Generated $PID_CONF (mode 600, APP_URL=$app_url)"
  else
    chmod 600 "$PID_CONF"
  fi
}

load_conf() {
  init_conf
}

pid_alive_for() {
  local pid_file="$1" marker="$2"
  [ -f "$pid_file" ] || return 1
  local pid
  pid="$(tr -d '[:space:]' < "$pid_file")"
  [[ "$pid" =~ ^[0-9]+$ ]] || return 1
  [ -d "/proc/$pid" ] || return 1
  if [ -r "/proc/$pid/cmdline" ] && ! tr '\0' ' ' < "/proc/$pid/cmdline" | grep -q "$marker"; then
    return 1
  fi
  return 0
}

start_pocket_id() {
  init_conf
  local pf="$PID_DIR/pocket-id.pid"
  if pid_alive_for "$pf" "pocket-id/bin/pocket-id"; then
    echo "Pocket ID already running (PID $(cat "$pf"))"
    return 0
  fi
  [ -x "$PID_BIN_DIR/pocket-id" ] || { echo "Missing binary: $PID_BIN_DIR/pocket-id" >&2; exit 1; }
  # Source Pocket ID env inside a subshell so PORT/HOST/APP_URL never leak into the gateway environment.
  (
    set -a
    . "$PID_CONF"
    set +a
    cd "$BASE_DIR/pocket-id"
    exec "$PID_BIN_DIR/pocket-id"
  ) > "$LOG_DIR/pocket-id.log" 2>&1 < /dev/null &
  echo $! > "$pf"
  echo "Started Pocket ID (log: $LOG_DIR/pocket-id.log)"
}

start_gateway() {
  local pf="$PID_DIR/gateway.pid"
  if pid_alive_for "$pf" "server/index.js"; then
    echo "Gateway already running (PID $(cat "$pf"))"
    return 0
  fi
  local gw_port="${GATEWAY_PORT:-18081}"
  local gw_host="${GATEWAY_HOST:-127.0.0.1}"
  (
    unset APP_URL PORT HOST ENCRYPTION_KEY STATIC_API_KEY
    export PORT="$gw_port" HOST="$gw_host"
    cd "$BASE_DIR"
    exec node "$BASE_DIR/server/index.js"
  ) > "$LOG_DIR/gateway.log" 2>&1 < /dev/null &
  echo $! > "$pf"
  echo "Started gateway on $gw_host:$gw_port (log: $LOG_DIR/gateway.log)"
}

stop_one() {
  local name="$1"
  local pf="$PID_DIR/$name.pid"
  local marker="$2"
  if pid_alive_for "$pf" "$marker"; then
    local pid
    pid="$(cat "$pf")"
    kill "$pid" 2>/dev/null || true
    for _ in $(seq 1 20); do
      [ -d "/proc/$pid" ] || break
      sleep 0.25
    done
    if [ -d "/proc/$pid" ] && pid_alive_for "$pf" "$marker"; then
      kill -9 "$pid" 2>/dev/null || true
    fi
    echo "Stopped $name (PID $pid)"
  else
    echo "$name is not running"
  fi
  rm -f "$pf"
}

status_one() {
  local name="$1"
  local pf="$PID_DIR/$name.pid"
  local marker="$2"
  if pid_alive_for "$pf" "$marker"; then
    echo "$name: running (PID $(cat "$pf"))"
  else
    echo "$name: stopped"
  fi
}

start_targets() {
  case "$1" in
    all) start_pocket_id; start_gateway ;;
    pocket-id) start_pocket_id ;;
    gateway) start_gateway ;;
    *) echo "Unknown target: $1 (expected all|pocket-id|gateway)" >&2; exit 2 ;;
  esac
}

stop_targets() {
  case "$1" in
    all) stop_one gateway "server/index.js"; stop_one pocket-id "pocket-id/bin/pocket-id" ;;
    gateway) stop_one gateway "server/index.js" ;;
    pocket-id) stop_one pocket-id "pocket-id/bin/pocket-id" ;;
    *) echo "Unknown target: $1 (expected all|pocket-id|gateway)" >&2; exit 2 ;;
  esac
}

CMD="${1:-status}"
TARGET="${2:-all}"

case "$CMD" in
  init) init_conf ;;
  start) start_targets "$TARGET" ;;
  stop) stop_targets "$TARGET" ;;
  restart) stop_targets "$TARGET"; start_targets "$TARGET" ;;
  status)
    status_one pocket-id "pocket-id/bin/pocket-id"
    status_one gateway "server/index.js"
    ;;
  *)
    echo "Unknown command: $CMD" >&2
    exit 2
    ;;
esac
