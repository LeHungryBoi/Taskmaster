# Taskmaster Web App

Static chat web app in `web/` (zero build step, ES modules, no external CDN scripts). It logs users in with **Pocket ID passkeys** (OIDC Authorization Code + PKCE public client) and talks through the authenticated gateway in `server/` to LM Studio's OpenAI-compatible API. Tools (`roll_dice`) execute locally in browser JavaScript.

Full Pocket ID setup, provisioning, and Caddy cutover/rollback steps: [`docs/POCKET_ID.md`](POCKET_ID.md).

## Files

| File | Responsibility |
|------|----------------|
| `web/index.html` | Full-screen `#login-screen` gate (visible by default) + `#app-shell` (hidden by default: header/status pill/logout/settings, chat feed, chips, composer) + settings `<dialog>` |
| `web/styles.css` | Subtle Skeuomorphic styling per root `design.md` |
| `web/auth.js` | Pure OIDC PKCE logic (no DOM/storage side effects): S256 `code_challenge`, random verifier/state, authorize URL, code exchange, refresh-token rotation, revoke, base64url/UTF-8 ID-token claim decode |
| `web/tools.js` | Pure logic: `TOOL_SPECS` (JSON Schema for `roll_dice`), `executeTool(name, rawArgs, rng)`, `SYSTEM_PROMPT` |
| `web/llm.js` | Pure logic: `runChatTurn()` (multi-turn `tool_calls` ↔ `role:"tool"` loop, max 4 tool rounds, `tool_choice:"none"` budget-exhaustion pass) and `checkBackend()` |
| `web/app.js` | UI layer: DOM rendering, `localStorage` session/history, settings dialog, OAuth redirect + `state` validation on callback, proactive & 401-retry token refresh, logout revoke |
| `server/` | Node 20 zero-dependency gateway: verifies Pocket ID access tokens via JWKS, injects `LMSTUDIO_API_KEY` server-side on allowed `/v1/*` calls, serves `web/` and `/api/auth-config` |
| `scripts/setup-pocket-id.mjs` | Idempotent REST API provisioning of group/user/public PKCE client + `allowUserSignups=disabled` + one-time login link + `.env` update |
| `scripts/pocketid-user-service.sh` | Non-root process manager inside `~/data/taskmaster` (no systemd, no Docker) |
| `scripts/deploy-cuteboi.sh` | `--user` non-root sync/restart; root mode adds backed-up Caddy cutover (`/taskmaster` block + Pocket ID site block with local-only registration ACL) with validation & auto-rollback |
| `scripts/update-caddyfile.py` | Pure/idempotent Caddyfile block merger used by `deploy-cuteboi.sh` (preserves `/auth/admin` and Memos routes) |

UI logic and pure OIDC/LLM/tool logic stay in separate modules per `AGENTS.md`.

## Tool loop contract (same as `docs/TOOLS.md`)

1. Browser sends `model: "granite-tiny"`, `messages` (prefixed with `SYSTEM_PROMPT`), and `tools` to `./v1/chat/completions` relative to the page URL (at `/taskmaster/` it calls `/taskmaster/v1/chat/completions`, forwarded by Caddy to gateway, then to LM Studio).
2. On `tool_calls`, assistant message is appended verbatim, each call is executed by `executeTool` (unknown tool or bad JSON returns an `error` object rather than throwing), and `role: "tool"` messages with matching `tool_call_id` are appended.
3. Loops until the model returns plain text (max 4 tool rounds, then a `tool_choice:"none"` final pass).
4. Tool cards render each die as a tile plus `sum` and `average` computed in JS.

## Login & session flow (replaces static Bearer token + QR pairing)

- The old manual Bearer-token input in Settings, `#token=` fragment login, and pairing QR scripts are superseded. `pair.mjs` / `qr.mjs` remain in the repo as legacy helpers only; `deploy-cuteboi.sh` no longer generates tokens or QRs or writes static-file Caddy routes (which would bypass gateway auth).
- **Login-only gate (unauthenticated users never see the app UI):** static HTML ships `#login-screen` visible and `#app-shell` with `hidden`, so nothing of the chat UI renders even before JS runs. While `session` is null, `updateAuthUi()` also clears `#chat` DOM, closes `#settings-dialog` if open, and leaves only the centered login card. After login (or passkey redirect callback + token exchange) it hides `#login-screen` and renders chat into `#app-shell`. Logout (or unrecoverable token refresh / session loss) immediately restores the login-only screen. Unauthenticated sessions send zero `/v1/*` requests (CrowdSec safety).
- Session tokens are stored in `localStorage` key `taskmaster.oidc.v1`; pending PKCE verifier/state are in `sessionStorage` key `taskmaster.pkce.v1` and scrubbed from the URL with `history.replaceState` immediately on return (`?code=...&state=...`).
- Settings dialog shows the current Pocket ID account name, lets you override API base URL and model identifier, and has a "测试连接" button (3s cooldown, uses the logged-in session token).

