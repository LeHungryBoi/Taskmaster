#!/usr/bin/env bash
# Roll back from Docker Compose containers to legacy user-space host-PID processes.
# Stops/removes containers ONLY (never -v, never touches bind-mounted data), then starts
# pocketid-user-service.sh which reads the original host paths in pocket-id/pocket-id.env and .env.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="${TASKMASTER_HOME:-$(cd "$SCRIPT_DIR/.." && pwd)}"
cd "$PROJECT_DIR"

COMPOSE=(docker compose)
if ! docker info >/dev/null 2>&1; then
  if command -v sudo >/dev/null 2>&1; then
    COMPOSE=(sudo docker compose)
  else
    echo "ERROR: cannot talk to Docker daemon as $(id -un) and sudo is unavailable." >&2
    exit 1
  fi
fi

echo "Stopping Taskmaster/Pocket ID compose containers ..."
if [ -f "$PROJECT_DIR/docker-compose.yml" ]; then
  "${COMPOSE[@]}" down
fi

echo "Starting legacy user-space Pocket ID + gateway processes ..."
# If rollback is run under sudo, drop privileges back to the project owner so legacy
# processes and SQLite WAL files never become root-owned.
if [ "$(id -u)" -eq 0 ] && command -v runuser >/dev/null 2>&1; then
  OWNER_USER="$(stat -c '%U' "$PROJECT_DIR")"
  runuser -u "$OWNER_USER" -- env TASKMASTER_HOME="$PROJECT_DIR" \
    bash "$PROJECT_DIR/scripts/pocketid-user-service.sh" start all
else
  bash "$PROJECT_DIR/scripts/pocketid-user-service.sh" start all
fi

for _ in $(seq 1 30); do
  if curl -fsS -m 2 http://127.0.0.1:14111/healthz >/dev/null 2>&1 \
     && curl -fsS -m 2 http://127.0.0.1:18081/healthz >/dev/null 2>&1; then
    bash "$PROJECT_DIR/scripts/pocketid-user-service.sh" status
    echo "Rollback to host-PID mode healthy (127.0.0.1:14111 and 127.0.0.1:18081)."
    exit 0
  fi
  sleep 1
done

echo "ERROR: legacy services failed health checks; check $PROJECT_DIR/logs/*.log" >&2
exit 1
