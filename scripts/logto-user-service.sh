#!/usr/bin/env bash
# Unprivileged (rootless) service manager for Logto v1.47 + PostgreSQL 17 on cuteboi.
# Everything lives under LOGTO_HOME (default ~/data/logto):
#   pg/         PostgreSQL data directory
#   pgsql-root/ Unpacked Debian postgresql-17 binaries and libraries
#   app/        Extracted official logto.tar.gz release
#   data/       logto.env (0600 secrets) and admin-credentials.txt (0600)
#   run/        PID files and Postgres unix socket
#   logs/       pg.log and logto.log
# No sudo, no systemd, no Docker, no Caddy/firewall changes.

set -euo pipefail

BASE_DIR="${LOGTO_HOME:-$HOME/data/logto}"
PID_DIR="$BASE_DIR/run"
LOG_DIR="$BASE_DIR/logs"
PG_ROOT="$BASE_DIR/pgsql-root"
PG_BIN="$PG_ROOT/usr/lib/postgresql/17/bin"
PG_SHARE="$PG_ROOT/usr/share/postgresql/17"
PG_DATA="$BASE_DIR/pg"
PG_PORT="${LOGTO_PG_PORT:-15433}"
PG_LIB_DIR="$PG_ROOT/usr/lib/x86_64-linux-gnu:$PG_ROOT/lib/x86_64-linux-gnu"
APP_DIR="$BASE_DIR/app"
ENV_FILE="$BASE_DIR/data/logto.env"

mkdir -p "$PID_DIR" "$LOG_DIR"
chmod 700 "$BASE_DIR/data" 2>/dev/null || true

pg_env() {
  export LD_LIBRARY_PATH="$PG_LIB_DIR${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
}

pid_alive_for() {
  local pid_file="$1" marker="$2"
  [ -f "$pid_file" ] || return 1
  local pid
  pid="$(tr -d '[:space:]' < "$pid_file")"
  [[ "$pid" =~ ^[0-9]+$ ]] || return 1
  [ -d "/proc/$pid" ] || return 1
  # Require /proc/<pid>/cmdline to match this deployment's unique path/argument marker.
  if [ -r "/proc/$pid/cmdline" ] && ! tr '\0' ' ' < "/proc/$pid/cmdline" | grep -Fq -- "$marker"; then
    return 1
  fi
  return 0
}

ensure_pg_config() {
  if [ ! -f "$ENV_FILE" ]; then
    echo "Missing $ENV_FILE (expected DB_URL and PGPASSWORD)" >&2
    exit 1
  fi
  chmod 600 "$ENV_FILE"
}

start_pg() {
  ensure_pg_config
  local pf="$PID_DIR/pg.pid"
  if pid_alive_for "$pf" "$PG_DATA"; then
    echo "pg already running (PID $(cat "$pf"))"
    return 0
  fi
  if pg_isready_quiet; then
    echo "pg port $PG_PORT already responding (adopting postmaster.pid)"
    local postmaster_pid
    postmaster_pid="$(head -n 1 "$PG_DATA/postmaster.pid" 2>/dev/null | tr -d '[:space:]')" || true
    if [[ "${postmaster_pid:-}" =~ ^[0-9]+$ ]]; then
      echo "$postmaster_pid" > "$pf"
    fi
    return 0
  fi
  pg_env
  local socket_dir="$BASE_DIR/run"
  rm -f "$PG_DATA/postmaster.pid"
  echo "Starting PostgreSQL on 127.0.0.1:$PG_PORT..."
  "$PG_BIN/pg_ctl" -D "$PG_DATA" -l "$LOG_DIR/pg.log" \
    -o "-c listen_addresses=127.0.0.1 -p $PG_PORT -k $socket_dir" -w -t 30 start
  local pid
  pid="$(head -n 1 "$PG_DATA/postmaster.pid" | tr -d '[:space:]')"
  echo "$pid" > "$pf"
}

pg_isready_quiet() {
  pg_env
  "$PG_BIN/pg_isready" -h 127.0.0.1 -p "$PG_PORT" -q >/dev/null 2>&1
}

