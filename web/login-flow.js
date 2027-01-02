// Browser auth/login flow controller: multi-provider auth-config fetch, OIDC PKCE
// redirect/callback, local-only registration in a new tab, and logout revocation.

import {
  createPkcePair,
  randomUrlSafe,
  buildAuthorizeUrl,
  exchangeCodeForTokens,
  revokeToken,
  buildRedirectUri,
} from "./auth.js";
import { requestLocalRegistration, providerDescriptor } from "./access-ui.js";

const SS_PKCE = "taskmaster.pkce.v1";
export const DEFAULT_LOGIN_HINT = "本应用需要登录后才能使用。请选择下方任一认证方式：ZITADEL、Logto 或 Pocket ID（Passkey 或密码验证，无需在网页输入令牌）。";

export function createLoginFlow({ getSession, saveSession, updateAuthUi, setStatus, win = window, doc = document }) {
  let authConfig = null;
  let loginNotice = "";
  const inFlightRegistrations = new Set();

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

  async function ensureConfig() {
    if (authConfig) return authConfig;
    return loadConfig();
  }

  async function startLogin(providerName = "pocketid") {
    loginNotice = "";
    try { await ensureConfig(); } catch (err) {
      loginNotice = `无法加载登录配置：${err.message}`;
      hint(loginNotice);
      return;
    }
    const desc = providerDescriptor(authConfig, providerName);
    if (!desc || !desc.authorizationEndpoint || !desc.clientId) {
      loginNotice = `${providerName} 登录尚未在网关启用，请先完成服务端配置。`;
      hint(loginNotice);
      updateAuthUi?.();
      return;
    }
    const redirectUri = buildRedirectUri(win.location);
    const { codeVerifier, codeChallenge } = await createPkcePair();
    const state = randomUrlSafe(32);
    try {
      win.sessionStorage.setItem(SS_PKCE, JSON.stringify({ codeVerifier, state, redirectUri, provider: providerName }));
    } catch {
      hint("当前浏览器禁用了会话存储，无法安全登录。");
      return;
    }
    win.location.assign(buildAuthorizeUrl({
      authorizationEndpoint: desc.authorizationEndpoint,
      clientId: desc.clientId,
      redirectUri,
      scopes: desc.scopes,
      state,
      codeChallenge,
      extraParams: desc.extraParams || {},
    }));
  }

  async function startRegistration(providerName = "pocketid") {
    const local = authConfig?.accessMode === "local";
    if (!local) {
      loginNotice = "当前为公网访问，Passkey 注册仅限本地网络使用。";
      return updateAuthUi();
    }
    const desc = providerDescriptor(authConfig, providerName);
    if (providerName !== "pocketid" && (!desc || desc.allowRegistration === false)) {
      loginNotice = `${desc?.label || providerName} 的本地注册入口当前未启用。`;
      hint(loginNotice);
      return updateAuthUi();
    }
    if (inFlightRegistrations.has(providerName)) return;
    inFlightRegistrations.add(providerName);
    const btnId = providerName === "pocketid" ? "btn-register" : `btn-register-${providerName}`;
    const btn = doc.getElementById(btnId);
    // Open synchronously inside the click user-activation window so popup blockers allow it.
    const tab = win.open("about:blank", "_blank");
    if (!tab) {
      inFlightRegistrations.delete(providerName);
      loginNotice = "浏览器拦截了新标签页，请允许弹出窗口后重试。";
      hint(loginNotice);
      return updateAuthUi();
    }
    try { tab.opener = null; } catch {}
    if (btn) btn.disabled = true;
    loginNotice = "";
    try {
      const registerUrl = await requestLocalRegistration({
        authConfig,
        provider: providerName,
        pageHref: win.location.href,
        fetchImpl: (...args) => win.fetch(...args),
      });
      tab.location.replace(registerUrl);
    } catch (err) {
      try { tab.close(); } catch {}
      loginNotice = `Passkey 注册入口暂不可用：${err.message}`;
      hint(loginNotice);
    } finally {
      inFlightRegistrations.delete(providerName);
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
      const label = providerDescriptor(authConfig, pending?.provider)?.label || "Pocket ID";
      loginNotice = `${label} 登录失败：${params.get("error_description") || params.get("error")}`;
      return false;
    }
    if (!pending || params.get("state") !== pending.state) {
      loginNotice = "登录状态校验失败（state 不匹配或已过期），请重新点击登录。";
      return false;
    }
    const providerName = pending.provider || "pocketid";
    try {
      await ensureConfig();
      const desc = providerDescriptor(authConfig, providerName);
      const next = await exchangeCodeForTokens({
        tokenEndpoint: pending.tokenEndpoint || desc.tokenEndpoint,
        clientId: pending.clientId || desc.clientId,
        code: params.get("code"),
        redirectUri: pending.redirectUri,
        codeVerifier: pending.codeVerifier,
        extraParams: desc.extraParams || {},
      });
      saveSession({
        ...next,
        provider: providerName,
        tokenEndpoint: desc.tokenEndpoint,
        clientId: desc.clientId,
        revocationEndpoint: desc.revocationEndpoint || "",
      });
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
      const desc = providerDescriptor(authConfig, current.provider || "pocketid");
      await revokeToken({
        revocationEndpoint: current.revocationEndpoint || desc?.revocationEndpoint,
        clientId: current.clientId || desc?.clientId,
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
