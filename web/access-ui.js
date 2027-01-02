// Pure view-model and request logic for Local/Public badge and local-only passkey registration.
// No top-level DOM side effects so Node tests can import directly.

export function accessViewModel(authConfig) {
  if (!authConfig || (authConfig.accessMode !== "local" && authConfig.accessMode !== "public")) {
    return { mode: null, badgeText: "", showBadge: false, showRegister: false };
  }
  const mode = authConfig.accessMode;
  return {
    mode,
    badgeText: mode === "local" ? "本地访问 · Local" : "公网访问 · Public",
    showBadge: true,
    showRegister: mode === "local" && authConfig.allowRegistration !== false,
  };
}

export function applyAccessView({ authConfig, loginBadge, appBadge, registerGroup, registerBtn }) {
  const vm = accessViewModel(authConfig);
  for (const badge of [loginBadge, appBadge]) {
    if (!badge) continue;
    badge.textContent = vm.badgeText;
    badge.className = `access-badge ${vm.mode || "public"}`;
    badge.hidden = !vm.showBadge;
  }
  if (registerGroup) registerGroup.hidden = !vm.showRegister;
  if (registerBtn) {
    registerBtn.hidden = !vm.showRegister;
    registerBtn.setAttribute("aria-hidden", vm.showRegister ? "false" : "true");
  }
  return vm;
}

export function updateAccessDom(doc, authConfig) {
  return applyAccessView({
    authConfig,
    loginBadge: doc.getElementById("login-access-badge"),
    appBadge: doc.getElementById("app-access-badge"),
    registerGroup: doc.getElementById("register-group"),
    registerBtn: doc.getElementById("btn-register"),
  });
}

export function localRegisterEndpoint(pageHref) {
  return new URL("./api/register-local", pageHref).toString();
}

export async function requestLocalRegistration({ authConfig, pageHref, fetchImpl = fetch }) {
  if (!authConfig || authConfig.accessMode !== "local") {
    throw new Error("当前不是本地访问，公网客户端不能注册 Passkey。");
  }
  const res = await fetchImpl(localRegisterEndpoint(pageHref), {
    method: "POST",
    cache: "no-store",
    headers: { Accept: "application/json" },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.registerUrl) {
    throw new Error(`注册服务返回 HTTP ${res.status}，请稍后重试。`);
  }
  const target = new URL(data.registerUrl);
  if (target.origin !== new URL(authConfig.issuer).origin) {
    throw new Error("注册跳转地址校验失败。");
  }
  return target.toString();
}