## Verification (all run and passing)

1. Offline unit + gateway integration tests (Node 20+; no LM Studio needed):
   ```bash
   node scripts/test_jwt_verifier.mjs
   node scripts/test_web_auth.mjs
   node scripts/test_gateway.mjs
   python3 scripts/test_caddy_acl.py   # Windows 本地也可用 python（需 Git Bash 在 PATH）
   ```
2. Browser `tools.js` + `llm.js` live integration test against LM Studio (pass API key via env, not CLI args):
   ```bash
   LMSTUDIO_API_KEY=... node scripts/test_web_tools.mjs http://127.0.0.1:1234/v1
   ```
3. Full passkey E2E with real WebAuthn assertions (Chrome headless CDP virtual authenticator, ephemeral Pocket ID user auto-cleaned at end):
   - Run `setup-pocket-id.mjs` with matching callback URL for gateway URL.
   - Start gateway (`node server/index.js`) with `.env` (`POCKET_ID_ISSUER`, `POCKET_ID_CLIENT_ID`, `LMSTUDIO_BASE_URL`, `LMSTUDIO_API_KEY`).
   - Create a gitignored JSON file `{ "pocketIdOrigin": "...", "appUrl": "http://localhost:<port>/", "adminApiKey": "<STATIC_API_KEY>", "groupName": "taskmaster-users" }` (or pass `"oneTimeToken": "<code>"` without `adminApiKey` for a specific user).
   - Run `node scripts/e2e_pocketid_chrome.mjs <config.json> <outScreenshot.png>`: registers a passkey via `/webauthn/register/finish`, clears cookies, asserts ONLY `#login-screen` is laid out (input/settings invisible, `#chat` empty, settings dialog closed, zero `/v1/` requests), clicks login, authenticates with passkey, asserts `#app-shell` becomes visible with `在线` status, rolls 10 dice via real model, saves the post-login screenshot plus `<outScreenshot>-login.png` (login-only screenshot), then logs out and asserts return to the login-only screen.
4. Legacy scripts: `scripts/dev_web_server.py` and `scripts/e2e_web_chrome.mjs` belong to the old static-token mode and are not used by the Pocket ID deployment.

## Deployment to cuteboi

- **User-only (no root, touches nothing outside `~/data/taskmaster/`):**
  ```bash
  bash ~/data/taskmaster/scripts/deploy-cuteboi.sh --user
  ```
  Syncs `web/`, `server/`, `scripts/` and restarts Pocket ID + gateway as the current user on loopback (`127.0.0.1:14111` and `127.0.0.1:18081`). Access from Windows via SSH local port-forward (see `docs/POCKET_ID.md` §5).

- **Public Caddy cutover (`/taskmaster/` → gateway, requires sudo):**
  ```bash
  sudo bash ~/data/taskmaster/scripts/deploy-cuteboi.sh
  sudo bash ~/data/taskmaster/scripts/rollback-caddy-pocketid.sh --stop-services   # rollback
  ```
  Root mode still runs services as the non-root user (`runuser`), copies into `~/data/taskmaster/web/` and `server/` (never relies on `file_server`), backs up Caddyfile into `~/data/taskmaster/backups/<timestamp>-caddy-taskmaster-deploy/`, and runs `update-caddyfile.py` to idempotently replace two blocks: `# BEGIN TASKMASTER WEB` inside `eating-shits.dynv6.net`, and top-level `# BEGIN POCKETID SITE` (`POCKET_ID_DOMAIN`, default `pocketid.eating-shits.dynv6.net`) which reverse-proxies Pocket ID with LAN-only passkey registration/admin ACL (same `remote_ip` ranges as `/auth/admin`). It validates + reloads Caddy and restores the backup automatically on any failure.
