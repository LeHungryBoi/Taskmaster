# Logto 自托管认证方案（Pocket ID 替代方案之一）

本文记录 Taskmaster 对 **Logto v1.47.0** 的接入实现、在 cuteboi 上的 rootless 实际部署、自动配置脚本、Caddy 配置、真实 WebAuthn / OIDC 验收结果，以及与 Pocket ID 的客观对比和回滚方法。

相关文件（均在本仓库 `feat/auth-logto` 分支）：

- `server/logto.js`：零依赖 ES module provider（配置读取、JWKS JWT 验签、introspection opaque token 校验、`mintLocalRegisterUrl`）。
- `scripts/setup-logto.mjs`：幂等自动配置脚本（登录体验、Passkey、SPA 应用、API Resource、用户、管理员、完整 PKCE + 刷新实测、写 `.env`）。
- `scripts/logto-user-service.sh`：cuteboi 非 root 用户态进程管理脚本（管理 PostgreSQL 与 Logto core）。
- `caddy/logto.caddy`：两个独立 Caddy 站点配置（**由主 Agent 统一上线**，本方案部署过程未修改线上 Caddy）。
- `scripts/test_logto_provider.mjs`、`scripts/test_logto_caddy.py`：离线单元测试与 Caddy 配置检查。

---

## 1. Logto 是什么与许可证

Logto 是一个基于 OIDC / OAuth 2.1 的开源身份认证平台（IdP），提供现成的登录/注册 Web UI、自助注册、Passkey（WebAuthn）登录与账号中心、多租户、M2M 应用、Management API、refresh token 轮换等能力。相比 Pocket ID（极简、只面向 Passkey 认证），Logto 是更接近 Auth0 / Keycloak 形态的全功能身份平台。

**许可证重要事实核查（避免误写）：**

- Logto v1.47.0 开源核心许可证是 **Mozilla Public License 2.0（MPL-2.0）**，**不是 MIT**。
  - 依据：官方仓库根目录 `LICENSE` 原文为 `Mozilla Public License Version 2.0`；`packages/core/package.json` 与 `packages/console/package.json` 的 `license` 字段均为 `"MPL-2.0"`。
- 对自托管部署而言：不修改 Logto 自身源码、仅作为独立服务部署和通过 OIDC/HTTP 调用，没有闭源衍生义务；若直接修改 Logto 自身的 MPL-2.0 源文件，修改过的文件受 MPL-2.0 开源义务约束（弱 copyleft，文件级）。Taskmaster 网关侧代码完全独立。
- 对照：Pocket ID 上游 `LICENSE` 为 **BSD 2-Clause License**（更宽松）。

---

## 2. 架构与两种部署方式

### 2.1 cuteboi 当前实际部署（rootless、无 sudo、无 Docker）

所有文件都在 `/home/fatty/data/logto/` 下，与 ZITADEL（PG `15432`）和 Pocket ID（`14111`）完全隔离：

```text
/home/fatty/data/logto/
├── pg/                     PostgreSQL 17.12 数据目录（权限 0700，库名 logto）
├── pgsql-root/             通过 apt-get download + dpkg-deb -x 解包的 PG 17 二进制与依赖库
├── pkgs/                   下载的 .deb 包缓存
├── app/                    官方 release v1.47.0 `logto.tar.gz` 解压产物（含预装生产依赖，约 1.4GB）
├── data/                   凭据目录（0700）
│   ├── logto.env           DB_URL、PGPASSWORD、M2M 凭据、master/Admin 密码等（0600）
│   └── admin-credentials.txt  人类可读的用户/管理员账号密码文件（0600）
├── run/                    PID 文件（pg.pid、core.pid）与 Postgres unix socket
├── logs/                   pg.log、logto.log
├── downloads/logto.tar.gz  原始 release 压缩包（275MB，可保留用于重装校验）
├── .env.taskmaster         setup 脚本生成的非敏感 Taskmaster 网关配置（0600）
└── logto-user-service.sh   用户态服务管理脚本（与仓库 scripts/logto-user-service.sh 一致）
```

进程与端口：

| 组件 | 监听地址 | 说明 |
| --- | --- | --- |
| PostgreSQL 17 | `127.0.0.1:15433`（仅回环） | 独立实例，`initdb -L <pgsql-root>/usr/share/postgresql/17 --no-locale -E UTF8 -U postgres`；`pg_hba.conf` TCP 连接为 `scram-sha-256` |
| Logto Core + OIDC + 体验 UI + Account Center | `13101`（Core 默认 `app.listen(port)` 绑所有网卡 `*:13101`） | `ENDPOINT=https://logto.eating-shits.dynv6.net`，issuer = `https://logto.eating-shits.dynv6.net/oidc` |
| Logto Admin Console（管理后台） | `13102`（同样 `*:13102`，随 core 进程一起启动） | `ADMIN_ENDPOINT=https://logto-admin.eating-shits.dynv6.net`，入口路径是 **`/console`**（首次建管理员入口 `/console/welcome`） |

