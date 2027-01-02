// End-to-end browser test with a real WebAuthn passkey (Chrome CDP virtual authenticator, zero npm deps).
// Proves: passkey enrollment -> fresh passkey login to Taskmaster -> PKCE code exchange ->
// Pocket ID access token verified by gateway -> LM Studio call (API key server-side) -> roll_dice cards.
//
// Usage:
//   node scripts/e2e_pocketid_chrome.mjs <e2e-config.json> [outScreenshotPng]
// e2e-config.json: { "pocketIdOrigin": "http://localhost:14111", "oneTimeToken": "<code>", "appUrl": "http://localhost:18081/" }

import { spawn, execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import net from "node:net";

const cfgPath = process.argv[2];
const outPng = process.argv[3] || path.resolve(".local", "e2e-pocketid.png");
if (!cfgPath) {
  console.error("Usage: node scripts/e2e_pocketid_chrome.mjs <e2e-config.json> [outPng]");
  process.exit(2);
}
const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
const CHROME = process.env.CHROME_BIN || "C:/Program Files/Google/Chrome/Application/chrome.exe";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });
}

async function launchChrome(port, profileDir) {
  const proc = spawn(CHROME, [
    "--headless=new", "--disable-gpu", "--no-proxy-server", "--no-first-run", "--no-default-browser-check",
    `--remote-debugging-port=${port}`, `--user-data-dir=${profileDir}`, "--window-size=1000,1100", "about:blank",
  ], { stdio: "ignore" });
  for (let i = 0; i < 60; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
      const page = list.find((t) => t.type === "page");
      if (page) return { proc, wsUrl: page.webSocketDebuggerUrl };
    } catch {}
    await sleep(200);
  }
  throw new Error("Chrome CDP endpoint unreachable");
}

function connectCdp(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let nextId = 1;
    const pending = new Map();
    const events = [];
    ws.onmessage = (ev) => {
      const data = JSON.parse(ev.data);
      if (data.method) events.push(data);
      if (data.id && pending.has(data.id)) {
        const p = pending.get(data.id);
        pending.delete(data.id);
        data.error ? p.reject(new Error(JSON.stringify(data.error))) : p.resolve(data.result);
      }
    };
    ws.onopen = () => resolve({
      events,
      send(method, params = {}) {
        const id = nextId++;
        return new Promise((r, rej) => { pending.set(id, { resolve: r, reject: rej }); ws.send(JSON.stringify({ id, method, params })); });
      },
      close() { try { ws.close(); } catch {} },
    });
    ws.onerror = () => reject(new Error("CDP WebSocket error"));
  });
}

