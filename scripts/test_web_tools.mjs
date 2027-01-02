// Node integration test for the browser's actual ES modules (web/tools.js + web/llm.js).
// Usage: node scripts/test_web_tools.mjs [baseUrl] [token]
// Pass LMSTUDIO_API_KEY in the environment instead of argv to avoid exposing it on the command line.

import { runChatTurn } from "../web/llm.js";
import { executeTool } from "../web/tools.js";

const baseUrl = (process.argv[2] || "http://127.0.0.1:1234/v1").replace(/\/+$/, "");
const token = process.argv[3] || process.env.LMSTUDIO_API_KEY || "";

// Deterministic unit checks first
const fixed = () => 0.0; // always roll minimum (1)
const r1 = executeTool("roll_dice", '{"count":10}', fixed);
if (r1.rolls.length !== 10 || r1.sum !== 10 || r1.average !== 1) {
  throw new Error("unit check failed: roll_dice 10x min: " + JSON.stringify(r1));
}
const bad = executeTool("hack_computer", "{}");
if (!bad.error) throw new Error("unit check failed: unknown tool not rejected");

console.log("Unit checks passed (bounds, average, unknown tool).");

const prompts = [
  "帮我投10个骰子，告诉我平均值",
  "投一个骰子看看运气",
  "帮我投5个20面骰子",
];

for (const p of prompts) {
  const events = [];
  const result = await runChatTurn({
    messages: [{ role: "user", content: p }],
    baseUrl,
    token,
    model: "granite-tiny",
    onToolEvent: (ev) => events.push(ev),
  });
  if (!events.length || !result.reply) {
    throw new Error("Integration check failed for prompt: " + p);
  }
  console.log("USER:", p);
  console.log("TOOL:", JSON.stringify(events.map((e) => e.result)));
  console.log("REPLY:", result.reply);
  console.log("-".repeat(50));
}
console.log("PASS: browser llm.js + tools.js loop verified against", baseUrl);