**关于回环绑定的实测说明：** Logto v1.47 源码 `packages/core/src/app/init.ts` 直接调用 `app.listen(urlSet.port)` / `app.listen(adminUrlSet.port)`，未读取 `HOST` 或 `HOSTNAME` 环境变量，因此监听在 `0.0.0.0`（`ss -ltnp` 显示 `*:13101` / `*:13102`）。外网访问由 Caddy 站点策略控制（公网只开放 `logto.eating-shits.dynv6.net` 的 443，管理台走内网 ACL）；如需进一步在主机层限制 13101/13102 只对 127.0.0.1 开放，可由有权限的管理员加主机防火墙规则（本次部署无 sudo，未改防火墙）。

PostgreSQL 之所以只绑 `127.0.0.1:15433`，是因为 `postgres` 二进制支持 `-c listen_addresses=127.0.0.1 -p 15433 -k ...` 参数。

### 2.2 Docker Compose 参考部署（写文档用，未新增 compose 文件）

参考 Logto 官方 `docker-compose.yml`（`migrate` 一次性种子+迁移容器 → `app` 服务 → `postgres:17-alpine`），适配本方案域名和端口：

```yaml
services:
  postgres:
    image: postgres:17-alpine
    restart: unless-stopped
    environment:
      POSTGRES_USER: postgres
      POSTGRES_PASSWORD: change-me-strong-db-password
    volumes:
      - logto-pg:/var/lib/postgresql/data
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U postgres"]
      interval: 5s
      timeout: 5s
      retries: 5
    # 如需只在宿主机回环暴露（排查用），可设 ports: ["127.0.0.1:15433:5432"]

  migrate:
    image: svhd/logto:v1.47.0
    restart: "no"
    depends_on:
      postgres:
        condition: service_healthy
    entrypoint: ["sh", "-c"]
    command: ["npm run cli db seed -- --swe && npm run alteration deploy latest"]
    environment:
      DB_URL: postgres://postgres:change-me-strong-db-password@postgres:5432/logto

  app:
    image: svhd/logto:v1.47.0
    restart: unless-stopped
    depends_on:
      postgres:
        condition: service_healthy
      migrate:
        condition: service_completed_successfully
    ports:
      - "13101:13101"
      - "13102:13102"
    environment:
      DB_URL: postgres://postgres:change-me-strong-db-password@postgres:5432/logto
      PORT: 13101
      ADMIN_PORT: 13102
      NODE_ENV: production
      TRUST_PROXY_HEADER: 1
      ENDPOINT: https://logto.eating-shits.dynv6.net
      ADMIN_ENDPOINT: https://logto-admin.eating-shits.dynv6.net
      # ADMIN_DISABLE_LOCALHOST 保持默认 false，方便 13102 本机回环直连

volumes:
  logto-pg:
```

注意：`DB_URL` 中的密码若含 `@`、`:`、`/` 等需做 URL 编码（本次部署用纯 hex 随机密码规避此问题）。

---

## 3. 环境变量清单

### 3.1 Logto 服务端环境变量

| 变量 | 当前值 / 默认 | 说明 |
| --- | --- | --- |
| `DB_URL` | `postgres://postgres:<hex密码>@127.0.0.1:15433/logto` | PostgreSQL 连接串 |
| `PORT` | `13101` | 用户侧 Core / OIDC / 登录体验 UI / Account Center 端口 |
| `ADMIN_PORT` | `13102` | Admin Console 与 admin 租户 OIDC 端口 |
| `ENDPOINT` | `https://logto.eating-shits.dynv6.net` | 默认租户公网根地址；Logto 自动把 issuer 设为 `${ENDPOINT}/oidc` |
| `ADMIN_ENDPOINT` | `https://logto-admin.eating-shits.dynv6.net` | admin 租户根地址；issuer = `https://logto-admin.eating-shits.dynv6.net/oidc`，同时决定 Admin Console 回调地址（`/console/callback`）和 CORS |
| `TRUST_PROXY_HEADER` | `1` | 信任 Caddy 传入的 `X-Forwarded-Proto` / `X-Forwarded-For`（确保 discovery 返回 `https://` 端点） |
| `NODE_ENV` | `production` | 生产模式 |
| `ADMIN_DISABLE_LOCALHOST` | 默认 `false`（未覆盖） | 保持本机 `localhost:13102` 可访问 admin 租户 |
| `HOST` / `HOSTNAME` | 不支持（实测） | Logto core 源码不读取这两个变量，始终 `listen(port)` |

