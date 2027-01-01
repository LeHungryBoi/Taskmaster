// OpenAI-compatible chat + tool-calling loop against LM Studio.
// Pure logic (fetch only), independent of DOM so it can be tested in Node.

import { TOOL_SPECS, SYSTEM_PROMPT, executeTool } from "./tools.js";

export const MAX_TOOL_ROUNDS = 4;

function authHeaders(token) {
  const headers = { "Content-Type": "application/json" };
  if (token) headers["Authorization"] = `Bearer ${token}`;
  return headers;
}

export async function checkBackend(baseUrl, token, signal) {
  const res = await fetch(`${baseUrl}/models`, {
    headers: authHeaders(token),
    signal,
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

async function postChat(baseUrl, token, body, signal) {
  const res = await fetch(`${baseUrl}/chat/completions`, {
    method: "POST",
    headers: authHeaders(token),
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`后端返回 HTTP ${res.status}: ${text.slice(0, 200)}`);
  }
  return res.json();
}

/**
 * Run one user turn through the tool-calling loop.
 * @param {Object} opts
 * @param {Array} opts.messages - prior API-format messages (without system)
 * @param {string} opts.baseUrl - e.g. https://host/taskmaster/v1
 * @param {string} [opts.token] - bearer token
 * @param {string} opts.model - model identifier
 * @param {function} [opts.onToolEvent] - called after each tool execution
 * @returns {Promise<{messages: Array, reply: string}>} updated messages (with system) and final text
 */
export async function runChatTurn({
  messages,
  baseUrl,
  token = "",
  model = "granite-tiny",
  onToolEvent = () => {},
  signal,
}) {
  const working = [
    { role: "system", content: SYSTEM_PROMPT },
    ...messages.filter((m) => m.role !== "system"),
  ];

  for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
    const data = await postChat(baseUrl, token, {
      model,
      messages: working,
      tools: TOOL_SPECS,
      tool_choice: "auto",
      temperature: 0.3,
    }, signal);

    const choice = data.choices && data.choices[0];
    if (!choice) throw new Error("后端返回为空");
    const msg = choice.message;
    const calls = msg.tool_calls || [];

    if (!calls.length) {
      const reply = msg.content || "（模型没有返回文字）";
      working.push({ role: "assistant", content: reply });
      return { messages: working.slice(1), reply };
    }

    // Append assistant message verbatim (content may be empty string).
    working.push({
      role: "assistant",
      content: msg.content || "",
      tool_calls: calls,
    });

    for (const call of calls) {
      const fnName = call.function?.name || "";
      const rawArgs = call.function?.arguments || "{}";
      const result = executeTool(fnName, rawArgs);
      const content = JSON.stringify(result);
      onToolEvent({
        id: call.id,
        name: fnName,
        arguments: rawArgs,
        result,
      });
      working.push({
        role: "tool",
        tool_call_id: call.id,
        name: fnName,
        content,
      });
    }
  }

  // Safety valve: tool loop budget exhausted, ask model for final text without tools.
  const data = await postChat(baseUrl, token, {
    model,
    messages: working,
    tool_choice: "none",
    temperature: 0.3,
  }, signal);
  const reply = data.choices?.[0]?.message?.content || "工具调用次数达到上限。";
  working.push({ role: "assistant", content: reply });
  return { messages: working.slice(1), reply };
}
