// UI layer only: DOM rendering, localStorage persistence, event wiring.

import { runChatTurn, checkBackend } from "./llm.js";

const LS_CFG = "taskmaster.cfg.v1";
const LS_HIST = "taskmaster.history.v1";
const MAX_STORED_MESSAGES = 40;

const $ = (id) => document.getElementById(id);
const chatEl = $("chat");
const inputEl = $("input");
const sendBtn = $("btn-send");
const statusPill = $("status-pill");

let busy = false;
let toolCardsForTurn = [];
let cfg = loadCfg();
let history = loadHistory();

function loadCfg() {
  try {
    const raw = JSON.parse(localStorage.getItem(LS_CFG) || "{}");
    return {
      token: raw.token || "",
      baseUrl: raw.baseUrl || "",
      model: raw.model || "granite-tiny",
    };
  } catch {
    return { token: "", baseUrl: "", model: "granite-tiny" };
  }
}

function saveCfg() {
  try {
    localStorage.setItem(LS_CFG, JSON.stringify(cfg));
  } catch {
    // Storage unavailable (private mode / restricted context) — keep in-memory cfg only.
  }
}

function loadHistory() {
  try {
    const arr = JSON.parse(localStorage.getItem(LS_HIST) || "[]");
    return Array.isArray(arr) ? arr : [];
  } catch {
    return [];
  }
}

function saveHistory() {
  try {
    localStorage.setItem(LS_HIST, JSON.stringify(history.slice(-MAX_STORED_MESSAGES)));
  } catch {
    // Ignore quota / restricted storage errors so chat still works in memory.
  }
}

function effectiveBaseUrl() {
  if (cfg.baseUrl) return cfg.baseUrl.replace(/\/+$/, "");
  const u = new URL("./v1", window.location.href);
  return u.toString().replace(/\/+$/, "");
}

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function renderDiceCard(ev) {
  const details = document.createElement("details");
  details.className = "tool-card";
  details.open = true;
  const argsPreview = escapeHtml(ev.arguments || "{}");
  details.innerHTML = `<summary>🎲 工具调用 · ${escapeHtml(ev.name)}</summary>
    <div class="tool-body">
      <div class="tool-args">参数: ${argsPreview}</div>
      <div class="dice-host"></div>
    </div>`;
  const host = details.querySelector(".dice-host");
  if (ev.result && Array.isArray(ev.result.rolls)) {
    const row = document.createElement("div");
    row.className = "dice-row";
    for (const val of ev.result.rolls) {
      const d = document.createElement("div");
      d.className = "die";
      d.textContent = val;
      row.appendChild(d);
    }
    host.appendChild(row);
    const stats = document.createElement("div");
    stats.className = "tool-stats";
    stats.innerHTML = `共 <b>${ev.result.count}</b> 个 ${ev.result.sides} 面骰子 · 总和 <b>${ev.result.sum}</b> · 平均 <b>${ev.result.average}</b>`;
    host.appendChild(stats);
  } else {
    host.textContent = JSON.stringify(ev.result);
  }
  return details;
}

function appendBubble(role, text, toolEvents = []) {
  const row = document.createElement("div");
  row.className = `msg-row ${role}`;

  for (const ev of toolEvents) {
    row.appendChild(renderDiceCard(ev));
  }

  const bubble = document.createElement("div");
  bubble.className = "bubble";
  bubble.textContent = text;
  row.appendChild(bubble);

  const meta = document.createElement("div");
  meta.className = "msg-meta";
  meta.textContent = role === "user" ? "你" : "Taskmaster";
  row.appendChild(meta);

  chatEl.appendChild(row);
  chatEl.scrollTop = chatEl.scrollHeight;
  return row;
}

function renderAll() {
  chatEl.innerHTML = "";
  const visible = history.filter(
    (m) => (m.role === "user" || m.role === "assistant") && typeof m.content === "string" && m.content
  );
  if (!visible.length) {
    chatEl.innerHTML = `<div class="empty-state">
      <strong>🎲 Taskmaster</strong><br/>
      背后是你电脑上的 Granite 4.0 H Tiny（LM Studio）。<br/>
      试试下面的快捷按钮，或者直接说“帮我掷10个骰子看看平均值”。
    </div>`;
    return;
  }
  // Group tool events between user message and final assistant text for compact display.
  let pendingTools = [];
  for (const m of history) {
    if (m.role === "user" && m.content) {
      appendBubble("user", m.content, pendingTools);
      pendingTools = [];
    } else if (m.role === "assistant") {
      if (m.tool_calls && m.tool_calls.length) {
        for (const tc of m.tool_calls) {
          pendingTools.push({
            id: tc.id,
            name: tc.function?.name || "tool",
            arguments: tc.function?.arguments || "{}",
            result: null,
          });
        }
      } else if (m.content) {
        appendBubble("assistant", m.content, pendingTools);
        pendingTools = [];
      }
    } else if (m.role === "tool") {
      const match = [...pendingTools].reverse().find((t) => t.id === m.tool_call_id);
      if (match) {
        try { match.result = JSON.parse(m.content); } catch { match.result = m.content; }
      }
    }
  }
  if (pendingTools.length) {
    appendBubble("assistant", "（上次会话中断在工具调用）", pendingTools);
  }
}