`data/logto.env` 还保存 `PGPASSWORD`、`LOGTO_M2M_CLIENT_ID`、`LOGTO_M2M_CLIENT_SECRET`（供 Management API 自动配置）、`LOGTO_MASTER_PASSWORD`、`LOGTO_ADMIN_USERNAME`、`LOGTO_ADMIN_CONSOLE_USERNAME`、`LOGTO_ADMIN_CONSOLE_PASSWORD`。该文件权限 `0600`。

### 3.2 Taskmaster 网关侧 `LOGTO_*` 环境变量（`readLogtoConfig`）

由 `scripts/setup-logto.mjs` 写入目标 `.env`（非敏感，凭据路径单独指向）：

| 变量 | 当前实际值 | 说明 |
| --- | --- | --- |
| `LOGTO_ISSUER` | `https://logto.eating-shits.dynv6.net/oidc` | 也可只给 `LOGTO_ENDPOINT`，自动拼 `/oidc`；去末尾斜杠 |
| `LOGTO_ENDPOINT` | `https://logto.eating-shits.dynv6.net` | 公网根地址 |
| `LOGTO_CLIENT_ID` | `yztvknv0ygjxi2lwy5v9t` | SPA 应用 `Taskmaster Web Logto` 的 client_id（公开标识，非密钥） |
| `LOGTO_INTERNAL_URL` | `http://127.0.0.1:13101` | 网关回环访问 Logto 的地址（拉 JWKS、调 introspection） |
| `LOGTO_RESOURCE` | `https://taskmaster-api.local` | 自定义 API Resource indicator（无需真实存在公网服务）；配了它登录 `extraParams` 会带 `resource` |
| `LOGTO_SCOPES` | `openid profile email offline_access` | 见下方 refresh token 说明：Logto 无 `prompt=consent` 时会忽略 `offline_access`，但 SPA 已开 `alwaysIssueRefreshToken` |
| `LOGTO_ADMIN_USERNAME` | `master` | 默认用户名 |
| `LOGTO_ENV_FILE` | `/home/fatty/data/logto/data/logto.env` | 指向凭据文件路径（供运维脚本定位），本身不含密钥 |

---

## 4. OIDC 端点与 token 格式（全部实测，非猜测）

### 4.1 端点路径

对 `https://logto.eating-shits.dynv6.net/oidc/.well-known/openid-configuration`（带 `X-Forwarded-Proto: https`）实测：

- `issuer`: `https://logto.eating-shits.dynv6.net/oidc`（注意带 `/oidc` 后缀）
- `authorization_endpoint`: `https://logto.eating-shits.dynv6.net/oidc/auth`（即 `<issuer>/auth`，**不是** `<issuer>/authorize`）
- `token_endpoint`: `https://logto.eating-shits.dynv6.net/oidc/token`
- `jwks_uri`: `<issuer>/jwks` 即 `https://logto.eating-shits.dynv6.net/oidc/jwks`（**不是** `/oidc/.well-known/jwks.json`，后者实测 HTTP 404！）
- `userinfo_endpoint`: `https://logto.eating-shits.dynv6.net/oidc/me`
- `end_session_endpoint`: `https://logto.eating-shits.dynv6.net/oidc/session/end`
- `revocation_endpoint`: `https://logto.eating-shits.dynv6.net/oidc/token/revocation`
- introspection 端点: `/oidc/token/introspection`
- `code_challenge_methods_supported`: `["S256"]`

SPA 公开客户端（`type: "SPA"`，`token_endpoint_auth_method: none`）强制 PKCE S256（不带 `code_challenge` 会 303 回调 `error=invalid_request&error_description=Authorization Server policy requires PKCE...`）。

### 4.2 为什么默认拿到的是 opaque access token，而不是 JWT

实测结论：

1. Logto 对纯 OIDC scope（`openid profile email`）签发 **43 字符 opaque 字符串** access token（供 `/oidc/me` userinfo 使用），`id_token` 才是 JWT。
2. 即使在 `/oidc/auth` 上带了 `resource=https://taskmaster-api.local`，前端 `web/auth.js` 的 `exchangeCodeForTokens` 在 `POST /oidc/token` 时**只传** `grant_type/client_id/code/redirect_uri/code_verifier`（不带 `resource`），此时返回的仍是 **opaque** access token。
3. 源码原因：Logto `packages/core/src/oidc/init.ts` 设置 `useGrantedResource: () => false`，oidc-provider 的 `resolve_resource` 在含 `openid` scope 且 userinfo 开启时，不会自动使用授权码上记录的 resource。
4. 只有在刷新请求里显式传 `resource=<indicator>`（`grant_type=refresh_token&resource=...`）时，Logto 自定义 `refresh-token.ts` handler 才会签出 **JWT access token**。

