#!/usr/bin/env bash
# Unprivileged user-space lifecycle for the multi-provider Taskmaster gateway.
# Default target directory: ~/data/taskmaster-alts (port 18082, leaves Docker gateway on 18081 untouched).
# Usage: bash gateway-user-service.sh start|stop|restart|status [project_dir]

set -euo pipefail

ACTION="${1:-status}"
HOME_DIR="$(getent passwd "$(id -un)" | cut -d: -f6)"
PROJECT_DIR="${2:-${TASKMASTER_ALTS_HOME:-$HOME_DIR/data/taskmaster-alts}}"
PID_FILE="$PROJECT_DIR/run/gateway.pid"
LOG_FILE="$PROJECT_DIR/logs/gateway.log"

is_running() {
  [ -f "$PID_FILE" ] || return 1
  local pid
  pid="$(cat "$PID_FILE" 2>/dev/null || true)"
  [ -n "$pid" ] || return 1
  kill -0 "$pid" 2>/dev/null || return 1
  tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null | grep -q "server/index.js"
}

start_gw() {
  mkdir -p "$PROJECT_DIR/run" "$PROJECT_DIR/logs"
  if is_running; then
    echo "Multi-provider gateway already running (PID $(cat "$PID_FILE"))."
    return 0
  fi
  rm -f "$PID_FILE"
  [ -f "$PROJECT_DIR/.env" ] || { echo "ERROR: missing $PROJECT_DIR/.env" >&2; exit 1; }
  (
    cd "$PROJECT_DIR"
    # Read env via node config loader rather than sourcing so special chars in secrets stay intact.
    nohup setsid node server/index.js >> "$LOG_FILE" 2>&1 < /dev/null &
    echo $! > "$PID_FILE"
  )
  for _ in $(seq 1 25); do
    if curl -fsS -m 2 http://127.0.0.1:18082/healthz >/dev/null 2>&1; then
      echo "Multi-provider gateway healthy on 127.0.0.1:18082 (PID $(cat "$PID_FILE"))."
      return 0
    fi
    sleep 1
  done
  echo "ERROR: gateway failed health check; tail of $LOG_FILE:" >&2
  tail -n 40 "$LOG_FILE" >&2 || true
  exit 1
}

stop_gw() {
  if is_running; then
    local pid
    pid="$(cat "$PID_FILE")"
    kill "$pid" 2>/dev/null || true
    for _ in $(seq 1 10); do
      kill -0 "$pid" 2>/dev/null || break
      sleep 1
    done
    kill -9 "$pid" 2>/dev/null || true
  fi
  rm -f "$PID_FILE"
  echo "Multi-provider gateway stopped."
}

case "$ACTION" in
  start) start_gw ;;
  stop) stop_gw ;;
  restart) stop_gw; start_gw ;;
  status)
    if is_running; then
      echo "Multi-provider gateway running (PID $(cat "$PID_FILE"), dir $PROJECT_DIR)."
    else
      echo "Multi-provider gateway not running (dir $PROJECT_DIR)."
      exit 1
    fi
    ;;
  *) echo "Usage: $0 start|stop|restart|status [project_dir]" >&2; exit 2 ;;
esac
