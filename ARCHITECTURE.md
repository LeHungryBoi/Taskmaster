# Architecture

> Maintain this as a description of the current implementation, not a changelog.

## Navigation index (read first by task area)

| Task area | Read first | Code / assets |
|-----------|------------|---------------|
| Web chat client (UI, dice cards, browser tool loop) | `docs/WEB_APP.md` | `web/` (`index.html`, `styles.css`, `app.js`, `llm.js`, `tools.js`) |
| External access (outbound SSH reverse tunnel to `eating-shits.dynv6.net`, Caddy, no Tailscale, no Windows DDNS) | `docs/NETWORKING.md` | `scripts/taskmaster-tunnel.ps1`, `scripts/deploy-cuteboi.sh` |
| Token storage, deploy layout, phone QR pairing | `docs/WEB_APP.md` | `scripts/deploy-cuteboi.sh`, `scripts/pair.mjs`, `scripts/qr.mjs` |
| Backend model, LM Studio setup, OpenAI API, tool-call message format | `docs/LLM_BACKEND.md` | LM Studio on Windows (`granite-tiny` on `127.0.0.1:1234`) |
| Tool contract, `roll_dice` behavior, adding future tools, loop guards | `docs/TOOLS.md` | `web/tools.js` (implemented), native Kotlin tools (planned) |
| Full environment / Linux box documentation | root `SETUP.md` | `~/data/taskmaster`, cuteboi `~/data` layout, CrowdSec, backups |
| Verification scripts | `docs/WEB_APP.md` | `scripts/test_web_tools.mjs`, `scripts/e2e_web_chrome.mjs`, `scripts/dev_web_server.py`, `scripts/verify_dice_tools.py` |
| Visual design language (Subtle Skeuomorphic UI) | `design.md` | `web/styles.css` |
| Build speed / releases (for native Android work) | `docs/BUILD_PERFORMANCE.md`, `docs/RELEASE_WORKFLOW.md` | Android app module (not yet created) |

## Overview

Taskmaster is an AI chatbot with code-implemented tool calling, starting with rolling dice (`roll_dice`: 1 die, 10 dice averaged, or polyhedral dice).

- **Active client (implemented and tested):** a lightweight static **web chat app** in `web/` served from `cuteboi` at `https://eating-shits.dynv6.net/taskmaster/` so the user can open it from outside (mobile cellular data) without installing an APK.
- **Model backend (running):** IBM Granite 4.0 H Tiny, **abliterated** variant (`Huihui-granite-4.0-h-tiny-abliterated` i1-Q4_K_S), served by **LM Studio** on the Windows GPU box as model identifier `granite-tiny`, bound strictly to loopback `127.0.0.1:1234`.
- **Transport:** an outbound-only SSH reverse tunnel from Windows to `eating-shits.dynv6.net:222` (`scripts/taskmaster-tunnel.ps1`, Scheduled Task `TaskmasterReverseTunnel`) exposes LM Studio on `cuteboi`'s loopback `127.0.0.1:18080`; Caddy on `cuteboi` serves the static web files and proxies `/taskmaster/v1/*` (with Bearer auth) to that loopback tunnel port. cuteboi does not resolve the Windows PC; Windows resolves cuteboi's domain, so neither side hardcodes a LAN IP; cuteboi allows public TCP 222 for the tunnel (opened 2027-01-02).
- **Native Android app module:** not created yet. The web app proves and reuses the exact OpenAI + `roll_dice` tool-loop contract.
- **Server layout on cuteboi:** project state lives in `~/data/taskmaster/` (`web/`, `token`, `pairing.svg`, `MAINTENANCE.md`, `scripts/`), per the host's `~/data/<project>/` + project-level `MAINTENANCE.md` convention; Caddy's existing `./data:/data` mount serves the copied files at `/data/taskmaster` (`docs/WEB_APP.md`).

## Repository map

