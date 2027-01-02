// Browser auth/login flow controller: auth-config fetch, OIDC PKCE redirect/callback,
// local-only passkey registration in a new tab, and logout revocation. No top-level side effects.

import {
  createPkcePair,
  randomUrlSafe,
  buildAuthorizeUrl,
  exchangeCodeForTokens,
  revokeToken,
  buildRedirectUri,
} from "./auth.js";
import { requestLocalRegistration } from "./access-ui.js";

const SS_PKCE = "taskmaster.pkce.v1";
export const DEFAULT_LOGIN_HINT = "本应用需要登录后才能查看和使用。通过 Pocket ID 验证身份（指纹、人脸、PIN 或硬件安全密钥），无需密码。";

export function createLoginFlow({ getSession, saveSession, updateAuthUi, setStatus, win = window, doc = document }) {
  let authConfig = null;
  let loginNotice = "";

  const hint = (text) => {
    const el = doc.getElementById("login-hint");
    if (el) el.textContent = text;
  };

  async function loadConfig() {
    const res = await win.fetch(new URL("./api/auth-config", win.location.href).toString(), {
      cache: "no-store",
      headers: { Accept: "application/json" },
    });
    if (!res.ok) throw new Error(`认证配置接口返回 HTTP ${res.status}`);
    authConfig = await res.json();
    return authConfig;
  }

  async function startLogin() {
    loginNotice = "";
    if (!authConfig) {
      try { await loadConfig(); } catch (err) {
        loginNotice = `无法加载登录配置：${err.message}`;
        hint(loginNotice);
        return;
      }
    }
    const redirectUri = buildRedirectUri(win.location);
    const { codeVerifier, codeChallenge } = await createPkcePair();
    const state = randomUrlSafe(32);
    try {
      win.sessionStorage.setItem(SS_PKCE, JSON.stringify({ codeVerifier, state, redirectUri }));
    } catch {
      hint("当前浏览器禁用了会话存储，无法安全登录。");
      return;
    }
    win.location.assign(buildAuthorizeUrl({
      authorizationEndpoint: authConfig.authorizationEndpoint,
      clientId: authConfig.clientId,
      redirectUri,
      scopes: authConfig.scopes,
      state,
      codeChallenge,
    }));
  }

  let registrationInFlight = false;

  async function startRegistration() {
    if (authConfig?.accessMode !== "local") { // JS guard: never rely on button visibility alone
      loginNotice = "当前为公网访问，Passkey 注册仅限本地网络使用。";
      return updateAuthUi();
    }
    if (registrationInFlight) return;
    registrationInFlight = true;
    const btn = doc.getElementById("btn-register");
    // Open synchronously inside the click user-activation window so popup blockers allow it.
    const tab = win.open("about:blank", "_blank");
    if (!tab) {
      registrationInFlight = false;
      loginNotice = "浏览器拦截了新标签页，请允许弹出窗口后重试。";
      hint(loginNotice);
      return;
    }
    try { tab.opener = null; } catch {}
    if (btn) btn.disabled = true;
    loginNotice = "";
    try {
      const registerUrl = await requestLocalRegistration({
        authConfig,
        pageHref: win.location.href,
        fetchImpl: (...args) => win.fetch(...args),
      });
      tab.location.replace(registerUrl);
    } catch (err) {
      try { tab.close(); } catch {}
      loginNotice = `Passkey 注册入口暂不可用：${err.message}`;
      hint(loginNotice);
    } finally {
      registrationInFlight = false;
      if (btn) btn.disabled = false;
    }
  }

  async function handleCallback() {
    const params = new URLSearchParams(win.location.search);
    if (!params.has("code") && !params.has("error")) return false;
    let pending = null;
    try { pending = JSON.parse(win.sessionStorage.getItem(SS_PKCE) || "null"); } catch {}
    win.history.replaceState({}, doc.title, win.location.pathname);

    if (params.get("error")) {
      loginNotice = `Pocket ID 登录失败：${params.get("error_description") || params.get("error")}`;
      return false;
    }
    if (!pending || params.get("state") !== pending.state) {
      loginNotice = "登录状态校验失败（state 不匹配或已过期），请重新点击登录。";
      return false;
    }
    try {
      if (!authConfig) await loadConfig();
      const next = await exchangeCodeForTokens({
        tokenEndpoint: authConfig.tokenEndpoint,
        clientId: authConfig.clientId,
        code: params.get("code"),
        redirectUri: pending.redirectUri,
        codeVerifier: pending.codeVerifier,
      });
      saveSession(next);
      try { win.sessionStorage.removeItem(SS_PKCE); } catch {}
      return true;
    } catch (err) {
      loginNotice = `登录换票失败：${err.message}`;
      return false;
    }
  }

  async function logout() {
    const current = getSession();
    if (current && authConfig) {
      await revokeToken({
        revocationEndpoint: authConfig.revocationEndpoint,
        clientId: authConfig.clientId,
        token: current.refreshToken || current.accessToken,
      });
    }
    saveSession(null);
    updateAuthUi();
    setStatus("未登录", "offline");
  }

  return {
    getConfig: () => authConfig,
    getNotice: () => loginNotice,
    setNotice: (text) => { loginNotice = text; },
    loadConfig,
    startLogin,
    startRegistration,
    handleCallback,
    logout,
  };
}
