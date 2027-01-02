# LLM Backend: LM Studio + Granite 4.0 H Tiny (Abliterated)

Contract for Taskmaster's language-model backend. The Android app talks to **LM Studio's OpenAI-compatible HTTP API**; it never loads GGUF weights on the phone.

## Current setup (Windows GPU box)

| Item | Value |
|------|-------|
| LM Studio install | `D:\AI\LM Studio` (v0.4.32+3) |
| CLI binary | `D:\AI\LM Studio\resources\app\.webpack\lms.exe` |
| Model storage folder | `D:\AI\models` (set via `downloadsFolder` in `C:\Users\fatty\.lmstudio\settings.json`, so multi-GB weights stay off the small C: drive) |
| Active model | `mradermacher/Huihui-granite-4.0-h-tiny-abliterated-i1-GGUF` (`Huihui-granite-4.0-h-tiny-abliterated.i1-Q4_K_S.gguf`, ~3.8 GB, `granitehybrid` architecture, 64x994M MoE) |
| Loaded model identifier (API `model` field) | `granite-tiny` (also reachable as `huihui-granite-4.0-h-tiny-abliterated-i1`) |
| Load settings verified | `--context-length 8192 --gpu max` (~3.72 GiB resident; host has 24 GB RAM and an RX 580 4 GB, CPU+GPU hybrid offload handled by LM Studio) |
| Server bind / port | `0.0.0.0:1234` (LAN-accessible with LM Studio API keys enabled; cuteboi gateway connects via `http://8G.local:1234/v1` with `LMSTUDIO_API_KEY`; loopback `127.0.0.1:1234` also works locally) |

### Start / reload commands (Git Bash on Windows)

```bash
LMS="D:/AI/LM Studio/resources/app/.webpack/lms.exe"
"$LMS" server start --port 1234 --bind 127.0.0.1
"$LMS" load huihui-granite-4.0-h-tiny-abliterated-i1 \
  --context-length 8192 --gpu max --identifier granite-tiny -y
"$LMS" server status
```

Note: restarting the LM Studio server does not necessarily unload a loaded model; re-running `lms load` with the same `--identifier` reports `identifier granite-tiny already exists`, which is harmless. Use `lms ps` to check what is loaded.

LM Studio currently has "Serve on Local Network" enabled (`0.0.0.0:1234`) with **API keys required** (create keys in Developer → Server → API keys; unauthenticated requests get `401`). The `LMSTUDIO_API_KEY` is held only in `~/data/taskmaster/.env` (0600) on cuteboi and injected by the gateway (`server/upstream.js`). LM Studio's Windows Firewall inbound rule (`lm studio.exe`, Profiles `Private, Public`) is unchanged by scripts; keep router port forwarding closed to the internet.

To switch back to strict loopback (`127.0.0.1`) use `"$LMS" server start --port 1234 --bind 127.0.0.1` (gateway on cuteboi would then need the loopback SSH reverse tunnel documented in `docs/NETWORKING.md`).

## OpenAI-compatible API contract

Base URL: `<base>/v1` (on the Windows box `http://127.0.0.1:1234/v1`; from cuteboi `http://8G.local:1234/v1`; public browser clients use `https://taskmaster.eating-shits.dynv6.net/v1` via the gateway after Caddy `import` is enabled).

- `GET /v1/models` — health/model check.
- `POST /v1/chat/completions` — chat and tool calling. Standard OpenAI request fields: `model`, `messages`, `tools`, `tool_choice` (`"auto"`), `temperature`, optional `stream: true`.

### Tool calling and the model template ("figure that out" result)

- Granite 4.0 H Tiny's chat template and tool-call tokens are handled **inside LM Studio's inference runtime**. Verified: requests using standard OpenAI `tools` (JSON Schema) return `message.tool_calls` with `finish_reason: "tool_calls"`, e.g. `{"name": "roll_dice", "arguments": "{\"count\":10}"}`.
- The app does **not** need to write regex parsers for Granite special tokens, as long as requests go through `/v1/chat/completions` with `tools` and responses are read from `message.tool_calls`.
- Multi-turn loop verified end-to-end (3/3 prompts, both locally on Windows and remotely from cuteboi through the SSH reverse tunnel):
  1. Append the assistant message verbatim (including `tool_calls` and `content` even if `content` is `""`) to `messages`.
  2. Execute each tool locally in Kotlin and append one message per call: `{"role": "tool", "tool_call_id": <tc.id>, "name": <function name>, "content": "<JSON result string>"}`.
  3. Send `messages` + `tools` back to `/v1/chat/completions` to get the natural-language answer.
- Granite does not do reliable mental arithmetic on 10+ numbers. Always compute `sum` and `average` in the tool code and return them in the tool result JSON so the model only restates numbers.

## Verification script

`scripts/verify_dice_tools.py` (Python 3 stdlib only) runs three prompts (`10d6` average, `1d6`, `5d20`) through the real multi-turn tool loop against any reachable LM Studio base URL:

```bash
python3 scripts/verify_dice_tools.py http://127.0.0.1:1234
# Through the web app's Caddy route (remote or via dev_web_server.py):
TASKMASTER_API_KEY=<token> python3 scripts/verify_dice_tools.py https://eating-shits.dynv6.net/taskmaster
```
