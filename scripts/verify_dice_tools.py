#!/usr/bin/env python3
"""Verify LM Studio + Granite tool calling with the Taskmaster roll_dice contract.

Usage:
    python3 scripts/verify_dice_tools.py [base_url]
    TASKMASTER_API_KEY=<token> python3 scripts/verify_dice_tools.py https://host/taskmaster

base_url may be either the root server URL (http://192.168.1.6:1234) or one ending in /v1.
Python standard library only.
"""

import json
import os
import random
import sys
import urllib.request

raw_base = (sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:1234").rstrip("/")
BASE = raw_base if raw_base.endswith("/v1") else raw_base + "/v1"
API_KEY = os.environ.get("TASKMASTER_API_KEY", "")
MODEL = os.environ.get("TASKMASTER_MODEL", "granite-tiny")

TOOLS = [{
    "type": "function",
    "function": {
        "name": "roll_dice",
        "description": "Roll N fair dice (default 6-sided). Returns individual rolls and arithmetic mean.",
        "parameters": {
            "type": "object",
            "properties": {
                "count": {"type": "integer", "minimum": 1, "maximum": 100},
                "sides": {"type": "integer", "minimum": 2, "maximum": 1000, "default": 6},
            },
            "required": ["count"],
        },
    },
}]


def execute_tool(name, args):
    if name != "roll_dice":
        return {"error": "unknown tool " + str(name)}
    count = max(1, min(100, int(args.get("count", 1))))
    sides = max(2, min(1000, int(args.get("sides", 6))))
    rolls = [random.randint(1, sides) for _ in range(count)]
    return {
        "count": count,
        "sides": sides,
        "rolls": rolls,
        "sum": sum(rolls),
        "average": round(sum(rolls) / len(rolls), 4),
    }


def chat(messages):
    body = {
        "model": MODEL,
        "messages": messages,
        "tools": TOOLS,
        "tool_choice": "auto",
        "temperature": 0.2,
    }
    headers = {"Content-Type": "application/json"}
    if API_KEY:
        headers["Authorization"] = "Bearer " + API_KEY
    req = urllib.request.Request(
        BASE + "/chat/completions",
        data=json.dumps(body).encode(),
        headers=headers,
    )
    with urllib.request.urlopen(req, timeout=180) as r:
        return json.load(r)["choices"][0]["message"]


def main():
    prompts = [
        "帮我投10个骰子，告诉我平均值",
        "投一个骰子看看运气",
        "帮我投5个20面骰子",
    ]
    for user_prompt in prompts:
        messages = [
            {
                "role": "system",
                "content": "你是 Taskmaster，一个会掷骰子的 AI 助手。需要掷骰子时调用工具，拿到结果后用简短自然的中文回复。",
            },
            {"role": "user", "content": user_prompt},
        ]
        m1 = chat(messages)
        print("USER:", user_prompt)
        print("STEP1 tool_calls:", json.dumps(m1.get("tool_calls"), ensure_ascii=False))
        if not m1.get("tool_calls"):
            raise SystemExit("FAIL: model did not emit tool_calls")
        messages.append(m1)
        for tc in m1["tool_calls"]:
            fn = tc["function"]
            result = execute_tool(fn["name"], json.loads(fn["arguments"] or "{}"))
            print("EXECUTED:", json.dumps(result))
            messages.append({
                "role": "tool",
                "tool_call_id": tc["id"],
                "name": fn["name"],
                "content": json.dumps(result),
            })
        m2 = chat(messages)
        if not m2.get("content"):
            raise SystemExit("FAIL: empty final assistant reply")
        print("FINAL:", m2["content"])
        print("=" * 50)
    print("PASS: all tool-calling loops completed.")


if __name__ == "__main__":
    main()