async function refreshStatus() {
  if (!cfg.token) {
    // Never fire unauthenticated probes: cuteboi's CrowdSec bans IPs on repeated 401s.
    statusPill.textContent = "未设置令牌";
    statusPill.className = "status-pill offline";
    return;
  }
  statusPill.textContent = "连接中…";
  statusPill.className = "status-pill";
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 8000);
    await checkBackend(effectiveBaseUrl(), cfg.token, ctrl.signal);
    clearTimeout(timer);
    statusPill.textContent = `在线 · ${cfg.model}`;
    statusPill.className = "status-pill online";
  } catch (err) {
    statusPill.textContent = "离线 · 检查设置";
    statusPill.className = "status-pill offline";
  }
}

async function sendText(text) {
  const trimmed = text.trim();
  if (!trimmed || busy) return;
  busy = true;
  sendBtn.disabled = true;
  if (!chatEl.querySelector(".msg-row")) chatEl.innerHTML = "";

  appendBubble("user", trimmed);
  history.push({ role: "user", content: trimmed });
  saveHistory();

  const toolEvents = [];
  const thinkingRow = document.createElement("div");
  thinkingRow.className = "msg-row assistant";
  thinkingRow.innerHTML = `<div class="bubble">思考中…</div>`;
  chatEl.appendChild(thinkingRow);
  chatEl.scrollTop = chatEl.scrollHeight;

  try {
    const result = await runChatTurn({
      messages: history,
      baseUrl: effectiveBaseUrl(),
      token: cfg.token,
      model: cfg.model,
      onToolEvent: (ev) => {
        toolEvents.push(ev);
        const b = thinkingRow.querySelector(".bubble");
        thinkingRow.insertBefore(renderDiceCard(ev), b);
        b.textContent = `已执行 ${ev.name}，正在整理结果…`;
        chatEl.scrollTop = chatEl.scrollHeight;
      },
    });
    thinkingRow.remove();
    history = result.messages;
    appendBubble("assistant", result.reply, toolEvents);
    saveHistory();
    statusPill.textContent = `在线 · ${cfg.model}`;
    statusPill.className = "status-pill online";
  } catch (err) {
    thinkingRow.querySelector(".bubble").textContent = `出错了：${err.message}\n（点右上角“设置”检查令牌或连接）`;
    refreshStatus();
  } finally {
    busy = false;
    sendBtn.disabled = false;
    inputEl.focus();
  }
}

$("composer").addEventListener("submit", (e) => {
  e.preventDefault();
  const val = inputEl.value;
  inputEl.value = "";
  inputEl.style.height = "auto";
  sendText(val);
});

inputEl.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    const val = inputEl.value;
    inputEl.value = "";
    sendText(val);
  }
});

inputEl.addEventListener("input", () => {
  inputEl.style.height = "auto";
  inputEl.style.height = Math.min(inputEl.scrollHeight, 120) + "px";
});

document.querySelectorAll(".chip[data-prompt]").forEach((btn) => {
  btn.addEventListener("click", () => sendText(btn.dataset.prompt));
});

$("btn-clear").addEventListener("click", () => {
  if (busy) return;
  if (confirm("清空当前对话记录？")) {
    history = [];
    saveHistory();
    renderAll();
  }
});

const dialog = $("settings-dialog");
$("btn-settings").addEventListener("click", () => {
  $("cfg-token").value = cfg.token;
  $("cfg-base").value = cfg.baseUrl;
  $("cfg-model").value = cfg.model;
  $("test-result").textContent = "";
  dialog.showModal();
});

$("btn-test-conn").addEventListener("click", async (e) => {
  const btn = e.currentTarget;
  const base = ($("cfg-base").value.trim() || new URL("./v1", window.location.href).toString()).replace(/\/+$/, "");
  btn.disabled = true;
  $("test-result").textContent = "测试中…";
  try {
    await checkBackend(base, $("cfg-token").value.trim());
    $("test-result").textContent = "连接成功！模型列表已返回。";
  } catch (err) {
    $("test-result").textContent = `连接失败：${err.message}（请勿连续重试，服务器有 CrowdSec 防爆破封禁）`;
  } finally {
    setTimeout(() => { btn.disabled = false; }, 3000);
  }
});

$("btn-save-settings").addEventListener("click", (e) => {
  e.preventDefault();
  cfg = {
    token: $("cfg-token").value.trim(),
    baseUrl: $("cfg-base").value.trim(),
    model: $("cfg-model").value.trim() || "granite-tiny",
  };
  saveCfg();
  dialog.close();
  refreshStatus();
});

// Allow #token=... once for bookmark/QR convenience (works on cold start AND if page is
// already open via hashchange). Fragments are never sent to server or Caddy access logs.
function consumeHashToken() {
  const hashToken = new URLSearchParams(window.location.hash.replace(/^#/, "")).get("token");
  if (!hashToken) return false;
  cfg.token = hashToken;
  saveCfg();
  window.history.replaceState({}, document.title, window.location.pathname);
  return true;
}

const legacyQueryToken = new URLSearchParams(window.location.search).get("token");
if (legacyQueryToken) {
  cfg.token = legacyQueryToken;
  saveCfg();
  window.history.replaceState({}, document.title, window.location.pathname);
}
if (consumeHashToken()) {
  refreshStatus();
}
window.addEventListener("hashchange", () => {
  if (consumeHashToken()) refreshStatus();
});

renderAll();
refreshStatus();
