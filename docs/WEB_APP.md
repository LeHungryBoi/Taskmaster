# Taskmaster Web App

A dependency-free static chat web app in `web/` that talks to LM Studio's OpenAI-compatible API and executes tools (dice rolling) in the browser. It is served by Caddy on `cuteboi` at `https://eating-shits.dynv6.net/taskmaster/` and reaches LM Studio on the Windows GPU box through the outbound SSH reverse tunnel (`docs/NETWORKING.md`).

## Files

| File | Responsibility |
|------|----------------|
| `web/index.html` | Page shell: header + status pill, chat feed, quick-roll chips, composer, settings `<dialog>` |
| `web/styles.css` | Subtle Skeuomorphic styling per root `design.md` (Soft Cream surfaces + Deep Sea Blue accent, recessed separators) |
| `web/tools.js` | Pure logic: `TOOL_SPECS` (OpenAI JSON Schema for `roll_dice`), `executeTool(name, rawArgs, rng)` (validates/clamps, computes rolls/sum/average in JS), `SYSTEM_PROMPT` |
| `web/llm.js` | Pure logic: `runChatTurn()` (multi-turn `tool_calls` ↔ `role:"tool"` loop against `<baseUrl>/chat/completions`, max 4 tool rounds, `tool_choice:"none"` safety pass on budget exhaustion) and `checkBackend()` |
| `web/app.js` | DOM/UI only: message & dice-card rendering, `localStorage` persistence, settings dialog, quick chips, `#token=` first-load handling |
| `web/package.json` | `{"type":"module"}` so Node tests can import the exact browser ES modules |

UI logic and tool/LLM logic are kept in separate modules per `AGENTS.md`. No build step, no external CDN scripts — works entirely behind cuteboi's HTTPS origin.

## Tool loop contract (same as `docs/TOOLS.md`)

1. Browser sends `model: "granite-tiny"`, `messages` (prefixed with `SYSTEM_PROMPT`), and `tools` to `./v1/chat/completions` relative to the page URL (so at `/taskmaster/` it calls `/taskmaster/v1/chat/completions`).
2. On `tool_calls`, assistant message is appended verbatim, each call is executed locally by `executeTool` (unknown tool or bad JSON returns an `error` object rather than throwing), and `role: "tool"` messages with matching `tool_call_id` are appended.
3. Loops until the model returns plain text (max 4 tool rounds).
4. Tool cards render each die as a tile plus `sum` and `average` from the JS-computed result.

## Token flow (nothing secret in git)

- Caddy enforces `Authorization: Bearer <token>` on `/taskmaster/v1/*`. LM Studio itself is on loopback and behind the tunnel, never directly exposed.
- In the web UI, Settings stores the token in browser `localStorage` (`taskmaster.cfg.v1`).
- Opening `https://eating-shits.dynv6.net/taskmaster/#token=<token>` once saves the token to `localStorage` and immediately scrubs the hash from the address bar via `history.replaceState`. URL fragments (`#...`) are never sent in HTTP requests, so the token never appears in Caddy access logs or `Referer` headers (legacy `?token=` links are also accepted and scrubbed on arrival, but QR codes only use `#token=`). A QR code encoding this URL lets a phone user onboard by scanning instead of typing the token.

## Local verification

1. Run LM Studio on `127.0.0.1:1234` with `granite-tiny` loaded (`docs/LLM_BACKEND.md`).
2. Unit + integration test of the browser's real `tools.js` and `llm.js` in Node (Python/Node only, no browser needed):
   ```bash
   node scripts/test_web_tools.mjs http://127.0.0.1:1234/v1
   ```
3. Run `scripts/dev_web_server.py` (mimics Caddy: serves `web/` at `/taskmaster/` and proxies `/taskmaster/v1/*` with Bearer check `TASKMASTER_DEV_TOKEN`, default `test-token`):
   ```bash
   python scripts/dev_web_server.py
   ```
4. Headless Chrome end-to-end test (`scripts/e2e_web_chrome.mjs`) opens the page, verifies `在线` status, clicks the 10-dice chip, waits for 10 dice tiles + final answer, sends a normal chat message, and writes a screenshot. All of these have been run and passed.

## Deployment to cuteboi (requires one `sudo` run on cuteboi)

1. On cuteboi, stage `web/` and `scripts/deploy-cuteboi.sh` (e.g. in `/home/fatty/taskmaster-web/`).
2. Run:
   ```bash
   sudo bash /home/fatty/taskmaster-web/scripts/deploy-cuteboi.sh '<ACCESS_TOKEN>' /home/fatty/taskmaster-web/web
   ```
3. The script copies static files into `/home/fatty/data/caddy/data/taskmaster/`, backs up `Caddyfile`, inserts idempotent `# BEGIN TASKMASTER WEB` … `# END TASKMASTER WEB` blocks, runs `docker exec caddy caddy validate`, and runs `caddy reload` (no container restart, Memos stays up).

## Windows tunnel auto-start

- Registered as current-user Scheduled Task `TaskmasterReverseTunnel` (`scripts/taskmaster-tunnel.ps1`).
- Reinstall / remove:
  ```powershell
  powershell -ExecutionPolicy Bypass -File scripts\taskmaster-tunnel.ps1 -InstallStartup
  powershell -ExecutionPolicy Bypass -File scripts\taskmaster-tunnel.ps1 -UninstallStartup
  ```