async function main() {
  const port = await getFreePort();
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "tm-pid-e2e-"));
  const { proc, wsUrl } = await launchChrome(port, profileDir);
  const c = await connectCdp(wsUrl);
  const evalJs = async (expression) => {
    const r = await c.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error("Page JS exception: " + JSON.stringify(r.exceptionDetails.exception?.description || r.exceptionDetails.text));
    return r.result?.value;
  };

  let ephemeralUserId = null;
  try {
    await c.send("Page.enable");
    await c.send("Runtime.enable");
    await c.send("Network.enable");
    await c.send("WebAuthn.enable");
    const { authenticatorId } = await c.send("WebAuthn.addVirtualAuthenticator", {
      options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, automaticPresenceSimulation: true },
    });
    await c.send("WebAuthn.setUserVerified", { authenticatorId, isUserVerified: true });

    // --- Step 1: bootstrap first passkey using Pocket ID's one-time login code ---
    let oneTimeToken = cfg.oneTimeToken;
    const mgmtApi = async (method, route, body) => {
      const r = await fetch(cfg.pocketIdOrigin.replace("localhost", "127.0.0.1") + route, {
        method,
        headers: { "X-API-Key": cfg.adminApiKey, "Content-Type": "application/json" },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      if (!r.ok && r.status !== 204) throw new Error(`Mgmt API ${method} ${route} -> HTTP ${r.status}: ${(await r.text()).slice(0, 200)}`);
      return r.status === 204 ? null : r.json();
    };
    if (cfg.adminApiKey) {
      const gRes = await mgmtApi("GET", `/api/admin/user-groups?search=${encodeURIComponent(cfg.groupName || "taskmaster-users")}`);
      const groups = Array.isArray(gRes) ? gRes : gRes.data;
      const group = groups.find((g) => g.name === (cfg.groupName || "taskmaster-users"));
      if (!group) throw new Error("Allowed group not found; run setup-pocket-id.mjs first");
      const uname = "e2e_" + Date.now().toString(36).slice(-7);
      const newUser = await mgmtApi("POST", "/api/admin/users", {
        username: uname, email: `${uname}@example.com`, emailVerified: true, isAdmin: false, userGroupIds: [group.id],
      });
      ephemeralUserId = newUser.id;
      const detail = await mgmtApi("GET", `/api/admin/user-groups/${group.id}`);
      const ids = new Set((detail.users || []).map((u) => u.id || u));
      ids.add(ephemeralUserId);
      await mgmtApi("PUT", `/api/admin/user-groups/${group.id}/users`, { userIds: [...ids] });
      const oat = await mgmtApi("POST", `/api/admin/users/${ephemeralUserId}/one-time-access-token`, { ttl: "1h" });
      oneTimeToken = oat.token;
      console.log("Created ephemeral test user:", uname);
    }

    await c.send("Page.navigate", { url: cfg.pocketIdOrigin + "/" });
    await sleep(2000);
    const exchangeStatus = await evalJs(
      `fetch('/api/one-time-access-token', { method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({ token: ${JSON.stringify(oneTimeToken || "")} }) }).then(r => r.status)`
    );
    if (exchangeStatus !== 200) throw new Error("One-time login exchange failed: HTTP " + exchangeStatus);

    const registerFinishOk = () => c.events.some((e) =>
      e.method === "Network.responseReceived" &&
      e.params.response.url.includes("/webauthn/register/finish") &&
      e.params.response.status === 200
    );

    await c.send("Page.navigate", { url: cfg.pocketIdOrigin + "/settings/account" });
    let clickedOnce = false;
    for (let i = 0; i < 40; i++) {
      await sleep(500);
      await c.send("WebAuthn.setUserVerified", { authenticatorId, isUserVerified: true }).catch(() => {});
      if (registerFinishOk()) break;
      const state = await evalJs(`({
        url: location.href,
        buttons: Array.from(document.querySelectorAll('button')).map(b => b.innerText.trim()),
      })`);
      const needsClick = state.url.includes("/signup/add-passkey") || state.buttons.some((b) => /add passkey/i.test(b));
      if (needsClick && (!clickedOnce || i % 8 === 0)) {
        const clicked = await evalJs(`(() => {
          const btns = Array.from(document.querySelectorAll('button')).filter(x => !x.disabled);
          const b = btns.find(x => /^\\s*(add passkey|try again)\\s*$/i.test(x.innerText)) || btns.find(x => /add passkey|添加.*passkey/i.test(x.innerText));
          if (b) { b.click(); return true; }
          return false;
        })()`);
        if (clicked) clickedOnce = true;
      }
    }
    await sleep(1500);
    if (!registerFinishOk()) {
      throw new Error("Passkey registration did not complete (no 200 from /webauthn/register/finish). Page text: " + (await evalJs("document.body.innerText.slice(0,400)")));
    }
    console.log("PASS: Passkey registered with Pocket ID (virtual authenticator).");

    // --- Step 2: clear session cookies to test real passkey login from logged-out state ---
    await c.send("Network.clearBrowserCookies");
    const meAfterClear = await evalJs(`fetch(${JSON.stringify(cfg.pocketIdOrigin + "/api/users/me")}, { credentials: "include" }).then(r => r.status).catch(() => 0)`);
    if (meAfterClear !== 401) throw new Error("Expected 401 after clearing cookies, got " + meAfterClear);

    // --- Step 3: open Taskmaster logged out -> ONLY login screen is visible ---
    await c.send("Page.navigate", { url: cfg.appUrl });
    await sleep(2500);
    const initialUi = await evalJs(`(() => {
      const login = document.getElementById('login-screen');
      const shell = document.getElementById('app-shell');
      return {
        loginVisible: !login.hidden && login.getClientRects().length > 0,
        shellHidden: shell.hidden,
        chatEmpty: document.getElementById('chat').childElementCount === 0,
        inputInvisible: document.getElementById('input').getClientRects().length === 0,
        settingsInvisible: document.getElementById('btn-settings').getClientRects().length === 0,
        dialogClosed: !document.getElementById('settings-dialog').open,
        pill: document.getElementById('status-pill').textContent,
        tokenInStorage: Boolean(localStorage.getItem('taskmaster.oidc.v1')),
      };
    })()`);
    assertCond(
      initialUi.loginVisible && initialUi.shellHidden && initialUi.chatEmpty &&
      initialUi.inputInvisible && initialUi.settingsInvisible && initialUi.dialogClosed &&
      initialUi.pill.includes("未登录") && !initialUi.tokenInStorage,
      "Logged-out state must show ONLY the login screen: " + JSON.stringify(initialUi)
    );
    console.log("PASS: Logged out shows ONLY full-screen login (no chat/input/settings in layout):", JSON.stringify(initialUi));
    const loginShot = await c.send("Page.captureScreenshot", { format: "png" });
    const loginPngPath = outPng.replace(/\.png$/i, "") + "-login.png";
    fs.writeFileSync(loginPngPath, Buffer.from(loginShot.data, "base64"));
    console.log("Login-only screenshot saved:", loginPngPath);

    const countApiRequests = () => c.events.filter((e) => e.method === "Network.requestWillBeSent" && new URL(e.params.request.url).pathname.includes("/v1/")).length;
    const apiReqBefore = countApiRequests();
    await sleep(1500);
    assertCond(countApiRequests() === apiReqBefore, "Must not make any /v1/ requests while logged out (CrowdSec safety)");

    // --- Step 4: click login, then sign in on Pocket ID with passkey ---
    await evalJs(`document.getElementById('btn-login').click()`);
    for (let i = 0; i < 40; i++) {
      await sleep(300);
      if ((await evalJs("location.href")).startsWith(cfg.pocketIdOrigin)) break;
    }

    // Click passkey sign-in button on Pocket ID login screen (if auto-prompt did not already run)
    for (let i = 0; i < 40; i++) {
      await sleep(800);
      await c.send("WebAuthn.setUserVerified", { authenticatorId, isUserVerified: true }).catch(() => {});
      const loc = await evalJs("location.href");
      if (loc.startsWith(new URL(cfg.appUrl).origin)) break;
      await evalJs(`(() => {
        const btns = Array.from(document.querySelectorAll('button')).filter(x => !x.disabled);
        const stay = btns.find(x => /^\\s*stay signed in\\s*$/i.test(x.innerText));
        if (stay) { stay.click(); return; }
        const b = btns.find(x => /^\\s*sign in with passkey\\s*$/i.test(x.innerText)) || btns.find(x => /^\\s*try again\\s*$/i.test(x.innerText));
        if (b) b.click();
      })()`);
    }

    // --- Step 5: wait for PKCE exchange and backend status 在线 ---
    let statusText = "";
    for (let i = 0; i < 60; i++) {
      await sleep(500);
      const s = await evalJs(`({
        url: location.href,
        pill: document.getElementById('status-pill')?.textContent || '',
        hasTok: Boolean(localStorage.getItem('taskmaster.oidc.v1')),
        loginHidden: document.getElementById('login-screen')?.hidden,
        appVisible: !document.getElementById('app-shell')?.hidden && document.getElementById('input')?.getClientRects().length > 0,
      })`);
      if (i % 6 === 0) console.log("poll status:", JSON.stringify(s));
      statusText = s.pill;
      if (s.url.startsWith(new URL(cfg.appUrl).origin) && s.hasTok && s.loginHidden && s.appVisible && s.pill.includes("在线")) break;
    }
    if (!statusText.includes("在线")) {
      throw new Error("Did not reach online status after passkey login; last pill=" + statusText + " url=" + (await evalJs("location.href")) + " body=" + (await evalJs("document.body.innerText.slice(0,600)")));
    }
    console.log("PASS: Passkey login reveals full app UI and connects, pill =", statusText);

    // --- Step 6: roll 10 dice via chat UI ---
    await evalJs(`document.querySelector('.chip[data-prompt*="10个骰子"]').click()`);
    let diceCheck = null;
    for (let i = 0; i < 120; i++) {
      await sleep(500);
      diceCheck = await evalJs(`(() => {
        const cards = Array.from(document.querySelectorAll('.tool-card'));
        const lastCard = cards[cards.length - 1];
        const dice = lastCard ? Array.from(lastCard.querySelectorAll('.die')).map(d => Number(d.textContent)) : [];
        const thinking = Boolean(document.querySelector('.msg-row.thinking'));
        const rows = Array.from(document.querySelectorAll('.msg-row.assistant .bubble')).map(b => b.textContent);
        return { diceCount: dice.length, dice, thinking, lastBubble: rows[rows.length - 1] || '' };
      })()`);
      if (!diceCheck.thinking && diceCheck.diceCount >= 10 && diceCheck.lastBubble) break;
    }
    assertCond(diceCheck && diceCheck.diceCount === 10 && !diceCheck.thinking, "Expected 10 dice from roll_dice tool call: " + JSON.stringify(diceCheck));
    console.log("PASS: roll_dice executed through authenticated gateway:", JSON.stringify(diceCheck.dice), "reply:", diceCheck.lastBubble.slice(0, 80));

    fs.mkdirSync(path.dirname(outPng), { recursive: true });
    const shot = await c.send("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync(outPng, Buffer.from(shot.data, "base64"));
    console.log("Screenshot saved:", outPng);

    // --- Step 7: logout returns immediately to login-only screen (no app UI or chat DOM) ---
    await evalJs(`document.getElementById('btn-logout').click()`);
    let afterLogout = null;
    for (let i = 0; i < 20; i++) {
      await sleep(400);
      afterLogout = await evalJs(`(() => {
        const login = document.getElementById('login-screen');
        const shell = document.getElementById('app-shell');
        return {
          loginVisible: !login.hidden && login.getClientRects().length > 0,
          shellHidden: shell.hidden,
          chatEmpty: document.getElementById('chat').childElementCount === 0,
          inputInvisible: document.getElementById('input').getClientRects().length === 0,
          tokenInStorage: Boolean(localStorage.getItem('taskmaster.oidc.v1')),
        };
      })()`);
      if (afterLogout.loginVisible && afterLogout.shellHidden && afterLogout.chatEmpty && afterLogout.inputInvisible && !afterLogout.tokenInStorage) break;
    }
    assertCond(
      afterLogout && afterLogout.loginVisible && afterLogout.shellHidden && afterLogout.chatEmpty && afterLogout.inputInvisible && !afterLogout.tokenInStorage,
      "Logout must return to login-only screen: " + JSON.stringify(afterLogout)
    );
    console.log("PASS: Logout hides app UI immediately and restores login-only screen.");

    console.log("E2E PASS: Pocket ID passkey + Taskmaster web app + LM Studio verified.");
  } finally {
    if (ephemeralUserId && cfg.adminApiKey) {
      try {
        await fetch(cfg.pocketIdOrigin.replace("localhost", "127.0.0.1") + `/api/admin/users/${ephemeralUserId}`, { method: "DELETE", headers: { "X-API-Key": cfg.adminApiKey } });
        console.log("Cleaned up ephemeral test user.");
      } catch {}
    }
    c.close();
    try {
      if (process.platform === "win32") execSync(`taskkill /PID ${proc.pid} /T /F`, { stdio: "ignore" });
      else proc.kill("SIGKILL");
    } catch {}
    try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch {}
  }
}

function assertCond(cond, msg) {
  if (!cond) throw new Error("Assertion failed: " + msg);
}

main().catch((err) => { console.error("E2E FAILED:", err.message); process.exit(1); });
