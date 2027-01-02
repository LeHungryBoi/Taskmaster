// Smoke test: boot web/app.js in a minimal DOM stub and assert init() updates the access UI.

import assert from "node:assert/strict";

function fakeEl(id) {
  return {
    id,
    hidden: id === "app-shell" || id === "login-access-badge" || id === "app-access-badge" || id === "register-group",
    textContent: "",
    innerHTML: "",
    className: "",
    disabled: false,
    open: false,
    value: "",
    style: {},
    attrs: {},
    listeners: {},
    addEventListener(type, fn) { this.listeners[type] = fn; },
    setAttribute(k, v) { this.attrs[k] = v; },
    close() { this.open = false; },
    showModal() { this.open = true; },
    focus() {},
    querySelector() { return null; },
  };
}

const els = new Map();
for (const id of [
  "chat", "input", "btn-send", "status-pill", "login-screen", "app-shell", "user-label",
  "btn-logout", "login-hint", "cfg-user", "settings-dialog", "composer", "btn-clear",
  "btn-login", "btn-register", "btn-settings", "btn-test-conn", "btn-save-settings",
  "cfg-base", "cfg-model", "test-result", "register-group", "login-access-badge", "app-access-badge",
]) els.set(id, fakeEl(id));

const memStore = () => ({ getItem: () => null, setItem() {}, removeItem() {} });
globalThis.localStorage = memStore();
globalThis.sessionStorage = memStore();
globalThis.document = {
  title: "Taskmaster",
  getElementById: (id) => els.get(id) || null,
  querySelectorAll: () => [],
  createElement: () => fakeEl("tmp"),
};
globalThis.window = {
  location: { href: "https://taskmaster.example/", origin: "https://taskmaster.example", pathname: "/", search: "" },
  history: { replaceState() {} },
  fetch: async (url) => {
    assert.equal(url, "https://taskmaster.example/api/auth-config");
    return { ok: true, status: 200, json: async () => ({ accessMode: "local", allowRegistration: true, issuer: "https://pocketid.example" }) };
  },
};
globalThis.fetch = globalThis.window.fetch;

await import("../web/app.js");
await new Promise((r) => setTimeout(r, 50));

const badge = els.get("login-access-badge");
assert.equal(badge.hidden, false, "local badge visible after init");
assert.equal(badge.textContent, "本地访问 · Local");
assert.equal(els.get("app-access-badge").textContent, "本地访问 · Local");
assert.equal(els.get("register-group").hidden, false, "register group visible on local");
assert.equal(els.get("btn-register").hidden, false, "register button visible on local");
assert.equal(els.get("login-screen").hidden, false, "login screen visible when logged out");
assert.equal(els.get("app-shell").hidden, true);

console.log("ALL web/app.js boot smoke test passed.");
