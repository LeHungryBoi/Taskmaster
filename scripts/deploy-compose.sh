#!/usr/bin/env bash
# Migrate ~/data/taskmaster from legacy host-PID processes to Docker Compose supervision.
# Safe order: pull/build images FIRST (old services keep serving on pull/build failure),
# then stop legacy processes, back up data cleanly, verify ports are free, then compose up.
#
# Requires docker group membership (or interactive sudo password) on cuteboi.
# Never deletes or overwrites pocket-id/db data files in place; pocket-id.env on disk
# keeps its host paths so scripts/rollback-docker.sh can restart the legacy binary directly.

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
    echo "Add user to docker group (sudo usermod -aG docker $USER, re-login) or run with sudo." >&2
    exit 1
  fi
fi
"${COMPOSE[@]}" version >/dev/null

for f in docker-compose.yml Dockerfile .env pocket-id/pocket-id.env; do
  [ -f "$f" ] || { echo "ERROR: missing required file $PROJECT_DIR/$f" >&2; exit 1; }
done
chmod 600 pocket-id/pocket-id.env .env

echo "1/5 Pulling Pocket ID image and building gateway image (legacy services still running) ..."
"${COMPOSE[@]}" pull pocket-id
"${COMPOSE[@]}" build taskmaster-gateway

echo "2/5 Stopping legacy host-PID services ..."
if [ -f "$PROJECT_DIR/scripts/pocketid-user-service.sh" ]; then
  bash "$PROJECT_DIR/scripts/pocketid-user-service.sh" stop all || true
fi

echo "3/5 Backing up Pocket ID DB, uploads and env files to backups/<timestamp>-pre-docker/ ..."
STAMP="$(date +%Y%m%d-%H%M%S)"
BACKUP_DIR="$PROJECT_DIR/backups/${STAMP}-pre-docker"
mkdir -p "$BACKUP_DIR"
cp -a "$PROJECT_DIR/pocket-id/db" "$BACKUP_DIR/db"
if [ -d "$PROJECT_DIR/pocket-id/uploads" ]; then
  cp -a "$PROJECT_DIR/pocket-id/uploads" "$BACKUP_DIR/uploads"
fi
cp -a "$PROJECT_DIR/pocket-id/pocket-id.env" "$BACKUP_DIR/pocket-id.env"
cp -a "$PROJECT_DIR/.env" "$BACKUP_DIR/.env"
chmod 600 "$BACKUP_DIR/pocket-id.env" "$BACKUP_DIR/.env"
if [ "$(id -u)" -eq 0 ]; then
  chown -R 1000:1000 "$BACKUP_DIR"
fi
echo "Backup written to $BACKUP_DIR"

port_in_use() {
  local port="$1"
  if command -v ss >/dev/null 2>&1; then
    [ -n "$(ss -H -ltn "sport = :${port}" 2>/dev/null)" ]
  else
    (echo > "/dev/tcp/127.0.0.1/${port}") >/dev/null 2>&1
  fi
}

echo "4/5 Checking ports 14111 and 18081 are free ..."
for port in 14111 18081; do
  for _ in $(seq 1 10); do
    port_in_use "$port" || break
    sleep 1
  done
  if port_in_use "$port"; then
    echo "ERROR: port $port is still in use after stopping legacy services. Containers NOT started." >&2
    ss -ltnp 2>/dev/null | grep -E "[:.]${port}[[:space:]]" >&2 || true
    echo "Identify and stop the process above, then re-run deploy-compose.sh." >&2
    echo "Or restart legacy mode with: bash $PROJECT_DIR/scripts/pocketid-user-service.sh start all" >&2
    exit 1
  fi
done

echo "5/5 Starting Docker Compose services ..."
"${COMPOSE[@]}" up -d

ok=0
for _ in $(seq 1 45); do
  if curl -fsS -m 2 http://127.0.0.1:14111/healthz >/dev/null 2>&1 \
     && curl -fsS -m 2 http://127.0.0.1:18081/healthz >/dev/null 2>&1; then
    if curl -fsS -m 2 http://127.0.0.1:18081/api/auth-config 2>/dev/null | grep -q '"accessMode"'; then
      ok=1
      break
    fi
  fi
  sleep 1
done

if [ "$ok" -ne 1 ]; then
  echo "ERROR: services did not pass loopback health checks within 45s." >&2
  "${COMPOSE[@]}" ps >&2 || true
  "${COMPOSE[@]}" logs --tail=80 >&2 || true
  echo "To roll back to host-PID mode: bash $PROJECT_DIR/scripts/rollback-docker.sh" >&2
  exit 1
fi

"${COMPOSE[@]}" ps
echo "Docker Compose deploy healthy: Pocket ID 127.0.0.1:14111, gateway 127.0.0.1:18081."
echo "Public URLs: https://taskmaster.eating-shits.dynv6.net/ and https://pocketid.eating-shits.dynv6.net/ (Caddy targets unchanged)."
