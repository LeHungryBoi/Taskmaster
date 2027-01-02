#!/usr/bin/env bash
# Roll back Taskmaster's Caddy routes without touching Memos config.
#
# Default rollback (no root required once /home/fatty/data/caddy/data/taskmaster-caddy is owned by fatty):
#   moves taskmaster.caddy out of the `*.caddy` glob (renames to taskmaster.caddy.disabled.<timestamp>)
#   and reloads Caddy through scripts/reload-caddy-import.sh (admin API /adapt + /load).
#
# Options:
#   --remove-import-line     Also remove the single `import /data/taskmaster-caddy/*.caddy` line from Caddyfile
#                            (requires root/sudo for Caddyfile write, or run under sudo).
#   --stop-services          Also stop Compose containers (if any) and user-space Pocket ID + gateway processes.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
HOME_DIR="${HOME:-$(getent passwd "$(id -un)" | cut -d: -f6)}"
PROJECT_DIR="${TASKMASTER_HOME:-$HOME_DIR/data/taskmaster}"
CADDYFILE="$HOME_DIR/data/caddy/Caddyfile"
IMPORT_DIR="${TASKMASTER_CADDY_DIR:-$HOME_DIR/data/caddy/data/taskmaster-caddy}"
REMOVE_IMPORT=0
STOP_SERVICES=0

for arg in "$@"; do
  case "$arg" in
    --remove-import-line) REMOVE_IMPORT=1 ;;
    --stop-services) STOP_SERVICES=1 ;;
    *) echo "Unknown argument: $arg" >&2; exit 2 ;;
  esac
done

shopt -s nullglob
for f in "$IMPORT_DIR"/*.caddy; do
  dest="$f.disabled.$(date +%s)"
  mv "$f" "$dest"
  echo "Disabled: $f -> $dest"
done
shopt -u nullglob

if [ "$REMOVE_IMPORT" = "1" ]; then
  if [ ! -w "$CADDYFILE" ] && [ "$(id -u)" -ne 0 ]; then
    echo "ERROR: $CADDYFILE is not writable by current user; run with sudo to remove the import line." >&2
    exit 1
  fi
  cp -a "$CADDYFILE" "$PROJECT_DIR/run/Caddyfile.pre-remove-import.$(date +%s)" 2>/dev/null || true
  sed -i '\|^[[:space:]]*import /data/taskmaster-caddy/\*\.caddy[[:space:]]*$|d' "$CADDYFILE"
  echo "Removed import line from $CADDYFILE"
fi

bash "$SCRIPT_DIR/reload-caddy-import.sh"

if [ "$STOP_SERVICES" = "1" ]; then
  if [ -f "$PROJECT_DIR/docker-compose.yml" ] && command -v docker >/dev/null 2>&1; then
    docker compose -f "$PROJECT_DIR/docker-compose.yml" down 2>/dev/null \
      || sudo docker compose -f "$PROJECT_DIR/docker-compose.yml" down 2>/dev/null \
      || true
  fi
  bash "$PROJECT_DIR/scripts/pocketid-user-service.sh" stop all || true
fi
