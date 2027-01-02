# Taskmaster Web App

Static chat web app in `web/` (zero build step, ES modules, no external CDN scripts). It logs users in with **Pocket ID passkeys** (OIDC Authorization Code + PKCE public client) and talks through the authenticated gateway in `server/` to LM Studio's OpenAI-compatible API. Tools (`roll_dice`) execute locally in browser JavaScript.

Full Pocket ID setup, provisioning, and Caddy cutover/rollback steps: [`docs/POCKET_ID.md`](POCKET_ID.md).

## Files

| File | Responsibility |
|------|----------------|
| `web/index.html` | Full-screen `#login-screen` gate (visible by default, with Local/Public badge and local-only Register group) + `#app-shell` (hidden by default: header with badge/status pill/logout/settings, chat feed, chips, composer) + settings `<dialog>` |
| `web/styles.css` | Subtle Skeuomorphic styling per root `design.md` |
| `web/auth.js` | Pure OIDC PKCE logic (no DOM/storage side effects): S256 `code_challenge`, random verifier/state, authorize URL, code exchange, refresh-token rotation, revoke, base64url/UTF-8 ID-token claim decode |
| `web/tools.js` | Pure logic: `TOOL_SPECS` (JSON Schema for `roll_dice`), `executeTool(name, rawArgs, rng)`, `SYSTEM_PROMPT` |
| `web/llm.js` | Pure logic: `runChatTurn()` (multi-turn `tool_calls` ↔ `role:"tool"` loop, max 4 tool rounds, `tool_choice:"none"` budget-exhaustion pass) and `checkBackend()` |
| `web/app.js` | UI layer: DOM rendering, `localStorage` session/history, settings dialog, proactive & 401-retry token refresh, wiring to auth flow controller |
| `web/login-flow.js` | Browser auth-flow controller: `/api/auth-config` fetch, OIDC PKCE redirect + `state` validation on callback, local Register new-tab handler, logout revoke |
| `web/access-ui.js` | Pure Local/Public badge view-model (`本地访问 · Local` / `公网访问 · Public`) and local registration request helper (origin-checked `registerUrl`) |
| `server/` | Node 20 zero-dependency gateway: verifies Pocket ID access tokens via JWKS, injects `LMSTUDIO_API_KEY` server-side on allowed `/v1/*` calls, serves `web/`, `/api/auth-config` (with `accessMode`/`allowRegistration`), and local-only `POST /api/register-local` |
| `scripts/setup-pocket-id.mjs` | Idempotent REST API provisioning of group/user/public PKCE client + `allowUserSignups=disabled` + one-time login link + `.env` update |
| `docker-compose.yml`, `Dockerfile`, `.dockerignore` | Two-service Compose deployment (`pocket-id` + `taskmaster-gateway`, `network_mode: host`, `restart: unless-stopped`, uid `1000:1000`, ro-mounted `.env` and `pocket-id.env`); `libnss-mdns` in gateway image for `8G.local` |
| `scripts/deploy-compose.sh` / `scripts/rollback-docker.sh` | Compose migration (pull/build first, stop legacy, clean DB backup, port check, `up -d` + health verify) and rollback to host-PID mode |
| `scripts/pocketid-user-service.sh` | Legacy/rollback non-root PID process manager inside `~/data/taskmaster` (never run alongside Compose containers) |
| `caddy/taskmaster.caddy` | Standalone Caddy sites (`taskmaster.*` → gateway, `pocketid.*` → Pocket ID with LAN-only registration ACL), imported via one top-level line in main Caddyfile |
| `scripts/deploy-cuteboi.sh` | Legacy user-space PID code sync + restart (also syncs Compose files and skips PID restart if Compose containers are running); syncs `taskmaster.caddy` if import dir is writable |
| `scripts/reload-caddy-import.sh` | Non-root Caddy reload via loopback admin API `/adapt` + `/load` (backs up previous running JSON config to `backups/`) |
| `scripts/rollback-caddy-pocketid.sh` | Non-root rollback: moves `taskmaster.caddy` out of `*.caddy` glob and reloads via admin API (`--remove-import-line` for root Caddyfile cleanup) |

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
- **Local vs Public indicator & Register button:** `/api/auth-config` returns `accessMode` (`"local"` or `"public"`) and `allowRegistration` (`true` only when local and the server has a Pocket ID `STATIC_API_KEY`). Caddy sets/overrides `X-Taskmaster-Access-Mode` via `remote_ip` (`@localClient` = `@pidLocalAllowed`), and the gateway additionally only trusts `local` from a loopback TCP peer (`server/access.js`). The login card and logged-in topbar show `本地访问 · Local` or `公网访问 · Public`. Local users also see the amber dashed-border **注册 Passkey（仅本地 Local）** button; public users never see it, and a JS click guard plus server-side 404 guard enforce it independently of CSS.
- Clicking Register calls `POST /api/register-local`, which mints a 30-minute Pocket ID one-time access token (OAT) for `POCKET_ID_REGISTER_USERNAME` (default `master`) server-side via Pocket ID's admin API and returns `<issuer>/lc/<token>?redirect=%2Fsignup%2Fadd-passkey`. The browser validates that `registerUrl` shares `issuer`'s origin, then opens it in a new browser tab via a synchronous `window.open('about:blank', '_blank')` placeholder (`opener = null`, `tab.location.replace(registerUrl)` after the mint resolves, closing the blank tab on error) so popup blockers allow it and the original Taskmaster tab never navigates away. In the new tab the user clicks **Sign in** on Pocket ID's OAT confirmation page (deliberate manual click so link scanners cannot consume the OAT) and completes WebAuthn passkey binding on Pocket ID (local ACL), then returns to the original Taskmaster tab to log in. `allowUserSignups` stays `disabled`.
- Settings dialog shows the current Pocket ID account name, lets you override API base URL and model identifier, and has a "测试连接" button (3s cooldown, uses the logged-in session token).

