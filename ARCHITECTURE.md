# Architecture

> Maintain this as a description of the current implementation, not a changelog.

## Navigation index (read first by task area)

| Task area | Read first | Code / assets |
|-----------|------------|---------------|
| Pocket ID passkey login, token-verifying gateway, deployment & rollback | `docs/POCKET_ID.md`, `caddy/taskmaster.caddy` | `web/auth.js`, `server/`, `scripts/setup-pocket-id.mjs`, `scripts/pocketid-user-service.sh`, `scripts/deploy-cuteboi.sh` (user-only), `scripts/reload-caddy-import.sh`, `scripts/rollback-caddy-pocketid.sh` |
| Web chat client (UI, dice cards, browser tool loop) | `docs/WEB_APP.md` | `web/` (`index.html`, `styles.css`, `app.js`, `login-flow.js`, `access-ui.js`, `auth.js`, `llm.js`, `tools.js`) |
| Taskmaster spec / whiteboard | root `SPEC.md` | — |
| LAN discovery (mDNS `8G.local` from cuteboi → Windows) | `docs/POCKET_ID.md`, `docs/NETWORKING.md` | `LMSTUDIO_BASE_URL=http://8G.local:1234/v1` on cuteboi |
| Legacy outbound SSH reverse tunnel (no Tailscale; optional fallback, not active now) | `docs/NETWORKING.md` | `scripts/taskmaster-tunnel.ps1` |
| Backend model, LM Studio setup, OpenAI API, tool-call message format | `docs/LLM_BACKEND.md` | LM Studio on Windows (`granite-tiny`, API key required, LAN `0.0.0.0:1234`) |
| Tool contract, `roll_dice` behavior, adding future tools, loop guards | `docs/TOOLS.md` | `web/tools.js` (implemented) |
| Full environment / Linux box documentation | root `SETUP.md` | `~/data/taskmaster`, cuteboi `~/data` layout |
| Verification scripts | `docs/POCKET_ID.md`, `docs/WEB_APP.md` | `scripts/test_jwt_verifier.mjs`, `scripts/test_web_auth.mjs`, `scripts/test_gateway.mjs`, `scripts/test_access_ui.mjs`, `scripts/e2e_pocketid_chrome.mjs`, `scripts/test_web_tools.mjs` |
| Visual design language (Subtle Skeuomorphic UI) | `design.md` | `web/styles.css` |

## Overview

Taskmaster is an AI chatbot with code-implemented tool calling (starting with `roll_dice`).