因此 `server/logto.js` 的 `verifyAccessToken` 同时支持两种格式（对前端 `web/auth.js` 原生行为完全兼容）：

### 4.3 验签方案：JWT 本地验签 + Opaque token 回环 introspection

**A. Opaque access token（浏览器默认拿到）—— 走 RFC 7662 introspection：**

- 请求：`POST ${LOGTO_INTERNAL_URL}/oidc/token/introspection`，`Content-Type: application/x-www-form-urlencoded`，body 为 `token=<token>&client_id=<LOGTO_CLIENT_ID>`。
- 关键实测发现：Logto 允许 SPA 公开客户端带自身 `client_id` 对该端点做 introspection（HTTP 200，无需把任何 client secret 放进浏览器或网关配置）。
- 实测真实返回（示例，值真实未伪造）：

```json
{
  "active": true,
  "sub": "tkscds6ejcwd",
  "acr": "urn:logto:acr:1fa",
  "amr": ["pwd"],
  "auth_time": 1798882321,
  "client_id": "yztvknv0ygjxi2lwy5v9t",
  "exp": 1798885921,
  "iat": 1798882321,
  "iss": "https://logto.eating-shits.dynv6.net/oidc",
  "scope": "openid profile email",
  "token_type": "Bearer"
}
```

- 校验规则（任一失败抛 `TokenVerifyError` 并带 `.code`）：`active === true`（否则 `token_inactive`）、`client_id`（或 `azp`）等于 `cfg.clientId`（防其它客户端 token 混用）、`iss` 去尾斜杠后等于 `issuer`、`exp` 未过期（60s 容差）、`sub` 非空、`scope` 包含 `openid`。伪造 opaque 字符串实测返回 `{"active":false}` 被拒（`.code = token_inactive`）。

**B. JWT access token（refresh 带 `resource` 等场景）—— 本地 JWKS 验签：**

- 实测 header：`{"alg":"ES384","typ":"at+jwt","kid":"..."}`。**注意 Logto 默认签名算法是 ES384（P-384），不是 ES256/RS256**，而共享 `jwt-verifier.js` 只支持 RS256/PS256/ES256/EdDSA，所以 `server/logto.js` 对 ES384 直接用 `node:crypto` 按 `ieee-p1363` 验签（其他白名单 alg 复用 `verifyJwtSignature`）。
- JWKS 地址：`${LOGTO_INTERNAL_URL}/oidc/jwks`（从 `issuer` 推导 `/oidc` 前缀，回环拉取无需公网 DNS），缓存 10 分钟，`kid` 未知时带 15 秒冷却强制刷新。
- 实测真实 JWT payload（脱敏整理）：

```json
{
  "jti": "0Niv8XeZuEqvvV2StFW8oBc7cvPxQexK8Q2mm_mufxF",
  "sub": "tkscds6ejcwd",
  "iat": 1798882322,
  "exp": 1798885922,
  "scope": "",
  "client_id": "yztvknv0ygjxi2lwy5v9t",
  "iss": "https://logto.eating-shits.dynv6.net/oidc",
  "aud": "https://taskmaster-api.local",
  "acr": "urn:logto:acr:1fa",
  "amr": ["pwd"],
  "auth_time": 1798882321
}
```

- 可见 JWT claims 绑定客户端用的是 **`client_id`**（同时兼容 `azp` 回退），`aud` 是 **resource indicator 字符串**，`scope` 是 API scope 字符串（用户未分配含 resource scope 的角色时甚至可为空字符串，因此 JWT 分支**不强制要求** `openid` 出现在 `scope` 里，而是通过绑定 SPA `client_id` + 指定 `aud` + 非空 `sub`（且 `sub != client_id`）防机器 token 混用）。

### 4.4 refresh token 实测结论

- Logto 按 OIDC Core 规范：当 `prompt` 不包含 `consent` 时会**丢弃** `offline_access` scope（返回 `scope: "openid profile email"`）。
- Logto 源码 `issueRefreshToken` 条件为：`code.scopes.has('offline_access') || (client.applicationType === 'web' && metadata.alwaysIssueRefreshToken)`；Logto 对 SPA 生成的 `application_type` 也是 `'web'`。
- 因此 setup 脚本在 SPA 应用上设置了 `customClientMetadata.alwaysIssueRefreshToken: true`。实测效果：
  - 无需 `prompt=consent`（不弹授权同意页，首方应用 `/consent` 直接 302 跳过）即可在 code 换 token 时拿到 `refresh_token`。
  - `POST /oidc/token` 带 `grant_type=refresh_token&client_id=...&refresh_token=...` 返回 HTTP 200，签发新 `access_token` 并**轮换返回新的 `refresh_token`**；新旧 token 均通过 `verifyAccessToken` 验证。

