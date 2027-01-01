#!/usr/bin/env bash
# Restore a previously backed-up Caddyfile for Taskmaster on cuteboi and optionally stop user services.
#
# Usage:
#   sudo bash rollback-caddy-pocketid.sh [backup_Caddyfile_path] [--stop-services]
#     - With no backup path argument, uses the last backup recorded by deploy-cuteboi.sh
#       (~/data/taskmaster/run/last-caddy-backup).
#     - Restores ONLY the Caddyfile and reloads Caddy (never restarts containers, never touches nftables).
#     - --stop-services also stops the user-space Pocket ID + gateway processes under ~/data/taskmaster.

set -euo pipefail

BACKUP_ARG=""
STOP_SERVICES=0
for arg in "$@"; do
  case "$arg" in
    --stop-services) STOP_SERVICES=1 ;;
    -*) echo "Unknown flag: $arg" >&2; exit 2 ;;
    *) BACKUP_ARG="$arg" ;;
  esac
done

if [ "$(id -u)" -ne 0 ] && [ "$STOP_SERVICES" = "0" ]; then
  echo "Run with sudo (needed to write Caddyfile and reload caddy container)." >&2
  exit 1
fi

RUN_USER="${SUDO_USER:-${TASKMASTER_USER:-fatty}}"
if [ -z "$RUN_USER" ] || [ "$RUN_USER" = "root" ]; then
  RUN_USER="fatty"
fi
HOME_DIR="$(getent passwd "$RUN_USER" | cut -d: -f6)"
PROJECT_DIR="${TASKMASTER_HOME:-$HOME_DIR/data/taskmaster}"
CADDYFILE="$HOME_DIR/data/caddy/Caddyfile"

if [ -z "$BACKUP_ARG" ] && [ -f "$PROJECT_DIR/run/last-caddy-backup" ]; then
  BACKUP_ARG="$(cat "$PROJECT_DIR/run/last-caddy-backup")"
fi

if [ "$STOP_SERVICES" = "1" ]; then
  if [ "$(id -u)" -eq 0 ]; then
    runuser -u "$RUN_USER" -- bash "$PROJECT_DIR/scripts/pocketid-user-service.sh" stop all || true
  else
    bash "$PROJECT_DIR/scripts/pocketid-user-service.sh" stop all || true
  fi
fi

if [ -n "$BACKUP_ARG" ]; then
  if [ ! -f "$BACKUP_ARG" ]; then
    echo "ERROR: backup Caddyfile not found: $BACKUP_ARG" >&2
    exit 1
  fi
  cp -a "$CADDYFILE" "$PROJECT_DIR/run/Caddyfile.pre-rollback.$(date +%s)" 2>/dev/null || true
  cp -a "$BACKUP_ARG" "$CADDYFILE"
  echo "Restored Caddyfile from: $BACKUP_ARG"
  docker exec caddy caddy validate --config /etc/caddy/Caddyfile
  docker exec caddy caddy reload --config /etc/caddy/Caddyfile
  echo "Caddy reloaded with restored configuration."
else
  echo "No Caddy backup found to restore (nothing changed in Caddy)."
fi
