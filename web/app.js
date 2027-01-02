// UI layer only: DOM rendering, localStorage persistence, Pocket ID session lifecycle, event wiring.

import { runChatTurn, checkBackend } from "./llm.js";
import {
  createPkcePair,
  randomUrlSafe,
  buildAuthorizeUrl,
  exchangeCodeForTokens,
  refreshAccessToken,
  revokeToken,
  isSessionUsable,
  buildRedirectUri,
} from "./auth.js";

const LS_CFG = "taskmaster.cfg.v1";
const LS_HIST = "taskmaster.history.v1";
const LS_SESSION = "taskmaster.oidc.v1";
const SS_PKCE = "taskmaster.pkce.v1";
const MAX_STORED_MESSAGES = 40;

const $ = (id) => document.getElementById(id);
const chatEl = $("chat");
const inputEl = $("input");
const sendBtn = $("btn-send");
const statusPill = $("status-pill");

let busy = false;
let cfg = loadCfg();
let history = loadHistory();
let authConfig = null;
let session = loadSession();
let refreshPromise = null;
let loginNotice = "";
let appRenderedOnce = false;
const DEFAULT_LOGIN_HINT = "本应用需要登录后才能查看和使用。通过 Pocket ID 验证身份（指纹、人脸、PIN 或硬件安全密钥），无需密码。";

function loadCfg() {
  try {
    const raw = JSON.parse(localStorage.getItem(LS_CFG) || "{}");
    return { baseUrl: raw.baseUrl || "", model: raw.model || "granite-tiny" };
  } catch {
    return { baseUrl: "", model: "granite-tiny" };
  }
}

function saveCfg() {
  try { localStorage.setItem(LS_CFG, JSON.stringify(cfg)); } catch {}
}

function loadSession() {
  try {
    const s = JSON.parse(localStorage.getItem(LS_SESSION) || "null");
    return s && typeof s.accessToken === "string" ? s : null;
  } catch {
    return null;
  }
}

function saveSession(next) {
  session = next;
  try {
    if (session) localStorage.setItem(LS_SESSION, JSON.stringify(session));
    else localStorage.removeItem(LS_SESSION);
  } catch {}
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
  try { localStorage.setItem(LS_HIST, JSON.stringify(history.slice(-MAX_STORED_MESSAGES))); } catch {}
}

function effectiveBaseUrl() {
  if (cfg.baseUrl) return cfg.baseUrl.replace(/\/+$/, "");
  return new URL("./v1", window.location.href).toString().replace(/\/+$/, "");
}

function defaultApiConfigUrl() {
  return new URL("./api/auth-config", window.location.href).toString();
}

async function loadAuthConfig() {
  const res = await fetch(defaultApiConfigUrl(), { headers: { Accept: "application/json" } });
  if (!res.ok) throw new Error(`认证配置接口返回 HTTP ${res.status}`);
  authConfig = await res.json();
  return authConfig;
}

function escapeHtml(s) {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function renderDiceCard(ev) {
  const details = document.createElement("details");
  details.className = "tool-card";
  details.open = true;
  details.innerHTML = `<summary>🎲 工具调用 · ${escapeHtml(ev.name)}</summary>
    <div class="tool-body">
      <div class="tool-args">参数: ${escapeHtml(ev.arguments || "{}")}</div>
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
  for (const ev of toolEvents) row.appendChild(renderDiceCard(ev));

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
      ${session ? "试试下面的快捷按钮，或者直接说“帮我掷10个骰子看看平均值”。" : "登录后即可开始对话。"}
    </div>`;
    return;
  }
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
  if (pendingTools.length) appendBubble("assistant", "（上次会话中断在工具调用）", pendingTools);
}

function updateAuthUi() {
  const loggedIn = Boolean(session);
  const loginScreen = $("login-screen");
  const appShell = $("app-shell");
  const userLabel = $("user-label");
  const logoutBtn = $("btn-logout");
  if (loginScreen) loginScreen.hidden = loggedIn;
  if (appShell) appShell.hidden = !loggedIn;
  userLabel.hidden = !loggedIn;
  logoutBtn.hidden = !loggedIn;
  if (loggedIn) {
    userLabel.textContent = session.user?.name || "已登录";
    if (!appRenderedOnce) {
      renderAll();
      appRenderedOnce = true;
    }
  } else {
    // Never leave chat content or dialogs in the rendered DOM behind the login screen.
    chatEl.innerHTML = "";
    appRenderedOnce = false;
    const dlg = $("settings-dialog");
    if (dlg && dlg.open) dlg.close();
    const hint = $("login-hint");
    if (hint) hint.textContent = loginNotice || DEFAULT_LOGIN_HINT;
  }
  const savedLabel = $("cfg-user");
  if (savedLabel) savedLabel.textContent = loggedIn ? `已登录：${session.user?.name || ""}（Pocket ID）` : "未登录（Pocket ID）";
}