---

## 5. 公网 / 内网访问策略与 Caddy

配置文件：`caddy/logto.caddy`，包含两个互不冲突的顶层站点（无裸 `eating-shits.dynv6.net`）：

1. `logto.eating-shits.dynv6.net`：
   - `encode gzip` + `reverse_proxy http://127.0.0.1:13101`（`header_up Host {host}`、`header_up X-Forwarded-Host {host}`、`header_up X-Forwarded-Proto https`、`flush_interval -1`）。
   - **全站开放反代，不设 IP ACL、不 404 任何路径。** 原因：Logto 的核心体验就是公网用户自助注册、在登录页点 Passkey 登录、在 Account Center（`/account`）自行绑定 Passkey。这些路径（`/oidc/*`、`/sign-in`、`/register`、`/create-passkey`、`/account/*`、`/api/experience/*`、`/api/account/*`）相互耦合，若照搬 Pocket ID 的“注册只许内网”ACL 会直接破坏自助注册卖点。
   - 安全边界由 Logto 自身保证：管理 `/api/*` 必须带有效 Management API token；普通用户登录 token 不能调用管理接口；Caddy 反代开放不等于匿名可管理。
2. `logto-admin.eating-shits.dynv6.net`：
   - 反代 `http://127.0.0.1:13102`（Admin Console HTML/JS 在 `/console` 下，管理 API 请求走同源 `/api` 或 Core `logto.eating-shits.dynv6.net` 的 `/api`，均已在 `connect-src` CSP 内实测正常）。
   - 整个站点加 `@logtoAdminLocal remote_ip ...`（与 `taskmaster.caddy` 相同的 10 段内网/回环/Tailscale/家庭 IPv6 网段列表），白名单内正常反代，白名单外 `handle` 块统一 `respond 404`。
   - 管理员浏览器需要同时能访问公网 Core 域名 `logto.eating-shits.dynv6.net`（CSP `connect-src` 包含它）。

上线步骤（**主 Agent 执行**，本任务未碰线上 Caddy）：

1. 修正 DNS：确保 `logto.eating-shits.dynv6.net` 与 `logto-admin.eating-shits.dynv6.net` 的 CNAME 指向正确的公网后缀（当前任务全程回环测试，未依赖公网解析）。
2. 将 `caddy/logto.caddy` 拷贝到 cuteboi 的 Caddy import 目录（与 `taskmaster.caddy` 同目录，即宿主机 `/home/fatty/data/caddy/data/taskmaster-caddy/logto.caddy`）。
3. 执行 `caddy validate` / `caddy fmt` 检查后再 reload Caddy 容器（主 Agent 已有统一流程，不要影响正在运行的其它站点）。
4. 上线后在公网浏览器访问 `https://logto-admin.eating-shits.dynv6.net/console` 验证管理台登录（管理员密码在 `~/data/logto/data/admin-credentials.txt`）。

---

## 6. 用户视角 UX：首次注册 / 登录 / Passkey 绑定（真实浏览器实测）

以下流程**不是推测**：我们在本地用 Chrome（`--headless=new` + CDP `WebAuthn` 虚拟认证器，开启 residentKey 和 userVerification），通过 `--host-resolver-rules` 与本地自签 TLS 反代把 `https://logto.eating-shits.dynv6.net` 映射到 cuteboi 回环 Logto，在与生产完全一致的公网 origin 和 RP ID 下跑通了**真实 WebAuthn `credentials.create` 与 `credentials.get` 仪式**（测试完成后已清理测试用 passkey 与临时测试用户，无遗留孤儿凭据）。

### 6.1 登录页长什么样（实测渲染出的界面）

未登录打开受保护页面或 `mintLocalRegisterUrl` 时，浏览器会跳到 Logto 自己的登录页 `https://logto.eating-shits.dynv6.net/sign-in?app_id=...`（HTTP 200，React 渲染完成）：

- 标题：`Sign in to your account`（界面语言按浏览器语言自动检测，中文浏览器显示中文；`languageInfo.autoDetect = true`）。
- 输入框：`Username`、`Password`。
- 主按钮：`Sign in`。
- 链接：`No account yet? Create account`（指向 `/register?app_id=...`）。
- 独立次级按钮：**`Continue with passkey`**（Passkey 一键登录按钮，始终显示在登录页）。
- 开启 `allowAutofill: true` 时还支持条件式 Passkey 自动填充（conditional UI）。

### 6.2 新用户公网自助注册步骤（无需邮箱、无需 SMTP）

当前配置：`signInMode = SignInAndRegister`、`signUp = { identifiers: ["username"], password: true, verify: false }`、`forgotPasswordMethods = []`、`passkeySignIn = { enabled: true, showPasskeyButton: true, allowAutofill: true }`。

