// Unit tests for server-side access classification (server/access.js) and web access UI logic (web/access-ui.js).

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { classifyAccessMode, isLoopbackAddress } from "../server/access.js";
import { readConfig } from "../server/config.js";
import { accessViewModel, applyAccessView, localRegisterEndpoint, requestLocalRegistration } from "../web/access-ui.js";
import { mintLocalRegisterUrl, buildRegisterUrl } from "../server/local-register.js";
import { createLoginFlow } from "../web/login-flow.js";

function fakeEl() {
  return { hidden: false, disabled: false, textContent: "", className: "", attrs: {}, setAttribute(k, v) { this.attrs[k] = v; } };
}

async function main() {
  // 1. isLoopbackAddress
  for (const a of ["127.0.0.1", "127.4.5.6", "::1", "::ffff:127.0.0.1"]) assert.ok(isLoopbackAddress(a), a);
  for (const a of ["203.0.113.7", "10.0.0.5", "2408:8248:607:9760::1", "", undefined]) assert.ok(!isLoopbackAddress(a), String(a));

  // 2. classifyAccessMode: header from Caddy wins on loopback; off-loopback spoof of local is ignored
  const req = (remoteAddress, header) => ({
    socket: { remoteAddress },
    headers: header !== undefined ? { "x-taskmaster-access-mode": header } : {},
  });
  assert.equal(classifyAccessMode(req("127.0.0.1", "public")), "public", "Caddy public branch overrides loopback socket");
  assert.equal(classifyAccessMode(req("127.0.0.1", "local")), "local");
  assert.equal(classifyAccessMode(req("127.0.0.1", undefined)), "local", "Direct loopback without header is local (SSH forward)");
  assert.equal(classifyAccessMode(req("203.0.113.7", "local")), "public", "Off-host spoofed local header rejected");
  assert.equal(classifyAccessMode(req("203.0.113.7", undefined)), "public", "Off-host no header defaults public");
  assert.equal(classifyAccessMode(req("203.0.113.7", "public")), "public");

  // 3. Pure view model: public hides register, local with API key shows it, local without key hides it
  assert.equal(accessViewModel(null).showBadge, false);
  assert.equal(accessViewModel({ accessMode: "public", allowRegistration: false }).showRegister, false);
  assert.equal(accessViewModel({ accessMode: "local", allowRegistration: true }).showRegister, true);
  assert.equal(accessViewModel({ accessMode: "local", allowRegistration: false }).showRegister, false);

  const loginBadge = fakeEl(), appBadge = fakeEl(), registerGroup = fakeEl(), registerBtn = fakeEl();
  applyAccessView({
    authConfig: { accessMode: "public", allowRegistration: false },
    loginBadge, appBadge, registerGroup, registerBtn,
  });
  assert.equal(loginBadge.hidden, false);
  assert.equal(loginBadge.textContent, "公网访问 · Public");
  assert.equal(loginBadge.className, "access-badge public");
  assert.equal(appBadge.className, "access-badge public");
  assert.equal(registerGroup.hidden, true);
  assert.equal(registerBtn.hidden, true);

  applyAccessView({
    authConfig: { accessMode: "local", allowRegistration: true },
    loginBadge, appBadge, registerGroup, registerBtn,
  });
  assert.equal(loginBadge.textContent, "本地访问 · Local");
  assert.equal(loginBadge.className, "access-badge local");
  assert.equal(registerGroup.hidden, false);
  assert.equal(registerBtn.hidden, false);

  assert.equal(localRegisterEndpoint("https://taskmaster.eating-shits.dynv6.net/taskmaster/"), "https://taskmaster.eating-shits.dynv6.net/taskmaster/api/register-local");

  // 4. requestLocalRegistration guard: public never calls fetch
  let fetchCalls = 0;
  await assert.rejects(
    requestLocalRegistration({
      authConfig: { accessMode: "public", issuer: "https://pocketid.example" },
      pageHref: "https://taskmaster.example/",
      fetchImpl: async () => { fetchCalls += 1; return { ok: true, json: async () => ({}) }; },
    }),
    /不是本地访问/
  );
  assert.equal(fetchCalls, 0);

  const okUrl = await requestLocalRegistration({
    authConfig: { accessMode: "local", issuer: "https://pocketid.example" },
    pageHref: "https://taskmaster.example/",
    fetchImpl: async (url, opts) => {
      fetchCalls += 1;
      assert.equal(url, "https://taskmaster.example/api/register-local");
      assert.equal(opts.method, "POST");
      assert.equal(opts.cache, "no-store");
      return { ok: true, status: 200, json: async () => ({ registerUrl: "https://pocketid.example/lc/abc?redirect=%2Fsignup%2Fadd-passkey" }) };
    },
  });
  assert.equal(okUrl, "https://pocketid.example/lc/abc?redirect=%2Fsignup%2Fadd-passkey");

  // Reject cross-origin registerUrl returned by a compromised response
  await assert.rejects(
    requestLocalRegistration({
      authConfig: { accessMode: "local", issuer: "https://pocketid.example" },
      pageHref: "https://taskmaster.example/",
      fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ registerUrl: "https://evil.example/lc/abc" }) }),
    }),
    /跳转地址校验失败/
  );

  // 5. buildRegisterUrl and mintLocalRegisterUrl: admin key only in server->Pocket ID headers
  const link = buildRegisterUrl("https://pocketid.example/", "tok/123");
  assert.equal(link, "https://pocketid.example/lc/tok%2F123?redirect=%2Fsignup%2Fadd-passkey");
  const seen = [];
  const regUrl = await mintLocalRegisterUrl({
    config: { internalBaseUrl: "http://127.0.0.1:14111", issuer: "https://pocketid.example", pocketIdApiKey: "secret-key", registerUsername: "master", registerTtl: "15m" },
    fetchImpl: async (url, opts) => {
      seen.push({ url, key: opts.headers["X-API-Key"] });
      const data = opts.method === "GET" ? { data: [{ id: "u1", username: "master" }] } : { token: "oat123" };
      return { ok: true, status: 200, text: async () => JSON.stringify(data) };
    },
  });
  assert.equal(regUrl, "https://pocketid.example/lc/oat123?redirect=%2Fsignup%2Fadd-passkey");
  assert.deepEqual(seen.map((s) => s.key), ["secret-key", "secret-key"]);
  assert.ok(seen[0].url.startsWith("http://127.0.0.1:14111/api/admin/users?"));

  // 6. readConfig auto-loads STATIC_API_KEY from pocket-id/pocket-id.env next to .env (server-only)
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tm-access-cfg-"));
  try {
    fs.mkdirSync(path.join(tmp, "pocket-id"), { recursive: true });
    fs.writeFileSync(path.join(tmp, ".env"), "LMSTUDIO_API_KEY=lm-test\nPOCKET_ID_ISSUER=https://pocketid.example\nPOCKET_ID_CLIENT_ID=c1\n");
    fs.writeFileSync(path.join(tmp, "pocket-id", "pocket-id.env"), "STATIC_API_KEY=from-pocket-env-file\nPORT=14111\n");
    const cfg = readConfig({ env: {}, envFile: path.join(tmp, ".env") });
    assert.equal(cfg.pocketIdApiKey, "from-pocket-env-file");
    assert.equal(cfg.registerUsername, "master");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  // 7. startRegistration opens a new tab synchronously and never navigates the Taskmaster tab
  const localCfg = { accessMode: "local", allowRegistration: true, issuer: "https://pocketid.example" };
  const expectedRegUrl = "https://pocketid.example/lc/tok?redirect=%2Fsignup%2Fadd-passkey";
  function harness({ blockPopup = false, regFetch }) {
    const hintEl = fakeEl(), btn = fakeEl();
    const calls = { open: [], replaced: [], assigned: [], closed: 0, regFetch: 0 };
    const fakeTab = {
      opener: "initial",
      closed: false,
      location: { replace: (u) => calls.replaced.push(u) },
      close() { calls.closed += 1; this.closed = true; },
    };
    const win = {
      location: { href: "https://taskmaster.example/", assign: (u) => calls.assigned.push(u) },
      open: (...args) => {
        calls.open.push({ args, beforeFetch: calls.regFetch === 0 });
        return blockPopup ? null : fakeTab;
      },
      fetch: async (url) => {
        if (String(url).endsWith("/api/auth-config")) return { ok: true, json: async () => localCfg };
        calls.regFetch += 1;
        return regFetch();
      },
    };
    const doc = { title: "Taskmaster", getElementById: (id) => (id === "login-hint" ? hintEl : id === "btn-register" ? btn : null) };
    const flow = createLoginFlow({ getSession: () => null, saveSession() {}, updateAuthUi() {}, setStatus() {}, win, doc });
    return { flow, calls, hintEl, btn, fakeTab };
  }

  // Success: sync window.open before fetch resolves, opener severed, replace in new tab only, double-click guarded
  let releaseJson;
  const pendingJson = new Promise((r) => { releaseJson = r; });
  const okH = harness({ regFetch: async () => ({ ok: true, status: 200, json: () => pendingJson }) });
  await okH.flow.loadConfig();
  const firstP = okH.flow.startRegistration();
  const secondP = okH.flow.startRegistration(); // concurrent click while fetch pending
  assert.equal(okH.calls.open.length, 1, "double-click spawns only one tab");
  assert.equal(okH.calls.open[0].beforeFetch, true, "window.open called synchronously before fetch");
  assert.deepEqual(okH.calls.open[0].args, ["about:blank", "_blank"]);
  assert.equal(okH.fakeTab.opener, null, "opener severed against reverse tabnabbing");
  assert.equal(okH.btn.disabled, true, "button disabled while minting");
  releaseJson({ registerUrl: expectedRegUrl });
  await Promise.all([firstP, secondP]);
  assert.deepEqual(okH.calls.replaced, [expectedRegUrl]);
  assert.deepEqual(okH.calls.assigned, [], "Taskmaster tab never navigates away");
  assert.equal(okH.btn.disabled, false);

  // Error: blank tab closed, error surfaced, button re-enabled, original tab stays
  const errH = harness({ regFetch: async () => ({ ok: false, status: 502, json: async () => ({}) }) });
  await errH.flow.loadConfig();
  await errH.flow.startRegistration();
  assert.equal(errH.calls.closed, 1, "blank tab closed on error");
  assert.deepEqual(errH.calls.replaced, []);
  assert.deepEqual(errH.calls.assigned, []);
  assert.match(errH.hintEl.textContent, /Passkey 注册入口暂不可用/);
  assert.equal(errH.btn.disabled, false);

  // Popup blocked: no fetch, clear notice, button stays enabled
  const blockH = harness({ blockPopup: true, regFetch: async () => ({ ok: true, status: 200, json: async () => ({ registerUrl: expectedRegUrl }) }) });
  await blockH.flow.loadConfig();
  await blockH.flow.startRegistration();
  assert.equal(blockH.calls.regFetch, 0, "no OAT minted when popup blocked");
  assert.match(blockH.hintEl.textContent, /新标签页/);
  assert.equal(blockH.btn.disabled, false);

  console.log("ALL access classification and access-ui unit tests passed.");
}

main().catch((err) => { console.error(err); process.exit(1); });
