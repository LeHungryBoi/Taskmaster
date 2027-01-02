#!/usr/bin/env bash
# Reload Caddy on cuteboi using its loopback admin API (127.0.0.1:2019), WITHOUT root or docker socket.
#
# The Caddy container runs `caddy run --config /etc/caddy/Caddyfile --adapter caddyfile` and mounts
# ./data -> /data, so /data/taskmaster-caddy/*.caddy is read directly by the container when it adapts
# the host Caddyfile text via POST /adapt (Caddyfile resolution + `import` glob happen inside the container).
#
# Safety:
#   - Saves previous running JSON config to ~/data/taskmaster/backups/<ts>-caddy-api-before-load/config.json
#   - If /adapt or /load fails, running Caddy keeps its previous configuration (Caddy /load is atomic).
#
# Usage: bash reload-caddy-import.sh

set -euo pipefail

ADMIN="http://127.0.0.1:2019"
HOME_DIR="${HOME:-$(getent passwd "$(id -un)" | cut -d: -f6)}"
CADDYFILE="${CADDYFILE_PATH:-$HOME_DIR/data/caddy/Caddyfile}"
PROJECT_DIR="${TASKMASTER_HOME:-$HOME_DIR/data/taskmaster}"

[ -r "$CADDYFILE" ] || { echo "ERROR: Caddyfile not readable: $CADDYFILE" >&2; exit 1; }

STAMP="$(date +%Y%m%d-%H%M%S)-caddy-api-before-load"
BK_DIR="$PROJECT_DIR/backups/$STAMP"
mkdir -p "$BK_DIR"
curl -fsS -m 10 "$ADMIN/config/" -o "$BK_DIR/config.json"

TMP_JSON="$(mktemp)"
TMP_CFG="$(mktemp)"
trap 'rm -f "$TMP_JSON" "$TMP_CFG"' EXIT

HTTP_CODE="$(curl -sS -m 20 -o "$TMP_JSON" -w '%{http_code}' \
  -X POST "$ADMIN/adapt?adapter=caddyfile" \
  -H 'Content-Type: text/caddyfile' \
  --data-binary "@$CADDYFILE")"
if [ "$HTTP_CODE" != "200" ]; then
  echo "ERROR: Caddyfile adapt failed (HTTP $HTTP_CODE). Running Caddy config left untouched:" >&2
  head -c 800 "$TMP_JSON" >&2; echo >&2
  exit 1
fi

# /adapt wraps the config as {"warnings": [...], "result": {...}}; /load expects bare JSON config.
python3 - "$TMP_JSON" "$TMP_CFG" <<'PY'
import json, sys
with open(sys.argv[1], encoding="utf-8") as f:
    d = json.load(f)
for w in (d.get("warnings") or [])[:10]:
    print("adapt warning:", w.get("message", str(w)), file=sys.stderr)
cfg = d.get("result", d) if isinstance(d, dict) else d
if not isinstance(cfg, dict) or "apps" not in cfg:
    raise SystemExit("adapt result missing expected 'apps' config root")
with open(sys.argv[2], "w", encoding="utf-8") as f:
    json.dump(cfg, f)
PY

LOAD_CODE="$(curl -sS -m 30 -o "$BK_DIR/load-response.txt" -w '%{http_code}' \
  -X POST "$ADMIN/load" \
  -H 'Content-Type: application/json' \
  --data-binary "@$TMP_CFG")"
if [ "$LOAD_CODE" != "200" ]; then
  echo "ERROR: Caddy /load rejected config (HTTP $LOAD_CODE). Previous running config kept." >&2
  head -c 800 "$BK_DIR/load-response.txt" >&2; echo >&2
  exit 1
fi

rm -rf "$BK_DIR/load-response.txt"
echo "Caddy reloaded successfully via admin API (backup of previous config: $BK_DIR/config.json)."