一步步操作：

1. 用户在 Taskmaster 登录页点 Logto 登录，到达 Logto `/sign-in` 页面后点击 **`Create account`**。
2. 第 1 步（`/register`）：页面标题 `Create your account`，只需输入 **Username**，点 `Create account`。
3. 第 2 步（`/register/password`）：页面标题 `New password`，填写 `Password` 和 `Confirm password` 两个框（最少 8 位；我们已关闭外网 HaveIBeenPwned 泄露库查询以避免离线/内网环境卡顿），点 **`Save password`**。
   - **不需要邮箱、不需要手机、不需要收验证码、不需要 SMTP 服务器**。
4. 紧接着跳到 `/create-passkey`：标题 `Simplify your sign-in / Create a passkey`，说明可用设备生物识别或安全密钥注册，主按钮 **`Create a passkey`**，左上角有 **`Skip`** 链接。
   - 点 `Create a passkey`：浏览器弹出系统 WebAuthn 创建窗口（Windows Hello / Touch ID / 手机扫码或硬件安全密钥）→ 验证完成 → Logto 自动完成 OIDC 登录并带 `code` 跳回 Taskmaster！实测 Token 交换 HTTP 200、拿到 `refresh_token`、`verifyAccessToken` 验证通过，**注册完无需再用密码登一次**。
   - 点 `Skip`：跳过本次 Passkey 引导，直接带 `code` 跳回 Taskmaster 完成登录（用的是用户名+密码会话）。注意源码语义：**注册时 Skip 只对本次 interaction 生效**，下次未绑 Passkey 登录可能还会提示一次；而在登录环节 Skip 会把 `passkeySignIn.skipped=true` 写入用户配置持久记住。

**当前限制如实说明：**

- 在该配置下，**自助首次建号必须设置用户名和密码**，还不是“纯 Passkey 无密码直接建号”（Passkey 是在建号后立即引导绑定、或登录后在账号中心绑定）。这样兼顾了“无邮箱可恢复/可备用登录”和 Logto 1.47 稳定的 identifier 注册流程。
- 因为没有配置 SMTP/短信服务，忘记密码时不能自助发邮件重置（`forgotPasswordMethods` 已清空避免页面上出现点了却收不到信的死链），只能由管理员在 Admin Console 重置；绑了 Passkey 的用户可直接用 `Continue with passkey` 免密登录绕过密码。

### 6.3 已登录用户绑定 / 管理 Passkey（`mintLocalRegisterUrl`）

`provider.mintLocalRegisterUrl()` 返回固定 URL：

`https://logto.eating-shits.dynv6.net/account/passkey/add`

- origin 严格为 `https://logto.eating-shits.dynv6.net`（与 `provider.issuer` 的 origin 一致），不带 OIDC `code` 参数或一次性密钥，避免前端 `location.replace` 直接打开时缺 PKCE verifier 的问题。
- 页面 HTTP 200，未登录时会自动引导到 Logto 登录页（含用户名密码登录、创建账号、Passkey 登录），登录后回到 `/account/passkey/add`。
- 绑定实测三步：
  1. `Create a passkey` 页面点 `Continue` → 浏览器弹 WebAuthn 系统窗口 → 验证通过。
  2. 跳转到 **Passkey 命名页**（`Name this device passkey`）：在 `Name` 输入框给设备起名（也可保留默认），点 `Continue`。
     - 文案小瑕疵如实记录：此页提示语写着 `You have successfully verified this device for 2-step authentication...`，虽然它是 Passkey 登录凭据也会显示 “2-step authentication” 字样，不影响功能。
  3. 跳转到 `/account/passkey/success`：`Passkey added! Your passkey has been successfully linked to your account.`。
- 之后在 Taskmaster 退出登录再点 Logto 登录 → 点 `Continue with passkey`（或系统条件式 autofill）→ 浏览器验证 Passkey → 直接拿到 `code` 登录成功（实测 Passkey-only 登录与 `master` 密码登录 `sub` 一致）。
- Passkey 参数实测：WebAuthn 注册 options 返回 `rp.id = "logto.eating-shits.dynv6.net"`、`residentKey: "required"`、`requireResidentKey: true`、`userVerification: "required"`。登录体验页和账号中心同在 `logto.eating-shits.dynv6.net` 域下，**RP ID 一致、无跨子域坑**。
  - 代价：Passkey 与该域名绑定，若未来更换 `ENDPOINT` 域名，已绑 Passkey 不可跨域使用，需要重新绑定。
  - 真机系统弹窗样式（Windows Hello 指纹/PIN、macOS Touch ID、手机 Passkey）取决于用户设备和浏览器，虚拟认证器已证明协议与回调链路正确。

---

