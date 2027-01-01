# Architecture

> Maintain this as a description of the current implementation, not a changelog.

## Navigation index (read first by task area)

| Task area | Read first | Code / assets |
|-----------|------------|---------------|
| Backend model, LM Studio setup, OpenAI API, tool-call message format | `docs/LLM_BACKEND.md` | LM Studio on Windows (`granite-tiny`); `scripts/verify_dice_tools.py` |
| Network paths (LAN IP direct, cuteboi HTTPS remote, no Tailscale, Caddy snippet) | `docs/NETWORKING.md` | `app/src/main/res/xml/network_security_config.xml` (planned) |
| Tool contract, `roll_dice` behavior, adding future tools, loop guards | `docs/TOOLS.md` | `app/src/main/java/.../tools/` and `.../llm/ToolLoop.kt` (planned) |
| Visual design language (Subtle Skeuomorphic UI) | `design.md` | UI layer only |
| Build speed, Gradle parallel/cache rules | `docs/BUILD_PERFORMANCE.md` | `gradle.properties` (create when adding app module) |
| Release signing, rolling Releases, Obtainium versioning | `docs/RELEASE_WORKFLOW.md`, `docs/RELEASE_SIGNING.md` | `.github/workflows/` (copy from `.example` when adding Gradle build) |

## Overview

Taskmaster is an Android AI chatbot app. Its premise is deliberately small: natural-language chat backed by a locally hosted LLM, with **tool calling** so the model can invoke deterministic functions written in app code — starting with **rolling one or many dice and reporting the average**.

- **Model backend (running today):** IBM Granite 4.0 H Tiny, **abliterated** variant (`Huihui-granite-4.0-h-tiny-abliterated` Q4_K_S), served by **LM Studio** on the Windows GPU box (`D:\AI\LM Studio`) as model identifier `granite-tiny`, OpenAI-compatible API on port `1234` bound to `0.0.0.0`.
- **Android app module:** **not created yet** — this repository currently contains documentation, agent conventions, and `scripts/verify_dice_tools.py`. Package/module names below are the agreed plan, not existing code.

## Planned module and package layout (to create when bootstrapping Gradle)

```text
.
├── app/                                 # (planned) single Android application module
│   └── src/main/java/<app.package>/
│       ├── MainActivity.kt              # (planned) Compose host, settings entry
│       ├── ui/                          # (planned) chat list, tool-call cards, settings screen
│       ├── chat/                        # (planned) ChatRepository, conversation history store
│       ├── llm/                         # (planned) OpenAiClient (OkHttp SSE), ToolLoop, message DTOs
│       └── tools/                       # (planned) TaskTool interface, ToolRegistry, RollDiceTool
├── scripts/verify_dice_tools.py         # Existing end-to-end tool-calling verification script
├── docs/                                # Contracts: LLM backend, networking, tools, build, release
├── design.md                            # Subtle Skeuomorphic UI rules
└── .github/workflows/android-build.yml.example
```

Planned stack: Kotlin, Jetpack Compose UI following `design.md`, OkHttp + `kotlinx.serialization` for OpenAI-compatible JSON/SSE HTTP, Room (or DataStore for small state) for persisted chat sessions, plain JUnit unit tests for `ToolLoop` and `RollDiceTool`.

## Data and control flow

1. User sends a chat message in `ui/`; `chat/` appends it to conversation state and persists it.
2. `llm/ToolLoop` sends `model: "granite-tiny"`, conversation `messages`, and `tools` from `ToolRegistry.openAiToolSpecs()` to `<backend base URL>/chat/completions`.
3. If the response contains `tool_calls`, `ToolLoop` appends the assistant message verbatim, dispatches each call through `ToolRegistry.dispatch` (validating/clamping arguments, returning error JSON on unknown tools or bad args instead of crashing), appends `role: "tool"` results keyed by `tool_call_id`, and repeats up to `MAX_TOOL_ROUNDS = 4`.
4. `roll_dice` executes in Kotlin RNG code and returns `{count, sides, rolls, sum, average}`; the model only phrases the final answer.
5. Final assistant prose (plus collapsible tool-call cards) is rendered in `ui/`.

Backend reachability has two app profiles (see `docs/NETWORKING.md`):
- **LAN Direct:** phone → `http://192.168.1.6:1234/v1` (pure direct IPv4 on home Wi-Fi).
- **Remote via cuteboi:** phone → `https://eating-shits.dynv6.net/taskmaster/v1` (cuteboi Caddy HTTPS with Bearer-token check) → Caddy reverse proxy over LAN via direct IPv4 to `http://192.168.1.6:1234`.

## Persistence and lifecycle

- Persist conversation history, tool-call records, and the selected backend profile (Base URL + bearer token in Android Keystore-backed encrypted storage, never in git or plain logs).
- A single in-flight user turn may survive process death via persisted pending-turn state; on resume, re-check connectivity and do not blindly re-execute already-recorded tool calls (avoid duplicate dice rolls for the same `tool_call_id`).

## Important decisions

- **Tools are code, not prompts:** the model only emits structured JSON calls for schemas declared by the app. Arbitrary new tools require a small Kotlin implementation registered in `ToolRegistry`; within declared schemas Granite generalizes well (verified for 1d6, 10d6 average, and 5d20).
- **Compute numbers in code, not in the LLM:** averages and sums are computed by `RollDiceTool` so the 7B model never averages 10 rolls mentally.
- **LM Studio handles Granite chat/tool templates:** verified standard OpenAI `tool_calls` and multi-turn `role: "tool"` flows against `granite-tiny`; the Android client uses standard OpenAI message structures rather than custom token parsing.
- **No Tailscale, no RustDesk hbbs reuse:** Taskmaster traffic must use direct IP / plain HTTPS routes. `hbbs` on cuteboi only serves RustDesk remote-desktop rendezvous and cannot tunnel LM Studio HTTP traffic. IPv4 inbound to the home connection is blocked upstream, so off-LAN access goes through cuteboi's HTTPS Caddy reverse proxy to `192.168.1.6` over LAN.
- **Existing template contracts still apply:** focused unit tests for deterministic logic, small files (`<500` lines target), UI separated from logic, Gradle parallelism/cache with unlimited CPU worker count (`docs/BUILD_PERFORMANCE.md`), and rolling Obtainium-compatible GitHub Releases once CI is enabled.