start_core() {
  ensure_pg_config
  # Core requires PostgreSQL to be up first.
  start_pg >/dev/null || true
  local pf="$PID_DIR/core.pid"
  if pid_alive_for "$pf" "$APP_DIR/packages/core"; then
    echo "core already running (PID $(cat "$pf"))"
    return 0
  fi
  [ -f "$APP_DIR/package.json" ] || { echo "Missing Logto app in $APP_DIR" >&2; exit 1; }

  (
    set -a
    . "$ENV_FILE"
    set +a
    export DB_URL
    export PORT="${PORT:-13101}"
    export ADMIN_PORT="${ADMIN_PORT:-13102}"
    export NODE_ENV=production
    export TRUST_PROXY_HEADER="${TRUST_PROXY_HEADER:-1}"
    export ENDPOINT="${ENDPOINT:-https://logto.eating-shits.dynv6.net}"
    export ADMIN_ENDPOINT="${ADMIN_ENDPOINT:-https://logto-admin.eating-shits.dynv6.net}"
    export NO_PROXY=127.0.0.1,localhost
    export no_proxy=127.0.0.1,localhost
    unset HTTP_PROXY HTTPS_PROXY http_proxy https_proxy
    cd "$APP_DIR/packages/core"
    # Pass absolute package path so /proc/<pid>/cmdline carries a verifiable marker.
    exec node "$APP_DIR/packages/core" >> "$LOG_DIR/logto.log" 2>&1
  ) < /dev/null &
  local pid=$!
  echo "$pid" > "$pf"
  # Verify process survives initial startup (bind/migration errors show up quickly).
  sleep 2
  if ! pid_alive_for "$pf" "$APP_DIR/packages/core" && ! kill -0 "$pid" 2>/dev/null; then
    echo "core exited immediately; see $LOG_DIR/logto.log" >&2
    tail -n 30 "$LOG_DIR/logto.log" >&2 || true
    rm -f "$pf"
    exit 1
  fi
  echo "Started Logto core (PID $pid, ports 13101/13102, log: $LOG_DIR/logto.log)"
}

stop_one() {
  local name="$1" marker="$2"
  local pf="$PID_DIR/$name.pid"
  if pid_alive_for "$pf" "$marker"; then
    local pid
    pid="$(cat "$pf")"
    kill "$pid" 2>/dev/null || true
    for _ in $(seq 1 40); do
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

stop_pg() {
  local pf="$PID_DIR/pg.pid"
  if pid_alive_for "$pf" "$PG_DATA"; then
    pg_env
    "$PG_BIN/pg_ctl" -D "$PG_DATA" -m fast -w -t 20 stop || stop_one pg "$PG_DATA"
    echo "Stopped pg"
  else
    echo "pg is not running"
  fi
  rm -f "$pf"
}

status_one() {
  local name="$1" marker="$2"
  local pf="$PID_DIR/$name.pid"
  if pid_alive_for "$pf" "$marker"; then
    echo "$name: running (PID $(cat "$pf"))"
  else
    echo "$name: stopped"
  fi
}

CMD="${1:-status}"
TARGET="${2:-all}"

case "$CMD" in
  start)
    case "$TARGET" in
      all) start_pg; start_core ;;
      pg) start_pg ;;
      core) start_core ;;
      *) echo "Unknown target: $TARGET (expected all|pg|core)" >&2; exit 2 ;;
    esac
    ;;
  stop)
    case "$TARGET" in
      all) stop_one core "$APP_DIR/packages/core"; stop_pg ;;
      pg) stop_pg ;;
      core) stop_one core "$APP_DIR/packages/core" ;;
      *) echo "Unknown target: $TARGET (expected all|pg|core)" >&2; exit 2 ;;
    esac
    ;;
  restart)
    case "$TARGET" in
      all)
        stop_one core "$APP_DIR/packages/core"; stop_pg
        start_pg; start_core
        ;;
      pg)
        stop_pg; start_pg
        ;;
      core)
        stop_one core "$APP_DIR/packages/core"; start_core
        ;;
      *) echo "Unknown target: $TARGET (expected all|pg|core)" >&2; exit 2 ;;
    esac
    ;;
  status)
    if [ "$TARGET" != "all" ] && [ "$TARGET" != "pg" ] && [ "$TARGET" != "core" ]; then
      echo "Unknown target: $TARGET (expected all|pg|core)" >&2
      exit 2
    fi
    if [ "$TARGET" = "all" ] || [ "$TARGET" = "pg" ]; then status_one pg "$PG_DATA"; fi
    if [ "$TARGET" = "all" ] || [ "$TARGET" = "core" ]; then status_one core "$APP_DIR/packages/core"; fi
    ;;
  *)
    echo "Usage: $0 {start|stop|restart|status} [all|pg|core]" >&2
    exit 2
    ;;
esac