## 7. 与 Pocket ID 的客观对比

| 维度 | Pocket ID（现有方案） | Logto（本方案，v1.47.0 实测） |
| --- | --- | --- |
| 许可证 | BSD 2-Clause（宽松） | MPL-2.0（文件级弱 copyleft，非 MIT） |
| 部署复杂度 | 极低：单个 Go 二进制 / 单容器 + SQLite，无需外部数据库 | 较高：需要独立 PostgreSQL + Node 运行时 + 275MB release 包（解压后 `app` 约 1.4GB）+ CLI 种子与 alteration 迁移 + Management API 初始化 |
| 磁盘 / 内存占用 | 很小（Go 进程 + SQLite） | 明显更大：cuteboi 实测 Logto core RSS 约 **286 MB**，本实例 PG 主进程 RSS 约 **29 MB**（另有子进程/共享缓冲），磁盘占用 `app` 1.4GB + `pg` 68MB + `pgsql-root` 74MB |
| 首次注册 UX | 默认不开放公网自助注册：由管理员建用户或发一次性链接，新用户点开链接直接绑 Passkey 即完成（可完全无密码） | 开放公网自助注册：**用户名 → 密码（≥8位）→ 引导绑 Passkey（可 Skip）**，全程无需邮箱；也可用邮箱/手机作 identifier（但那需要配 SMTP/SMS） |
| Passkey 登录 UX | 首页直接 Passkey 登录，界面极简 | 登录页有 `Continue with passkey` 按钮 + 条件式 autofill，实测 Passkey-only 登录顺畅；界面元素与文案比 Pocket ID 多一些 |
| 运维与扩展性 | 适合个人/小团队“只要 Passkey 认证”，简单稳定 | 适合需要多用户自助管理、OAuth 应用/M2M/API Resource 细分权限、组织、未来接社交登录/邮箱验证码的复杂场景；功能多但配置面和升级迁移成本更高 |
| 备份/升级 | 备份 SQLite 文件即可 | 升级前需备份 PostgreSQL（`pg_dump`），大版本升级需跑 `npm run alteration deploy` 数据库迁移 |

---

## 8. 现有运行状态与对接说明（cuteboi）

### 8.1 当前运行状态（收尾时已保持运行）

- `pg`: 运行中（PID 文件 `~/data/logto/run/pg.pid`，监听 `127.0.0.1:15433`，日志 `~/data/logto/logs/pg.log`）。
- `core`: 运行中（PID 文件 `~/data/logto/run/core.pid`，13101 / 13102 已监听，日志 `~/data/logto/logs/logto.log`）。
- 启动约 18 秒后 OIDC discovery 就绪（首次冷启动模块加载在 2 核机上约 15~25 秒）。回环 `curl http://127.0.0.1:13101/oidc/.well-known/openid-configuration` 返回 200，`issuer` 为 `https://logto.eating-shits.dynv6.net/oidc`。
- 日志里有一条上游告警 `oidc-provider WARNING: Unsupported runtime. Use Node.js v22.x LTS, or a later LTS release.`（cuteboi 系统 Node 为 `v20.19.2`）。实测 OIDC discovery、授权码 PKCE、token 签发、introspection、ES384 JWT 验签、refresh 轮换、WebAuthn 绑定与 Passkey 登录全部正常；若后续升级 Logto 或遇运行时问题，可考虑给 Logto 单独放一份 Node 22 用户态二进制。
- Admin Console 初始管理员已创建（`admin` 用户名，角色含 `user` 与 `default:admin`，admin 租户 `signInMode` 已自动切为 `SignIn`），回环 `http://localhost:13102/console/` 返回 HTTP 200。
- 默认用户 `master` 已存在（ID `tkscds6ejcwd`），密码见凭据文件；实测测试期间给其临时绑定的 Passkey 已删除，当前为干净密码登录状态（可自助绑 Passkey）。
- 密码与密钥文件权限均为 `0600`（目录 `~/data/logto/data` 为 `0700`）。
- **未改动** `~/data/taskmaster/.env`、未重启/停止 Pocket ID、ZITADEL、Caddy 或任何 Docker 容器。

### 8.2 主 Agent 接线方式

- `server/logto.js` 导出 `readLogtoConfig(env)` 和 `createLogtoProvider(cfg, { fetchImpl })`（同步返回 provider 对象，字段严格符合契约：`authorizationEndpoint = <issuer>/auth`、`tokenEndpoint = <issuer>/token`、`extraParams` 含 `resource`、`allowRegistration: true` 等）。
- `verifyAccessToken` 返回 claims 对象（至少含 `sub`，网关现有 `req.authUser = claims.sub` 可直接使用）。
- 把 `~/data/logto/.env.taskmaster` 中的非敏感 `LOGTO_*` 键合入网关实际使用的 `.env`（保留 `LMSTUDIO_API_KEY` 等原有键），重启网关即可；若要换默认 provider 或在前端切换 provider，由主 Agent 在其负责的 `server/config.js` / `server/app.js` / `web/*` 中接入。
- `caddy/logto.caddy` 由主 Agent 拷入 Caddy import 目录并 reload，同时修正两个域名的 CNAME 目标后缀。