function setStatus(text, cls) {
  statusPill.textContent = text;
  statusPill.className = `status-pill${cls ? " " + cls : ""}`;
}

async function getAccessToken({ forceRefresh = false } = {}) {
  if (!session || !authConfig) return "";
  if (!forceRefresh && isSessionUsable(session)) return session.accessToken;
  if (!session.refreshToken) return "";
  if (!refreshPromise) {
    refreshPromise = refreshAccessToken({
      tokenEndpoint: authConfig.tokenEndpoint,
      clientId: authConfig.clientId,
      refreshToken: session.refreshToken,
    })
      .then((next) => { saveSession(next); return next.accessToken; })
      .catch(() => { saveSession(null); return ""; })
      .finally(() => { refreshPromise = null; });
  }
  return refreshPromise;
}

async function callWithAuth(callFn) {
  const token = await getAccessToken();
  if (!token) {
    saveSession(null);
    updateAuthUi();
    throw new Error("请先使用 Pocket ID 登录");
  }
  try {
    return await callFn(token);
  } catch (err) {
    if (!/HTTP 401/.test(err.message)) throw err;
    const refreshed = await getAccessToken({ forceRefresh: true });
    if (!refreshed) {
      saveSession(null);
      updateAuthUi();
      throw new Error("登录已过期，请重新登录");
    }
    return callFn(refreshed);
  }
}

async function refreshStatus() {
  if (!session) {
    setStatus("未登录", "offline");
    return;
  }
  setStatus("连接中…", "");
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 10000);
    await callWithAuth((token) => checkBackend(effectiveBaseUrl(), token, ctrl.signal));
    clearTimeout(timer);
    setStatus(`在线 · ${cfg.model}`, "online");
  } catch (err) {
    if (!session) setStatus("未登录", "offline");
    else setStatus("离线 · 检查设置", "offline");
  }
}

async function startLogin() {
  loginNotice = "";
  if (!authConfig) {
    try { await loadAuthConfig(); } catch (err) {
      loginNotice = `无法加载登录配置：${err.message}`;
      $("login-hint").textContent = loginNotice;
      return;
    }
  }
  const redirectUri = buildRedirectUri(window.location);
  const { codeVerifier, codeChallenge } = await createPkcePair();
  const state = randomUrlSafe(32);
  try {
    sessionStorage.setItem(SS_PKCE, JSON.stringify({ codeVerifier, state, redirectUri }));
  } catch {
    $("login-hint").textContent = "当前浏览器禁用了会话存储，无法安全登录。";
    return;
  }
  window.location.assign(buildAuthorizeUrl({
    authorizationEndpoint: authConfig.authorizationEndpoint,
    clientId: authConfig.clientId,
    redirectUri,
    scopes: authConfig.scopes,
    state,
    codeChallenge,
  }));
}

async function handleOAuthCallback() {
  const params = new URLSearchParams(window.location.search);
  if (!params.has("code") && !params.has("error")) return false;
  let pending = null;
  try { pending = JSON.parse(sessionStorage.getItem(SS_PKCE) || "null"); } catch {}
  const cleanUrl = window.location.pathname;
  window.history.replaceState({}, document.title, cleanUrl);

  if (params.get("error")) {
    loginNotice = `Pocket ID 登录失败：${params.get("error_description") || params.get("error")}`;
    return false;
  }
  if (!pending || params.get("state") !== pending.state) {
    loginNotice = "登录状态校验失败（state 不匹配或已过期），请重新点击登录。";
    return false;
  }
  try {
    if (!authConfig) await loadAuthConfig();
    const next = await exchangeCodeForTokens({
      tokenEndpoint: authConfig.tokenEndpoint,
      clientId: authConfig.clientId,
      code: params.get("code"),
      redirectUri: pending.redirectUri,
      codeVerifier: pending.codeVerifier,
    });
    saveSession(next);
    try { sessionStorage.removeItem(SS_PKCE); } catch {}
    return true;
  } catch (err) {
    loginNotice = `登录换票失败：${err.message}`;
    return false;
  }
}

