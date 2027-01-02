#!/usr/bin/env bash
# Sync multi-provider gateway code (server/, web/, gateway-user-service.sh) to cuteboi
# ~/data/taskmaster-alts and restart the user-space gateway on 127.0.0.1:18082.
# Never touches production ~/data/taskmaster or Docker containers on 18081/14111.
#
# Run from repo root on Windows (Git Bash) or any machine with `ssh cuteboi` access:
#   bash scripts/deploy-alts.sh
# Env overrides: ALTS_SSH_HOST (default cuteboi), ALTS_REMOTE_DIR (default /home/fatty/data/taskmaster-alts).

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
HOST="${ALTS_SSH_HOST:-cuteboi}"
REMOTE_DIR="${ALTS_REMOTE_DIR:-/home/fatty/data/taskmaster-alts}"
if [ -z "${SSH_BIN:-}" ]; then
  case "$(uname -s)" in
    MINGW*|MSYS*|CYGWIN*) SSH_BIN="/c/Windows/System32/OpenSSH/ssh.exe" ;;
    *) SSH_BIN="ssh" ;;
  esac
fi
export MSYS_NO_PATHCONV=1

echo "1/3 Preparing $HOST:$REMOTE_DIR ..."
"$SSH_BIN" -o BatchMode=yes "$HOST" "mkdir -p '$REMOTE_DIR/server' '$REMOTE_DIR/web' '$REMOTE_DIR/scripts' '$REMOTE_DIR/run' '$REMOTE_DIR/logs'"

echo "2/3 Uploading server/ and web/ ..."
tar -C "$ROOT" --exclude='__pycache__' -cf - server web | "$SSH_BIN" -o BatchMode=yes "$HOST" "tar -C '$REMOTE_DIR' -xf -"
for f in gateway-user-service.sh setup-zitadel.mjs setup-logto.mjs; do
  if [ -f "$ROOT/scripts/$f" ]; then
    cat "$ROOT/scripts/$f" | "$SSH_BIN" -o BatchMode=yes "$HOST" "cat > '$REMOTE_DIR/scripts/$f'"
  fi
done
"$SSH_BIN" -o BatchMode=yes "$HOST" "chmod +x '$REMOTE_DIR/scripts/gateway-user-service.sh' && sed -i 's/\r$//' '$REMOTE_DIR/scripts/gateway-user-service.sh' '$REMOTE_DIR/scripts/setup-'*.mjs"

echo "3/3 Restarting gateway on 127.0.0.1:18082 ..."
# If systemd owns taskmaster-alts-gateway.service, restart through it (avoid port conflict with unit-managed process).
"$SSH_BIN" -o BatchMode=yes "$HOST" "if systemctl cat taskmaster-alts-gateway.service >/dev/null 2>&1; then if sudo -n systemctl restart taskmaster-alts-gateway.service 2>/dev/null; then echo 'Restarted via systemd (taskmaster-alts-gateway.service).'; else echo 'NOTE: taskmaster-alts-gateway.service is systemd-managed; run: sudo systemctl restart taskmaster-alts-gateway.service'; fi; else TASKMASTER_ALTS_HOME='$REMOTE_DIR' bash '$REMOTE_DIR/scripts/gateway-user-service.sh' restart; fi"