## Verification (all run and passing)

1. Offline unit + gateway integration tests (Node 20+; no LM Studio needed):
   ```bash
   node scripts/test_jwt_verifier.mjs
   node scripts/test_web_auth.mjs
   node scripts/test_gateway.mjs
   node scripts/test_access_ui.mjs
   node scripts/test_app_boot.mjs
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

- **Docker Compose (primary topology; LIVE on cuteboi):**
  From Windows, sync changed files (`web/`, `server/`, `scripts/`, `docker-compose.yml`, `Dockerfile`, `.dockerignore`, `caddy/taskmaster.caddy`) over SSH port 222 into `~/data/taskmaster/` (never overwrite remote `.env` or `pocket-id/`). Then on cuteboi:
  ```bash
  cd ~/data/taskmaster && bash scripts/deploy-compose.sh
  ```
  `deploy-compose.sh` pulls/builds images **before** stopping legacy host processes, backs up `pocket-id/db`, `uploads/`, `pocket-id.env` and `.env` to `backups/<timestamp>-pre-docker/`, verifies ports `14111`/`18081` are free, starts both containers (`network_mode: host`, `restart: unless-stopped`) and verifies loopback health + `/api/auth-config`. Run with `sudo` (`fatty` intentionally not in `docker` group). Gateway mounts `/run/avahi-daemon:ro` so `libnss-mdns` resolves `8G.local` via host Avahi (verified `LM Studio` upstream HTTP 200 with `.env` API key). Roll back to host binary with `sudo bash ~/data/taskmaster/scripts/rollback-docker.sh`. Full details in `docs/POCKET_ID.md` §4.1.

- **Legacy user-only PID code sync (no root, never touches Caddyfile or docker):**
  ```bash
  bash ~/data/taskmaster/scripts/deploy-cuteboi.sh
  ```
  Syncs `web/`, `server/`, `scripts/`, Compose files (and `caddy/taskmaster.caddy` into the Caddy import directory if writable) and restarts legacy PID-managed Pocket ID + gateway on `127.0.0.1:14111` / `127.0.0.1:18081` — **refuses to restart PID services when Compose containers for the project are running** (run `deploy-compose.sh` instead). Whenever `caddy/taskmaster.caddy` changed (e.g. `header_up X-Taskmaster-Access-Mode`), also run `bash ~/data/taskmaster/scripts/reload-caddy-import.sh` — restarting the gateway or its container does not apply Caddyfile changes.

- **Public Caddy wiring (standalone file + one `import` line; full steps in `docs/POCKET_ID.md` §6):**
  - `caddy/taskmaster.caddy` defines `taskmaster.eating-shits.dynv6.net` → gateway `127.0.0.1:18081` and `pocketid.eating-shits.dynv6.net` → Pocket ID `127.0.0.1:14111` (with LAN-only registration/admin `remote_ip` ACL returning 404 to public clients). Main `Caddyfile`'s Memos and `/auth/admin` content stays untouched; only one top-level line is added: `import /data/taskmaster-caddy/*.caddy` (using the container's existing `/data` mount at `/home/fatty/data/caddy/data/taskmaster-caddy/`).
  - One-time creation of that directory and adding the `import` line requires root/sudo; afterwards `fatty` can edit `taskmaster.caddy`, reload without root (`bash scripts/reload-caddy-import.sh`), and roll back without root (`bash scripts/rollback-caddy-pocketid.sh` — moves `taskmaster.caddy` out of the `*.caddy` glob and reloads).