async function logout() {
  if (session && authConfig) {
    await revokeToken({
      revocationEndpoint: authConfig.revocationEndpoint,
      clientId: authConfig.clientId,
      token: session.refreshToken || session.accessToken,
    });
  }
  saveSession(null);
  updateAuthUi();
  setStatus("未登录", "offline");
}

async function sendText(text) {
  const trimmed = text.trim();
  if (!trimmed || busy) return;
  if (!session) {
    loginNotice = "请先使用 Pocket ID 登录后再操作。";
    updateAuthUi();
    setStatus("未登录", "offline");
    return;
  }
  busy = true;
  sendBtn.disabled = true;
  if (!chatEl.querySelector(".msg-row")) chatEl.innerHTML = "";

  appendBubble("user", trimmed);
  history.push({ role: "user", content: trimmed });
  saveHistory();

  const toolEvents = [];
  const thinkingRow = document.createElement("div");
  thinkingRow.className = "msg-row assistant thinking";
  thinkingRow.innerHTML = `<div class="bubble">思考中…</div>`;
  chatEl.appendChild(thinkingRow);
  chatEl.scrollTop = chatEl.scrollHeight;

  try {
    const result = await callWithAuth((token) => runChatTurn({
      messages: history,
      baseUrl: effectiveBaseUrl(),
      token,
      model: cfg.model,
      onToolEvent: (ev) => {
        toolEvents.push(ev);
        const b = thinkingRow.querySelector(".bubble");
        thinkingRow.insertBefore(renderDiceCard(ev), b);
        b.textContent = `已执行 ${ev.name}，正在整理结果…`;
        chatEl.scrollTop = chatEl.scrollHeight;
      },
    }));
    thinkingRow.remove();
    history = result.messages;
    appendBubble("assistant", result.reply, toolEvents);
    saveHistory();
    setStatus(`在线 · ${cfg.model}`, "online");
  } catch (err) {
    thinkingRow.querySelector(".bubble").textContent = `出错了：${err.message}\n（可点右上角“设置”检查连接，或重新登录）`;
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

$("btn-login").addEventListener("click", startLogin);
$("btn-logout").addEventListener("click", logout);

const dialog = $("settings-dialog");
$("btn-settings").addEventListener("click", () => {
  $("cfg-base").value = cfg.baseUrl;
  $("cfg-model").value = cfg.model;
  $("cfg-user").textContent = session ? `已登录：${session.user?.name || ""}（Pocket ID）` : "未登录（Pocket ID）";
  $("test-result").textContent = "";
  dialog.showModal();
});

$("btn-test-conn").addEventListener("click", async (e) => {
  const btn = e.currentTarget;
  const base = ($("cfg-base").value.trim() || new URL("./v1", window.location.href).toString()).replace(/\/+$/, "");
  btn.disabled = true;
  $("test-result").textContent = "测试中…";
  try {
    await callWithAuth((token) => checkBackend(base, token));
    $("test-result").textContent = "连接成功！模型列表已返回。";
  } catch (err) {
    $("test-result").textContent = `连接失败：${err.message}（请勿连续重试）`;
  } finally {
    setTimeout(() => { btn.disabled = false; }, 3000);
  }
});

$("btn-save-settings").addEventListener("click", (e) => {
  e.preventDefault();
  cfg = { baseUrl: $("cfg-base").value.trim(), model: $("cfg-model").value.trim() || "granite-tiny" };
  saveCfg();
  dialog.close();
  refreshStatus();
});

async function init() {
  updateAuthUi();
  try {
    await loadAuthConfig();
  } catch (err) {
    loginNotice = `认证服务未配置或网关未运行：${err.message}`;
    $("login-hint").textContent = loginNotice;
  }
  const exchanged = await handleOAuthCallback();
  if (!exchanged && session && !isSessionUsable(session)) {
    const token = await getAccessToken({ forceRefresh: true });
    if (!token) saveSession(null);
  }
  updateAuthUi();
  refreshStatus();
}

init();
