#!/usr/bin/env bash
# Deploy Taskmaster static web page + Caddy reverse proxy route on cuteboi.
# Run ON cuteboi as root (or with sudo):
#   sudo bash deploy-cuteboi.sh <ACCESS_TOKEN> <SOURCE_WEB_DIR>
#
# SOURCE_WEB_DIR defaults to ./web relative to the repo copy.
# Uses Caddy's EXISTING ./data:/data volume mount -> files land in /data/taskmaster inside Caddy,
# so docker-compose.yml is NOT modified and the Caddy container does NOT restart.

set -euo pipefail

TOKEN="${1:-}"
WEB_SRC="${2:-}"
CADDY_DIR="/home/fatty/data/caddy"
WEB_DEST="$CADDY_DIR/data/taskmaster"
CADDYFILE="$CADDY_DIR/Caddyfile"

if [ -z "$TOKEN" ] || [ ${#TOKEN} -lt 16 ]; then
  echo "Usage: sudo bash $0 <ACCESS_TOKEN (>=16 chars)> [WEB_SRC_DIR]" >&2
  exit 1
fi
if [ -z "$WEB_SRC" ]; then
  WEB_SRC="$(cd "$(dirname "$0")/../web" && pwd)"
fi
if [ ! -f "$WEB_SRC/index.html" ]; then
  echo "Cannot find index.html in $WEB_SRC" >&2
  exit 1
fi

echo "1/4 Copying web files to $WEB_DEST ..."
mkdir -p "$WEB_DEST"
cp "$WEB_SRC"/index.html "$WEB_SRC"/styles.css "$WEB_SRC"/app.js "$WEB_SRC"/llm.js "$WEB_SRC"/tools.js "$WEB_DEST"/
chmod 644 "$WEB_DEST"/*.html "$WEB_DEST"/*.css "$WEB_DEST"/*.js

echo "2/4 Backing up and updating Caddyfile ..."
cp -a "$CADDYFILE" "$CADDYFILE.bak.taskmaster.$(date +%s)"

python3 - "$CADDYFILE" "$TOKEN" <<'PYEOF'
import sys

path, token = sys.argv[1], sys.argv[2]
with open(path, encoding="utf-8") as f:
    text = f.read()

start_marker = "  # BEGIN TASKMASTER WEB"
end_marker = "  # END TASKMASTER WEB"
if start_marker in text and end_marker in text:
    s = text.index(start_marker)
    e = text.index(end_marker) + len(end_marker)
    text = text[:s] + text[e:]
    text = text.replace("\n\n\n", "\n\n")

block = f"""{start_marker}
  redir /taskmaster /taskmaster/

  handle /taskmaster/v1/* {{
    uri strip_prefix /taskmaster
    @tmAuth header Authorization "Bearer {token}"
    handle @tmAuth {{
      reverse_proxy http://127.0.0.1:18080 {{
        flush_interval -1
      }}
    }}
    handle {{
      respond 401
    }}
  }}

  handle_path /taskmaster/* {{
    root * /data/taskmaster
    file_server
  }}
{end_marker}
"""

anchor = "  handle {\n    reverse_proxy 127.0.0.1:5230\n  }"
if anchor not in text:
    sys.exit("ERROR: anchor Memos handle block not found; Caddyfile left unchanged")

text = text.replace(anchor, block + "\n" + anchor, 1)
with open(path, "w", encoding="utf-8") as f:
    f.write(text)
print("Caddyfile updated.")
PYEOF

echo "3/4 Validating Caddy config ..."
docker exec caddy caddy validate --config /etc/caddy/Caddyfile

echo "4/4 Reloading Caddy (zero-downtime) ..."
docker exec caddy caddy reload --config /etc/caddy/Caddyfile

echo ""
echo "DONE. Open on your phone (mobile data / outside LAN):"
echo "  https://eating-shits.dynv6.net/taskmaster/"
echo "  In Settings paste this Bearer token: $TOKEN"