### 8.3 常用运维命令

```bash
# 在 cuteboi 上（无需 root）
bash ~/data/logto/logto-user-service.sh status [all|pg|core]
bash ~/data/logto/logto-user-service.sh start  [all|pg|core]
bash ~/data/logto/logto-user-service.sh stop   [all|pg|core]
bash ~/data/logto/logto-user-service.sh restart [all|pg|core]
tail -f ~/data/logto/logs/logto.log
```

脚本的 `stop` / `status` 会校验 `/proc/<pid>/cmdline` 必须包含本部署独有路径标记（PG 为 `/home/fatty/data/logto/pg`，core 为 `/home/fatty/data/logto/app/packages/core`），不会误杀其它 node/postgres 进程。`stop pg` 使用 `pg_ctl -m fast` 正常关库。

幂等重跑自动配置（在 cuteboi 上）：

```bash
# 在 /tmp 下按 server/ + scripts/ 相对结构放置仓库的 server/logto.js、server/jwt-verifier.js、scripts/setup-logto.mjs
node /tmp/logto-setup/scripts/setup-logto.mjs -- --env-file /home/fatty/data/logto/.env.taskmaster
```

（注意 Node 20 有同名内置 CLI 参数 `--env-file`：脚本已同时兼容 `process.execArgv` 与 `--` 分隔符两种调用，但首次运行时目标 `.env` 文件需存在或用 `--` 分隔符，最稳写法就是上面加 `--` 的形式。）

### 8.4 回滚 / 彻底停用方法

1. 若已上线 Caddy：把 `/home/fatty/data/caddy/data/taskmaster-caddy/logto.caddy` 移走（或改名为 `logto.caddy.disabled`），reload Caddy，并撤销网关 `.env` 中的 Logto 配置后重启网关（恢复 Pocket ID 配置）。
2. 停止并禁用自启（本部署没有 systemd/自启项，重启 cuteboi 后不会自动拉起）：执行 `bash ~/data/logto/logto-user-service.sh stop all`。不会触碰 `15432` 的 ZITADEL 数据库或其它服务。
3. 如需彻底清理（可选，不可逆）：确认已备份后删除 `~/data/logto` 目录即可；不影响系统其它目录。

---

## 9. 验证记录

- 离线测试（本地 Windows 通过）：
  - `node scripts/test_logto_provider.mjs` → `9/9 tests passed`（含 ES384/ES256 自签 JWT、坏签名、iss/exp/nbf/aud/client_id/sub/alg 拒绝、opaque introspection 通过与各类拒绝、`mintLocalRegisterUrl` origin）。
  - `python scripts/test_logto_caddy.py` → 通过（两个独立站点、13101/13102 上游、`logto` 无 ACL/404 阻断、`logto-admin` 有完整 `remote_ip` 列表和 `respond 404`）。
- cuteboi 实机验证：
  - `scripts/logto-user-service.sh` 完整跑过 `stop all` → `start all` → `status`，进程与端口恢复，discovery HTTP 200，`issuer` 正确，`/account/passkey/add` 与 `13102/console/` 均 HTTP 200。
  - `scripts/setup-logto.mjs` 在 cuteboi（Node v20.19.2）实际运行两次成功（幂等，第二次保留目标 `.env` 中已有的 `LMSTUDIO_API_KEY` 等其他键不变，文件权限 0600）。
  - setup 内建验收全部通过：完整 OIDC Authorization Code + PKCE S256 拿 code → 换 `access_token` → `verifyAccessToken` 通过（opaque，introspection 路径）；`refresh_token` 刷新 200 且轮换新 `refresh_token`，新 token 验签通过；显式 `resource` 刷新出的 **ES384 JWT** 通过本地 JWKS 验签（`aud = "https://taskmaster-api.local"`）；伪造的 3 段假 token 与随机 opaque 假 token 分别被以 `token_malformed` 和 `token_inactive` 拒绝。
  - 真实 Chrome + WebAuthn 虚拟认证器 E2E：自助注册新用户（用户名 → 密码 → 创建 Passkey）→ 直接带 code 回调换 token 验签通过 → 用 Passkey 单独登录该新用户成功且 `sub` 一致（临时用户已删除）；对 `master` 完成账号中心 Passkey 绑定并实测 `Continue with passkey` 一键登录与刷新验签通过（测试 Passkey 已删除）。