- **Active client:** lightweight static **web chat app** in `web/` (ES modules, zero build step, no external CDN scripts). It authenticates the user with **Pocket ID passkeys** via OIDC Authorization Code + PKCE (public client, no client secret) and executes `roll_dice` locally in the browser.
- **Token-verifying gateway:** `server/` is a zero-dependency Node (≥20) HTTP service that verifies Pocket ID access tokens against Pocket ID JWKS and injects `LMSTUDIO_API_KEY` server-side when proxying allowed `/v1/*` calls to LM Studio. It also serves the static `web/` files and `GET /api/auth-config`. Nothing secret is ever sent to browser JavaScript.
- **Model backend (running):** `Huihui-granite-4.0-h-tiny-abliterated-i1` loaded in LM Studio on the Windows GPU box with identifier `granite-tiny`, bound to `0.0.0.0:1234` with LM Studio API-key enforcement enabled (`LMSTUDIO_API_KEY` required).
- **cuteboi → Windows transport (active):** cuteboi resolves Windows via LAN **mDNS hostname `8G.local`** (`libnss-mdns` + `avahi-daemon` already present on cuteboi) and calls `http://8G.local:1234/v1` with `LMSTUDIO_API_KEY`. No hardcoded Windows LAN IP and no Tailscale. The old outbound SSH reverse tunnel (`127.0.0.1:18080`) is **not currently running** and `TaskmasterReverseTunnel` is not registered; `scripts/taskmaster-tunnel.ps1` remains as an optional fallback.
- **Deployment state on cuteboi (LIVE):** user-space **Pocket ID v3.6.0 binary** (`APP_URL=https://pocketid.eating-shits.dynv6.net`) and **gateway** (`POCKET_ID_ISSUER=https://pocketid.eating-shits.dynv6.net`) run as user `fatty` inside `~/data/taskmaster/` (loopback `127.0.0.1:14111` and `127.0.0.1:18081`). **Live public URLs with real Let's Encrypt certificates:** `https://taskmaster.eating-shits.dynv6.net/` (web + token-verifying gateway) and `https://pocketid.eating-shits.dynv6.net/` (Pocket ID). Dynv6 has CNAME records `taskmaster` and `pocketid` → `eating-shits.dynv6.net` (created via dynv6 v2 API); Memos remains on `https://eating-shits.dynv6.net/` (verified HTTP 200 throughout). System Caddyfile content (Memos + `/auth/admin`) is byte-preserved except one appended top-level line `import /data/taskmaster-caddy/*.caddy` (backed up before change in `~/data/taskmaster/backups/20270102-133400-before-caddy-import/` and `Caddyfile.bak.before-taskmaster-import`). Taskmaster's Caddy file lives on host at `/home/fatty/data/caddy/data/taskmaster-caddy/taskmaster.caddy` (owned by `fatty`, inside container's existing `/data` mount — no compose change). nftables is **unchanged** (no new public ports needed). `fatty` (no root) edits `taskmaster.caddy` and reloads via `scripts/reload-caddy-import.sh` or rolls back via `scripts/rollback-caddy-pocketid.sh` — both verified live on production Caddy with Memos staying 200. Client callbacks registered on the OIDC client: `https://taskmaster.eating-shits.dynv6.net/` and `http://localhost:18081/`.

## Repository map

```text
.
├── web/                            # Static client (ES modules, zero build step)
│   ├── index.html                  # Full-screen #login-screen (default visible) + #app-shell (default hidden) + settings dialog
│   ├── styles.css                  # Subtle Skeuomorphic theme (design.md)
│   ├── app.js                      # UI/DOM only: rendering, localStorage, session/token refresh, settings dialog wiring (<500 lines)
│   ├── login-flow.js               # Auth-flow controller: auth-config fetch, PKCE redirect/callback, local register & logout handlers
│   ├── access-ui.js                # Pure Local/Public badge + local-only register view-model and POST request helper
│   ├── auth.js                     # Pure OIDC PKCE logic (S256, authorize URL, code exchange, refresh, revoke, claim decode)
│   ├── llm.js                      # OpenAI fetch + multi-turn tool loop (pure logic; attaches Bearer token passed by app.js)
│   ├── tools.js                    # roll_dice schema & execution, SYSTEM_PROMPT (pure logic)
│   └── package.json                # {"type":"module"} for Node tests
├── caddy/
│   └── taskmaster.caddy            # Standalone Caddy sites (taskmaster.* + pocketid.* with LAN-only registration ACL)
├── server/                         # Pocket ID token-verifying gateway (Node 20+ built-ins only, zero npm deps)
│   ├── index.js                    # Entry point (loads .env, starts HTTP listener)
│   ├── config.js                   # .env parser, config validation, public auth-config payload (accessMode/allowRegistration)
│   ├── access.js                   # Pure local-vs-public classification (Caddy X-Taskmaster-Access-Mode + loopback peer check)
│   ├── local-register.js           # Mints short-lived Pocket ID OAT /lc/<token>?redirect=/signup/add-passkey via loopback admin API
│   ├── app.js                      # HTTP routing: /healthz, /api/auth-config, POST /api/register-local, /v1/* proxy, statics
│   ├── jwt-verifier.js             # JWKS fetch/cache/rotation + JWT signature (RS256/PS256/ES256/EdDSA) & claim validation
│   ├── upstream.js                 # Allowlisted LM Studio proxy with server-side LMSTUDIO_API_KEY injection
│   ├── static-files.js             # Safe static file serving from web/ (blocks dotfiles/traversal)
│   └── package.json                # {"type":"module"}
├── scripts/
│   ├── setup-pocket-id.mjs         # Idempotent Pocket ID provisioning via REST API + X-API-Key (group, user, public client, one-time login URL, .env update)
│   ├── pocketid-user-service.sh    # Unprivileged start/stop/status for Pocket ID + gateway inside ~/data/taskmaster (no root/systemd)
│   ├── deploy-cuteboi.sh           # Pure user-space code sync + restart; never touches Caddyfile/docker/root files
│   ├── reload-caddy-import.sh      # Non-root Caddy reload via admin API /adapt + /load (backs up previous config JSON)
│   ├── test_caddy_acl.py           # Offline tests for caddy/taskmaster.caddy site hosts, ACL paths, remote_ip & import
│   ├── rollback-caddy-pocketid.sh  # Rollback by moving taskmaster.caddy out of *.caddy glob + admin API reload (non-root)
│   ├── e2e_pocketid_chrome.mjs     # Real passkey E2E via Chrome CDP virtual WebAuthn authenticator (zero npm deps)
│   ├── test_jwt_verifier.mjs       # Offline JWT/JWKS unit tests
│   ├── test_web_auth.mjs           # Offline web/auth.js PKCE & .env tests
│   ├── test_gateway.mjs            # Gateway integration tests with mock JWKS and mock LM Studio
│   ├── test_access_ui.mjs          # Offline unit tests for access-mode classification, local register API & access UI
│   ├── test_app_boot.mjs           # Minimal-DOM smoke test that boots web/app.js and asserts badge/Register init
│   └── test_web_tools.mjs          # Node unit + live LLM tool-loop test (reads LMSTUDIO_API_KEY from env)
├── docs/                           # Backend, networking, Pocket ID, web, tool, build, and release contracts
├── SPEC.md                         # Project spec / whiteboard
└── design.md                       # Subtle Skeuomorphic UI rules
```

## Data and control flow

1. Browser loads Taskmaster through Caddy (`taskmaster.eating-shits.dynv6.net` → `127.0.0.1:18081`). Caddy's `@localClient` matcher (`remote_ip` == `@pidLocalAllowed`) routes local clients via `handle @localClient` with `header_up X-Taskmaster-Access-Mode local` and all others via `handle` with `header_up X-Taskmaster-Access-Mode public` (overwriting client-supplied values). Until `session` exists, only full-screen `#login-screen` is visible (`#app-shell` ships `hidden`, chat DOM stays empty, settings dialog closed). On startup `web/login-flow.js` (via `web/app.js`) fetches `./api/auth-config` from gateway (`issuer`, `clientId`, `scopes`, endpoints, `accessMode`, `allowRegistration` — all public info) and **sends zero `/v1/*` requests** while logged out. `web/access-ui.js` renders the Local/Public badge on both login card and topbar and shows the Register button only for `accessMode: "local"` with `allowRegistration: true`.
2. Clicking login generates a 32-byte random PKCE `code_verifier` (S256 challenge via Web Crypto) and strong random `state` (Pocket ID rejects weak state strings), stores them in `sessionStorage`, and navigates to `${POCKET_ID_ISSUER}/authorize`.
3. Pocket ID verifies the user's passkey, checks that the user is in the `taskmaster-users` group (or configured allowed groups), and redirects back to the app's exact callback URL with `code` and `state`.
4. Browser validates `state`, exchanges `code` + `code_verifier` at Pocket ID's `/api/oidc/token` (CORS `*` on token endpoint) for a JWT access token (`typ: at+jwt`) + refresh token + ID token. Session is persisted in `localStorage` (`taskmaster.oidc.v1`); expired tokens are refreshed automatically via `/api/oidc/token` (`grant_type=refresh_token`) with rotation support, and a single 401 triggers one forced refresh + retry.
5. Browser calls `<baseUrl>/chat/completions` with `Authorization: Bearer <Pocket ID access token>`. The gateway verifies signature via JWKS and checks `iss`, `aud` (contains `clientId`), `client_id` claim, `exp`/`nbf`, real-user `sub` (rejects `client-` machine subjects), and `openid` scope. Invalid tokens get `401` and never reach LM Studio.
6. Verified requests are forwarded to `LMSTUDIO_BASE_URL` (`http://8G.local:1234/v1` on cuteboi) with `Authorization: Bearer ${LMSTUDIO_API_KEY}` read from `~/data/taskmaster/.env` (mode 600). Only OpenAI-compatible model/chat/completions/embeddings subpaths are allowed.
7. On `tool_calls`, browser executes `roll_dice` locally in `web/tools.js` (computing rolls/sum/average in JS), appends `role: "tool"` messages, and loops (max 4 rounds) until final assistant text.

## Persistence and lifecycle

- **Pocket ID state:** SQLite DB under `~/data/taskmaster/pocket-id/db/` plus `pocket-id/pocket-id.env` (mode 600, holds `APP_URL`, `PORT`, `HOST=127.0.0.1`, `ENCRYPTION_KEY`, `STATIC_API_KEY`, DB/cache/upload paths). Both files must be backed up together; losing `ENCRYPTION_KEY` makes signing keys/secrets unrecoverable. Passkeys are bound to `APP_URL`'s hostname.
- **Gateway state:** `~/data/taskmaster/.env` (mode 600) holds `LMSTUDIO_API_KEY`, `LMSTUDIO_BASE_URL`, `POCKET_ID_ISSUER`, `POCKET_ID_INTERNAL_URL` (loopback address used only by gateway to fetch JWKS, avoiding NAT hairpin), `POCKET_ID_CLIENT_ID`. Optional `POCKET_ID_API_KEY` / `POCKET_ID_ENV_FILE` override the server-only Pocket ID `STATIC_API_KEY` source (by default read from sibling `pocket-id/pocket-id.env`; never sent to browser), plus `POCKET_ID_REGISTER_USERNAME` (default `master`) and `POCKET_ID_REGISTER_TTL` (default `30m`). Non-secret auth config (`accessMode`, `allowRegistration`, OIDC endpoints) is mirrored into the browser via `/api/auth-config`.
- **Browser state:** `taskmaster.oidc.v1` (OIDC tokens & display user in `localStorage`), `taskmaster.pkce.v1` (pending verifier/state in `sessionStorage`), `taskmaster.cfg.v1` (baseUrl/model only — no manual token field), `taskmaster.history.v1` (chat history, last 40 messages).
- **User-space processes:** `scripts/pocketid-user-service.sh` keeps PID files in `run/` and logs in `logs/` inside `~/data/taskmaster`. Pocket ID's env is sourced inside a subshell so its `PORT`/`APP_URL` never leak into the gateway's environment. `stop` only kills PIDs whose `/proc/<pid>/cmdline` matches the expected service marker.
- **Windows LAN exposure:** LM Studio listens on `0.0.0.0:1234` with API-key auth required (unauthenticated `/v1/models` returns 401; with `LMSTUDIO_API_KEY` returns 200). Windows Firewall `LM Studio` rule currently allows Private/Public profiles on LAN; inbound internet access is blocked by NAT/routing on Windows, and no public tunnel points to port 1234.

## Important decisions

- **Pocket ID passkey login instead of shared static Bearer tokens + QR pairing:** users authenticate with their own passkey; only members of the allowed group can sign in to the `Taskmaster Web` client (enforced by Pocket ID at `/authorize`). The old manual token field and `#token=` pairing flow are removed from the web app (`pair.mjs`/`qr.mjs` kept as unused legacy files).
- **Public OIDC client + PKCE S256 directly from browser, verified on gateway:** Pocket ID token endpoints send `Access-Control-Allow-Origin: *` and accept public client auth `none`, so no client secret is needed in browser code. Validation happens on the server-side gateway (JWKS signature + issuer/audience/client checks), which is the only component holding `LMSTUDIO_API_KEY`.
- **No Pocket ID npm SDK / no external dependencies:** standard OIDC + Web Crypto in browser and Node `crypto` in gateway; keeps static `web/` build-free and makes gateway small and auditable.
- **LAN mDNS (`8G.local`) to LM Studio instead of SSH reverse tunnel:** Linux resolves Windows by hostname (`libnss-mdns` already configured on cuteboi), so Windows DHCP IP changes don't matter. No Tailscale and no Windows inbound public port exposure.
- **Non-root user services on cuteboi, Caddy isolated in a standalone imported `.caddy` file:** services run on loopback as user `fatty` inside `~/data/taskmaster`. Taskmaster's Caddy config lives solely in `caddy/taskmaster.caddy` (`taskmaster.eating-shits.dynv6.net` and `pocketid.eating-shits.dynv6.net` — dedicated hosts so main Caddyfile's `eating-shits.dynv6.net` block is never redeclared, which Caddy rejects as `ambiguous site definition`). Main `Caddyfile` keeps Memos/`/auth/admin` byte-identical and only gains one top-level line `import /data/taskmaster-caddy/*.caddy`. After a one-time root setup of that directory and import line, `fatty` reloads via admin API (`reload-caddy-import.sh`) and rolls back by moving `taskmaster.caddy` out of the `*.caddy` glob (`rollback-caddy-pocketid.sh`); Caddy's wildcard `import` with zero matches is valid.
- **Local/Public badge and local-only passkey Register button:** Caddy `taskmaster.eating-shits.dynv6.net` matches `@localClient remote_ip` with the exact same CIDR list as Pocket ID's `@pidLocalAllowed` and sets/overrides `X-Taskmaster-Access-Mode` to `local` or `public` on proxied requests (`header_up` replaces client values; Caddy `remote_ip` uses TCP peer IP, ignoring spoofed `X-Forwarded-For`). Gateway `classifyAccessMode` trusts `public` unconditionally, `local` (or headerless fallback) only when `socket.remoteAddress` is loopback (Caddy runs on loopback). `/api/auth-config` (`Cache-Control: no-store`, `Vary: X-Taskmaster-Access-Mode`) returns `accessMode` and `allowRegistration` (local + server API key available). UI shows `本地访问 · Local` / `公网访问 · Public` badges on both login card and logged-in topbar, plus an amber dashed-border Register button only when `accessMode === 'local'` (JS click guard also checks). Clicking Register calls `POST /api/register-local` (local-only, 404 otherwise), where the gateway uses Pocket ID `STATIC_API_KEY` (from env or `pocket-id/pocket-id.env`, never exposed to browser) to mint a short OAT (`POCKET_ID_REGISTER_USERNAME`, default `master`) and returns `${issuer}/lc/<token>?redirect=/signup/add-passkey`. Pocket ID OAT exchange (public `/lc/<code>` → `/login/alternative/code`) sets a Pocket ID session cookie and lands on local-ACL-allowed `/signup/add-passkey` for WebAuthn passkey binding on the Pocket ID origin; `allowUserSignups` stays `disabled` and `/signup` self-signup is unused. `POST /api/register-local` returns 404 for non-local clients, 503 when no server API key is configured, and 502 on upstream Pocket ID admin failure; its response URL origin is validated against `authConfig.issuer` in the browser before redirecting. Deployment note: after changing `header_up` or CIDRs in `caddy/taskmaster.caddy`, run `deploy-cuteboi.sh` (on cuteboi under `~/data/taskmaster`) AND `reload-caddy-import.sh` — restarting the gateway alone never reloads Caddy. Live on cuteboi and verified: `/api/auth-config` returns `accessMode: "local"` / `allowRegistration: true` from the home IPv6 prefix (client-sent `X-Taskmaster-Access-Mode` is overwritten by Caddy), `POST /api/register-local` returns HTTP 200 with `/lc/<token>?redirect=%2Fsignup%2Fadd-passkey`, Memos stays 200, and Firefox on the homepage renders the Local badge and amber dashed Register button.
- **Public internet can only log in; passkey registration is LAN-only at Caddy:** Pocket ID gets its own top-level host (`pocketid.eating-shits.dynv6.net`, defined in `caddy/taskmaster.caddy`). Its Caddy block gates `/signup*`, `/st*`, `/settings/account`, `/api/webauthn/register*`, `/api/webauthn/reauthenticate`, `/api/webauthn/credentials*`, `/api/signup*`, and Pocket ID admin paths behind `remote_ip` ranges of `/auth/admin` plus current home IPv6 prefix `2408:8248:607:9760::/64` (404 otherwise); login/token/JWKS paths stay public. `setup-pocket-id.mjs` also enforces Pocket ID `allowUserSignups=disabled`. Only authenticated UI (OIDC passkey login) is reachable from public clients; direct loopback access to ports 14111/18081 via SSH port-forward is unaffected by Caddy ACLs.
- **Compute numbers in code, not in the LLM:** `sum` and `average` are computed by `executeTool` in JS.
- **No unauthenticated probes (CrowdSec safety):** UI sends zero `/v1` requests when logged out (verified by E2E network event assertion); test connection button has a 3s cooldown.
