# Tool Calling Contract

How Taskmaster implements AI tools (starting with dice rolling) and how future tools are added.

## What the model can and cannot do

- The LLM **cannot execute code** and **cannot call tools that were not declared** in the request's `tools` array. Every tool's name, description, and JSON parameter schema must be written in app code, and every tool's execution function must also be written in app code.
- Within declared schemas, Granite 4.0 H Tiny (abliterated, served via LM Studio `granite-tiny`) generalizes parameters well: prompted only for a dice tool, it correctly produced `{"count":10}`, `{"count":1}`, and `{"count":5,"sides":20}` (20-sided dice were not explicitly asked for in system instructions, just named by the user).
- "Weird" calls the model *can* emit — hallucinated tool names, missing required arguments, strings instead of ints, out-of-range counts — must be treated as normal input to validate, never trusted blindly.
- Adding a brand-new capability (e.g. coin flip, timer, random name picker, dice statistics) means writing a small Kotlin handler and registering it. No model fine-tuning is needed.

## App-side tool interface (planned Kotlin design)

UI and tool logic stay separate per `AGENTS.md` (`llm/` and `tools/` packages never import Android UI classes).

```kotlin
interface TaskTool {
    val name: String
    val description: String
    val parametersSchema: JsonObject   // JSON Schema object sent in tools[].function.parameters

    /** Pure/deterministic logic except RNG source; must never throw on bad model input. */
    suspend fun execute(arguments: JsonObject): JsonObject
}

class ToolRegistry(tools: List<TaskTool>) {
    private val byName = tools.associateBy { it.name }

    fun openAiToolSpecs(): List<...> // build OpenAI tools[] request array

    suspend fun dispatch(name: String, rawArgs: String): String // returns JSON string for role="tool"
}
```

`dispatch` rules:
1. Look up `name` in `byName`. Unknown name → return `{"error": "unknown tool", "available": [...]}` instead of throwing.
2. Parse `rawArgs` JSON. Malformed JSON → return `{"error": "invalid JSON arguments"}`.
3. Validate/coerce and clamp numeric bounds before running `execute`.
4. Catch any handler exception and return `{"error": ...}` so the loop can continue.

## Agentic loop (`llm/ToolLoop.kt`)

- Send `messages` + `openAiToolSpecs()` with `tool_choice = "auto"`.
- If `finish_reason == "tool_calls"` (or `tool_calls` non-empty):
  - Append assistant message verbatim (keep `tool_calls` and `content`).
  - Execute each `tool_call` via `ToolRegistry.dispatch`, append `{"role":"tool","tool_call_id":...,"name":...,"content":...}`.
  - Loop again, capped at **`MAX_TOOL_ROUNDS = 4`** per user turn (prevents infinite tool-call loops; on hitting the cap, make one final request with `tools = []` or tell the user the tool limit was reached).
- Render tool activity in chat UI as collapsible cards (tool name, arguments, result) distinct from model prose.

## Built-in tool #1: `roll_dice`

One parameterized tool covers rolling 1 die, rolling 10 dice and averaging, and other polyhedral dice:

- **Name:** `roll_dice`
- **Description:** `Roll N fair dice (default 6-sided). Returns individual rolls and arithmetic mean.`
- **Parameters:**
  - `count` (`integer`, required, clamp to `1..100`)
  - `sides` (`integer`, optional, default `6`, clamp to `2..1000`)
- **Execution:** use `kotlin.random.Random.Default` (or `java.security.SecureRandom` if cryptographic unpredictability is preferred); never let the LLM invent roll results.
- **Return JSON:**
  ```json
  {"count": 10, "sides": 6, "rolls": [4, 3, 3, 1, 5, 2, 3, 2, 3, 3], "sum": 29, "average": 2.9}
  ```
  - `average` computed in Kotlin as `sum.toDouble() / count`, rounded to 4 decimal places (and formatted cleanly when shown).
- **Unit tests (required per AGENTS.md):** count/sides clamping, default values, missing/malformed args returning `error`, all rolls within `1..sides`, average equals `sum / count`.

## Future tools

New tools (for example `flip_coin`, `roll_dice_stats`, or custom user tools) plug into `ToolRegistry` without changing `ToolLoop` or the UI layer. Keep each tool in its own file under `app/src/main/java/<package>/tools/`, well under the 500-line file target in `AGENTS.md`.