```text
.
├── web/                            # Static Taskmaster chat client (ES modules, zero build step)
│   ├── index.html                  # Page shell & settings dialog
│   ├── styles.css                  # Subtle skeuomorphic theme (design.md)
│   ├── app.js                      # DOM rendering, localStorage, event wiring (UI only)
│   ├── llm.js                      # OpenAI fetch + multi-turn tool loop (pure logic)
│   ├── tools.js                    # roll_dice schema & execution, SYSTEM_PROMPT (pure logic)
│   └── package.json                # {"type":"module"} for Node tests
├── scripts/
│   ├── taskmaster-tunnel.ps1       # Persistent SSH reverse tunnel watchdog + Scheduled Task installer
│   ├── deploy-cuteboi.sh           # Installs into ~/data/taskmaster + Caddy /data mount, manages token, reloads Caddy
│   ├── pair.mjs                    # Phone pairing QR (reads token file; prints half-block QR + optional SVG)
│   ├── qr.mjs                      # Zero-dependency QR encoder/renderer (byte mode, ECC L, v1-v5)
│   ├── dev_web_server.py           # Local Caddy-equivalent server for testing
│   ├── test_web_tools.mjs          # Node unit + live LLM integration test for web/tools.js & web/llm.js
│   ├── e2e_web_chrome.mjs          # Headless Chrome CDP end-to-end test (zero npm deps)
│   └── verify_dice_tools.py        # Python CLI tool-loop verifier
├── docs/                           # Backend, networking, tool, web, build, and release contracts
├── design.md                       # Subtle Skeuomorphic UI rules
└── .github/workflows/android-build.yml.example
```

## Data and control flow

1. Phone browser loads `https://eating-shits.dynv6.net/taskmaster/` from Caddy `file_server`. Bearer token is saved in `localStorage` (or auto-saved once via `#token=...` URL fragment from the pairing QR generated by `scripts/pair.mjs`, which is never sent to the server or logged by Caddy, then scrubbed from the address bar).
2. On user message, `web/app.js` calls `runChatTurn` in `web/llm.js`, which sends `model: "granite-tiny"`, `messages` (with `SYSTEM_PROMPT`), and `tools` to `/taskmaster/v1/chat/completions` with `Authorization: Bearer <token>`.
3. Caddy verifies the Bearer token, strips `/taskmaster` via `uri strip_prefix` (preserving `/v1`), and proxies over HTTP to `http://127.0.0.1:18080`.
4. cuteboi's SSH reverse tunnel carries the request over the outbound SSH connection to Windows' `127.0.0.1:1234` (LM Studio, `granite-tiny`). LM Studio's runtime applies the Granite chat/tool template and returns OpenAI-format `tool_calls`.
5. Browser `tools.js` executes `roll_dice` locally in JavaScript (clamping `count` 1–100 and `sides` 2–1000, computing `rolls`, `sum`, and `average` in code). Tool results are appended as `role: "tool"` messages and the loop repeats up to 4 rounds.
6. Final assistant prose and collapsible dice cards are rendered and persisted to `localStorage`.

## Persistence and lifecycle

- Browser `localStorage` stores backend config (`taskmaster.cfg.v1`), chat/tool-call history capped to the last 40 messages (`taskmaster.history.v1`). Server-side the Bearer token lives only in `~/data/taskmaster/token` (mode 600) and the Caddyfile block generated from it; `pairing.svg` (mode 600) contains it for scanning.
- Windows tunnel watchdog (`taskmaster-tunnel.ps1`) restarts `ssh.exe` after disconnects (5s backoff, `ServerAliveInterval=25`), ensures LM Studio listens on `127.0.0.1`, and starts automatically at user logon via Scheduled Task `TaskmasterReverseTunnel`.
- Both LM Studio (`127.0.0.1`) and the SSH forward (`cuteboi` `127.0.0.1:18080`) are loopback-only; the only public listener is Caddy 443 with TLS and Bearer-token auth on API paths.

## Important decisions

- **Web client first:** a standard web page calling OpenAI-compatible APIs is sufficient for the premise and removes APK build/install/sideload friction for testing from outside. Tools run in client code (`web/tools.js`), so future tools are small JS modules (or Kotlin classes if a native Android client is added later).
- **Outbound tunnel instead of Windows inbound exposure or Windows DDNS-Go:** copies the exact pattern by which RustDesk already connects from cellular through `cuteboi`, using built-in OpenSSH rather than Tailscale. IPv6 changes on Windows never break the tunnel because Windows initiates the connection.
- **No `hbbs` reuse for LLM HTTP:** RustDesk's `hbbs`/`hbbr` on cuteboi only broker RustDesk sessions and cannot proxy OpenAI HTTP traffic.
- **Compute numbers in code, not in the LLM:** `sum` and `average` are computed by `executeTool` so the model never averages rolls mentally.
- **Security on public URL:** API endpoints behind Caddy require a long random Bearer token stored in `~/data/taskmaster/token` outside git (not passed on CLI). Unauthenticated API requests get a plain Caddy `401`, which CrowdSec parses from Caddy's JSON access log and bans after repeated hits (`docs/NETWORKING.md`). Caddy's existing `/data` volume is reused so deployment never recreates the container or interrupts Memos.
