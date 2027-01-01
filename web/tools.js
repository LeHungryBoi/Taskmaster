// Pure tool definitions and execution for Taskmaster.
// No DOM imports here so this module can also be unit-tested in Node.

export const TOOL_SPECS = [
  {
    type: "function",
    function: {
      name: "roll_dice",
      description:
        "Roll N fair dice (default 6-sided). Returns individual rolls, sum, and arithmetic mean.",
      parameters: {
        type: "object",
        properties: {
          count: {
            type: "integer",
            minimum: 1,
            maximum: 100,
            description: "Number of dice to roll (e.g. 1 or 10)",
          },
          sides: {
            type: "integer",
            minimum: 2,
            maximum: 1000,
            default: 6,
            description: "Sides per die, default 6",
          },
        },
        required: ["count"],
      },
    },
  },
];

function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

/**
 * Execute a declared tool by name. Never throws on bad model input;
 * returns an object that serializes cleanly into a tool message.
 */
export function executeTool(name, rawArgs, rng = Math.random) {
  if (name !== "roll_dice") {
    return { error: `unknown tool "${name}"`, available: ["roll_dice"] };
  }

  let args = rawArgs;
  if (typeof rawArgs === "string") {
    try {
      args = rawArgs.trim() ? JSON.parse(rawArgs) : {};
    } catch {
      return { error: "arguments must be valid JSON" };
    }
  }
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    return { error: "arguments must be a JSON object" };
  }

  const count = clampInt(args.count, 1, 100, 1);
  const sides = clampInt(args.sides, 2, 1000, 6);
  const rolls = Array.from({ length: count }, () =>
    Math.floor(rng() * sides) + 1
  );
  const sum = rolls.reduce((a, b) => a + b, 0);
  const average = Math.round((sum / count) * 10000) / 10000;
  return { count, sides, rolls, sum, average };
}

export const SYSTEM_PROMPT = [
  "你是 Taskmaster，一个简洁、有趣的 AI 助手，内置掷骰子工具 roll_dice。",
  "当用户要求掷骰子、投骰子、摇骰子或算骰子平均值时，必须调用 roll_dice 工具获取真实随机结果，不要自己编造数字。",
  "拿到工具返回的 rolls/sum/average 后用自然简洁的中文总结结果（可列出点数、总和、平均值）。",
].join("\n");
