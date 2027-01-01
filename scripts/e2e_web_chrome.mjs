// Headless Chrome E2E for Taskmaster web (zero npm dependencies, uses Node built-in WebSocket + CDP).
// Usage: node scripts/e2e_web_chrome.mjs <url> <expectedToken> <outPngPath>

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

const URL_TO_TEST = process.argv[2] || "http://127.0.0.1:18081/taskmaster/";
const TOKEN = process.argv[3] || "test-token";
const OUT_PNG = process.argv[4] || path.resolve("web_e2e.png");
const CHROME = "C:/Program Files/Google/Chrome/Application/chrome.exe";
const PORT = 9223;

const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "tm-chrome-"));
const chrome = spawn(CHROME, [
  "--headless=new",
  "--disable-gpu",
  "--no-proxy-server",
  "--no-first-run",
  "--no-default-browser-check",
  `--remote-debugging-port=${PORT}`,
  `--user-data-dir=${profileDir}`,
  "--window-size=1000,1100",
  "about:blank",
], { stdio: "ignore" });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function getTargetWs() {
  for (let i = 0; i < 40; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}/json`);
      const list = await res.json();
      const page = list.find((t) => t.type === "page");
      if (page) return page.webSocketDebuggerUrl;
    } catch {}
    await sleep(250);
  }
  throw new Error("Chrome DevTools endpoint not reachable");
}

let nextId = 1;
function makeClient(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const pending = new Map();
    ws.onmessage = (ev) => {
      const data = JSON.parse(ev.data);
      if (data.id && pending.has(data.id)) {
        const { resolve: r, reject: rej } = pending.get(data.id);
        pending.delete(data.id);
        data.error ? rej(new Error(JSON.stringify(data.error))) : r(data.result);
      }
    };
    ws.onerror = (e) => reject(new Error("WS error"));
    ws.onopen = () => resolve({
      send(method, params = {}) {
        const id = nextId++;
        return new Promise((r, rej) => {
          pending.set(id, { resolve: r, reject: rej });
          ws.send(JSON.stringify({ id, method, params }));
        });
      },
      close: () => ws.close(),
    });
  });
}

async function main() {
  const wsUrl = await getTargetWs();
  const client = await makeClient(wsUrl);
  await client.send("Page.enable");
  await client.send("Runtime.enable");
  await client.send("Emulation.setDeviceMetricsOverride", {
    width: 960, height: 1100, deviceScaleFactor: 2, mobile: false,
  });

  const evalJs = async (expression) => {
    const res = await client.send("Runtime.evaluate", {
      expression, awaitPromise: true, returnByValue: true,
    });
    if (res.exceptionDetails) throw new Error(JSON.stringify(res.exceptionDetails));
    return res.result.value;
  };

  await client.send("Page.navigate", { url: URL_TO_TEST });
  await sleep(1200);
  await evalJs(`localStorage.setItem("taskmaster.cfg.v1", JSON.stringify({token: ${JSON.stringify(TOKEN)}, baseUrl: "", model: "granite-tiny"})); location.reload(); true`);
  await sleep(2000);

  const status = await evalJs(`document.getElementById("status-pill").textContent`);
  console.log("Status pill:", status);
  if (!status.includes("在线")) throw new Error("Page did not come online: " + status);

  // Click the 10-dice quick chip like a real user.
  await evalJs(`Array.from(document.querySelectorAll(".chip[data-prompt]")).find(b => b.textContent.includes("10")).click(); true`);

  let ok = false;
  for (let i = 0; i < 60; i++) {
    await sleep(1500);
    const state = await evalJs(`(() => {
      const dice = document.querySelectorAll(".tool-card .die").length;
      const bubbles = Array.from(document.querySelectorAll(".msg-row.assistant .bubble")).map(b => b.textContent);
      const last = bubbles[bubbles.length - 1] || "";
      return { dice, last };
    })()`);
    if (state.dice === 10 && state.last.length > 10 && !state.last.includes("正在") && !state.last.includes("思考中")) {
      console.log("Assistant final bubble:", state.last);
      ok = true;
      break;
    }
  }
  if (!ok) throw new Error("Timed out waiting for 10 dice + final answer in DOM");

  // Also send one normal non-tool message via input box to test plain chat.
  await evalJs(`(() => {
    const input = document.getElementById("input");
    input.value = "用一句话夸一下今天的运气";
    document.getElementById("composer").dispatchEvent(new Event("submit", {cancelable: true}));
    return true;
  })()`);
  for (let i = 0; i < 40; i++) {
    await sleep(1200);
    const done = await evalJs(`(() => {
      const rows = document.querySelectorAll(".msg-row");
      const last = rows[rows.length - 1];
      return last && last.classList.contains("assistant") ? last.textContent : "";
    })()`);
    if (done && done.length > 12 && !done.includes("思考中") && !done.includes("正在整理") && !done.includes("正在")) {
      console.log("Plain chat reply OK:", done.slice(0, 60));
      break;
    }
  }

  await evalJs(`document.getElementById("chat").scrollTop = 0; true`);
  await sleep(500);
  const shot = await client.send("Page.captureScreenshot", { format: "png" });
  fs.mkdirSync(path.dirname(OUT_PNG), { recursive: true });
  fs.writeFileSync(OUT_PNG, Buffer.from(shot.data, "base64"));
  console.log("Screenshot saved:", OUT_PNG);

  client.close();
  chrome.kill();
}

main().catch((err) => {
  console.error("E2E FAILED:", err);
  chrome.kill();
  process.exit(1);
});
