# Taskmaster + Pocket ID (passkey 登录) 集成说明

> 当前状态（2027-01-02 13:40 已正式上线公网 HTTPS）：
> - **Taskmaster 公网入口**：`https://taskmaster.eating-shits.dynv6.net/`（真实 Let's Encrypt 证书，未登录只见全屏登录页）。
> - **Pocket ID 公网入口**：`https://pocketid.eating-shits.dynv6.net/`（`APP_URL` 已是该域名，真实 Let's Encrypt 证书；passkey 登录公网开放，passkey 注册仅限内网）。
> - **Memos 与 nftables 未受影响**：`https://eating-shits.dynv6.net/`（Memos）与原有 `/auth/admin` ACL 原封不动（实测 200）；nftables 未改。Caddy 改动仅主 `Caddyfile` 末尾一行 `import /data/taskmaster-caddy/*.caddy` + 独立文件 `taskmaster.caddy`。
> - **已用真实公网域名 + 真实 passkey（WebAuthn 虚拟验证器）跑通完整 E2E**，并在真实生产 Caddy 上验证了普通用户 `fatty` 非 root 回滚与恢复（回滚时 Memos 仍 200）。下文 §6 保留一次性接线的操作记录与复现命令。

## 1. Pocket ID 是什么、有没有 SDK / import？

**不需要 SDK，也不需要 import 什么包。** Pocket ID 就是一个标准的 **OpenID Connect (OIDC) / OAuth 2.0** 身份提供方，用的是纯标准协议 + 官方公开端点：

- 它的官方 npm SDK 并不是必需的；Taskmaster 坚持**零构建、零外部 npm 依赖**，直接用 Web 标准 API 对接：
  - 浏览器端：`web/auth.js` 用 `crypto.getRandomValues` + `crypto.subtle.digest('SHA-256')` 生成 PKCE S256 `code_challenge`，走 **Authorization Code + PKCE 公共客户端流程（public client, `token_endpoint_auth_method=none`）**，通过 `fetch` 调它的 `/api/oidc/token` 换票/刷新（Pocket ID 的 token/revoke/end-session 端点官方自带 `Access-Control-Allow-Origin: *`，纯前端 `fetch` 直接跨域调用无需代理）。
  - 服务端：`server/` 网关用 Node 20 内置 `crypto.verify` 验证 Pocket ID 签发的 access token（`typ: at+jwt` JWT，从 Pocket ID 的 JWKS 公钥验签），不需要 `jsonwebtoken`、`openid-client` 等任何依赖。
- 用户登录用的是 **passkey**（手机指纹/人脸、Windows Hello、硬件安全密钥），**没有密码**；Taskmaster 页面本身**永远接触不到 passkey**，只拿到 OIDC 令牌。
- Pocket ID 下载的是单个可执行文件（`pocket-id_linux_amd64` / `pocket-id_windows_amd64.exe`），既可用 Docker 跑，也可以直接当普通用户跑二进制（今晚 cuteboi 就是普通用户 `fatty` 直接跑二进制，不需要 Docker/root）。

## 2. 整体架构（数据流）

```text
浏览器 (手机 / 电脑)
  | 1. 打开 Taskmaster 网页，点「使用 Pocket ID 登录」
  |    (未登录时绝不请求 /v1/*，避免触发 CrowdSec 401 封禁)
  v
Pocket ID (独立 HTTPS 主机名，例如 https://pocketid.xxx / 今晚测试是 http://localhost:14111)
  | 2. 弹出 passkey 验证（指纹/PIN/安全密钥）→ 返回带 code 的跳转 (302)
  v
Taskmaster 网页 (web/auth.js + app.js)
  | 3. 前端用 code + code_verifier 直接 fetch Pocket ID /api/oidc/token 换 access_token (JWT) + refresh_token
  | 4. 请求 ./v1/chat/completions 时带 Authorization: Bearer <Pocket ID access_token>
  v
Taskmaster 网关 (server/index.js，跑在 cuteboi)
  | 5. 拉取并缓存 Pocket ID JWKS，验签并检查 iss / aud / client_id / exp / sub / openid scope
  | 6. 校验通过后，由网关在服务端注入 LMSTUDIO_API_KEY（存在 ~/data/taskmaster/.env，0600，不进浏览器）
  v
Windows LM Studio (http://8G.local:1234/v1)
  - cuteboi 通过局域网 mDNS 主机名 8G.local 找到 Windows（IP 变化自动跟随）
  - 模型 huihui-granite-4.0-h-tiny-abliterated-i1（API 标识 granite-tiny）
  - 网页拿到模型 tool_calls 后仍在浏览器本地执行 roll_dice，再回传给模型生成最终回答
```

### 为什么用「Public 客户端 + 网关验 token」而不是手填 Bearer 或 oauth2-proxy？

- 页面是纯静态 SPA，拿 **Pocket ID Public Client（无 client secret，强制 PKCE S256）** 登录是官方为浏览器应用设计的标准方式（文档明确说明 Public 客户端用于 SPA、无需 secret、必用 PKCE）。
- 不再需要 `#token=` 配对二维码、不再需要手贴 token；刷新令牌由 `web/app.js` 自动轮换（`offline_access` 让刷新令牌在 Pocket ID 会话过期后仍可用）。
- 真正的权限把关在 `server/` 网关：浏览器传来的 Pocket ID token 会被严格检查，通过后由网关去调需要 API Key 的 LM Studio，**LM Studio 的 API Key 永远不会下发到浏览器**。
- 不引入 oauth2-proxy / caddy-security 等额外组件；Caddy 做反向代理 + 在内网 ACL 上把关 passkey 注册。

### 2.1 全屏登录门与 passkey 注册内网限制（Caddy ACL）

**1. 未登录只见全屏登录页**

- `web/index.html` 静态 HTML 默认就显示全屏 `#login-screen`、给整个应用容器 `#app-shell` 加上 `hidden`，所以 JS 加载完成前也不会闪出聊天、输入框、设置按钮。
- 未登录时 `updateAuthUi()` 会清空 `#chat` DOM、关掉 `#settings-dialog`，浏览器里只剩居中的登录卡片和「使用 Pocket ID 登录」按钮；登录回调换票成功后才隐藏登录页并渲染应用。退出登录、刷新令牌失败都会立即回到纯登录页。

**2. passkey 注册走哪个 path？（path = 域名后面 `/...` 的那段 URL 路径）**

passkey 注册发生在 **Pocket ID 自己的域名**上，不在 Taskmaster 的 `/taskmaster/` 路径下。Pocket ID 的页面路径由它固定提供（前端路由清单已核对），相关路径分两类：

| 类型 | URL path | 作用 |
|------|----------|------|
| 注册页面（内网专属） | `/signup`、`/signup/add-passkey`、`/signup/setup`、`/signup/welcome`（即 `/signup` 和 `/signup/*`） | 注册/绑 passkey 的页面；用一次性登录码登录后也会跳到 `/signup/add-passkey` |
| 邀请链接（内网专属） | `/st` 和 `/st/*`（如 `/st/<token>`） | 新用户注册邀请链接 |
| 账户内添加 passkey 页（内网专属） | `/settings/account` | 已登录用户点「Add passkey」的页面 |
| 注册/管理 API（内网专属，硬门槛） | `/api/webauthn/register` 和 `/api/webauthn/register/*`（`/start`、`/finish`）、`/api/webauthn/reauthenticate`、`/api/webauthn/credentials` 和 `/api/webauthn/credentials/*`、`/api/signup` 和 `/api/signup/*` | 真正创建凭证、sudo 确认、增删改 passkey 的后端接口 |
| 管理后台（内网专属） | `/settings/admin` 和 `/settings/admin/*`、`/api/admin` 和 `/api/admin/*` | Pocket ID 管理员后台与接口（同样只允许内网） |
| **登录路径（公网必须放行）** | `/login*`、`/lc/*`（一次性登录码换会话，跳内网页面仍受内网 ACL 拦截）、`/authorize`、`/interaction*`、`/end-session`、`/api/webauthn/login/start`、`/api/webauthn/login/finish`、`/api/oidc/*`、`/.well-known/*`、`/api/application-assets/*` 等 | 公网用户登录、换 token、刷新 token 所需，**绝不封锁** |

**3. Caddy 里的规则（与 `/auth/admin` 完全同款）**

所有 Taskmaster 的 Caddy 配置都放在**独立文件 `caddy/taskmaster.caddy`**（规范源在仓库；cuteboi 主副本在 `~/data/taskmaster/caddy/taskmaster.caddy`，生效文件在宿主 `/home/fatty/data/caddy/data/taskmaster-caddy/taskmaster.caddy` → 容器内 `/data/taskmaster-caddy/taskmaster.caddy`）。主 `Caddyfile` 只在顶层末尾多一行 `import /data/taskmaster-caddy/*.caddy`（复用容器已挂载的 `./data` → `/data`，不改 `docker-compose.yml`、不重建容器）。

该文件内有两个**独立主机名**站点：`taskmaster.eating-shits.dynv6.net` 反代到网关 `http://127.0.0.1:18081`，以及 `pocketid.eating-shits.dynv6.net` 反代到 Pocket ID `http://127.0.0.1:14111`。注意文件里**不能**再写 `eating-shits.dynv6.net { ... }`（主 Caddyfile 已有该站点块，Caddy 会报 `ambiguous site definition` 拒绝加载），所以 Taskmaster 也用独立子域名（你之前确认过单独域名可以）。Pocket ID 站点中的内网 ACL 段为：

```caddy
@pidLocalOnly path /signup /signup/* /st /st/* /settings/account /settings/admin /settings/admin/* /api/signup /api/signup/* /api/webauthn/register /api/webauthn/register/* /api/webauthn/reauthenticate /api/webauthn/credentials /api/webauthn/credentials/* /api/admin /api/admin/*

handle @pidLocalOnly {
  @pidLocalAllowed remote_ip 127.0.0.0/8 ::1 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 100.64.0.0/10 fe80::/10 fd7a:115c:a1e0::/48 2408:8248:602:de00::/64 2408:8248:607:9760::/64
  handle @pidLocalAllowed {
    reverse_proxy http://127.0.0.1:14111
  }
  handle {
    respond 404
  }
}

handle {
  reverse_proxy http://127.0.0.1:14111
}
```

- 内网白名单网段取自现有 `/auth/admin` 的 `@adminAllowed`（回环、RFC1918 内网、Tailscale `100.64.0.0/10`、链路本地及 IPv6 段），并额外加入当前家庭 IPv6 前缀 `2408:8248:607:9760::/64`（因为旧 `/auth/admin` 写死的 `2408:8248:602:de00::/64` 已不是当前前缀，不加的话自己家 IPv6 访问会被拦成 404——已在真实生产 Caddy 上做 A/B 验证：加之前 Windows 公网 IPv6 访问 `register/start` 返回 `404`，加之后返回后端的 `401`）。未命中白名单一律 `404`（不暴露接口是否存在），与 `/auth/admin` 策略一致。`/auth/admin` 本身的配置未改动。
- Caddy 没有配 `trusted_proxies` 时，`remote_ip` 只看真实 TCP 对端 IP，客户端伪造 `X-Forwarded-For` / `X-Real-IP` **无效**（已用真实 Caddy 二进制实测验证）。
- 双重保险：`scripts/setup-pocket-id.mjs` 每次运行都会确保 Pocket ID 自身的 `allowUserSignups` 为 `"disabled"`（当前实例实测本来就是 `disabled`）。
- **效果**：公网用户访问 Taskmaster → 看到 `公网访问 · Public` 徽标与登录按钮（无 Register 按钮）→ 点登录去 Pocket ID 做 passkey 验证 → 回来正常使用；公网用户手动敲 `/signup/add-passkey`、`/settings/account`、邀请链接或直接调注册 API 全部得到 404。从内网（家里 Wi-Fi / LAN）访问则显示 `本地访问 · Local` 徽标，并在登录卡片显示本地专属「注册 Passkey（仅本地 Local）」按钮（`web/access-ui.js` + 网关 `POST /api/register-local`），点击会在**新浏览器标签页**打开 Pocket ID 一次性登录码（OAT）链接（原 Taskmaster 标签页保持不动），在新标签页点击 **Sign in** 确认登录后进入 `/signup/add-passkey` 绑定 passkey（手动确认可防止链接扫描器消耗 OAT），完成后切回原标签页登录；也可以直接打开这些注册路径绑定新 passkey。
- **主页 Register 按钮的安全边界**：Taskmaster 站点同样用互斥 `handle @localClient`（`@localClient` 的 CIDR 列表与下方 `@pidLocalAllowed` 逐字一致，由 `scripts/test_caddy_acl.py` 断言）向网关发送 `X-Taskmaster-Access-Mode: local|public`（`header_up` 覆盖客户端伪造值）；网关 `server/access.js` 只在 TCP 对端为回环地址时信任 `local`（`public` 永远优先）。`POST /api/register-local` 非本地一律 `404`、无服务端 API Key 为 `503`、上游 Pocket ID 管理接口失败为 `502`；`STATIC_API_KEY` 只从服务端环境变量或 `pocket-id/pocket-id.env` 读取，绝不进入浏览器或 git。Pocket ID 的 `/lc/<code>` 属于公开登录路径（见下表放行规则），OAT 换到会话 cookie 后跳转到内网放行的 `/signup/add-passkey`。

## 3. Pocket ID 里自动建了什么（`scripts/setup-pocket-id.mjs`）

脚本通过 Pocket ID 的 `STATIC_API_KEY`（只写在本机 `pocket-id.env`，0600）调官方 REST API（`X-API-Key` 头）幂等完成，可重复运行不会重复建对象：

1. **用户组**：`taskmaster-users`（可按需改名），只允许这个组登录 Taskmaster 客户端（Pocket ID 的 Access 控制层把关，不在组里的人直接被 Pocket ID 拒绝）。
2. **管理员账号**：默认用户名 `master`（首次创建时设 `isAdmin: true`）。初次建号时还没有 passkey，脚本通过官方接口生成 **one-time-access-token**（一次性登录码，链接形如 `<issuer>/lc/<code>`，默认 24h 有效），打开后确认登录即可去绑定自己的 passkey。也可以在 Pocket ID 管理后台直接管理用户。
3. **OIDC 客户端**：
   - `Name`: `Taskmaster Web`
   - `Client type`: **Public**（`isPublic: true`），`pkceEnabled: true`，`skipConsent: true`（不反复弹授权同意页）
   - `isGroupRestricted: true` + 允许组 = `taskmaster-users`
   - `callbackURLs` / `logoutCallbackURLs`：脚本按参数精确注册（**必须与浏览器地址完全相等，包括末尾斜杠**）
4. 强制 `allowUserSignups = "disabled"`（若当前不是 `disabled` 则通过 `GET` + `PUT /api/admin/application-configuration` 幂等改回 `disabled`；当前 cuteboi 实例本来就是 `disabled`），关闭 Pocket ID 自身的公开自助注册。
5. 把非敏感配置写进 `~/data/taskmaster/.env`（保留原有 `LMSTUDIO_API_KEY` 不变，权限保持 `0600`）：
   - `POCKET_ID_ISSUER`、`POCKET_ID_CLIENT_ID`、`POCKET_ID_INTERNAL_URL`、`LMSTUDIO_BASE_URL`。

### 网关验证 access token 的 7 条规则（`server/jwt-verifier.js`）

只有全部通过才会转发到 LM Studio，任何一条失败返回 `401`：

1. JWT header 的 `alg` 只允许白名单（`RS256` / `PS256` / `ES256` / `EdDSA`），拒绝 `alg: none`。
2. `typ` 是 `at+jwt`。
3. 用 Pocket ID `/.well-known/jwks.json` 里的对应公钥（按 `kid` 查找、缓存 10 分钟、遇到未知 `kid` 自动刷新防密钥轮换误杀）验证签名通过。
4. `iss` 等于 `POCKET_ID_ISSUER`。
5. `aud`（数组或字符串）包含 `POCKET_ID_CLIENT_ID`。
6. `client_id` claim 严格等于 `POCKET_ID_CLIENT_ID`（别的应用/客户端拿到的 token 不能用）。
7. `exp` 未过期（允许 60s 时钟偏差），`sub` 是真实用户（拒绝 `client-` 开头的 client_credentials 机器令牌），且 scope 含 `openid`。

此外网关只暴露允许的上游子路径（`GET /v1/models*`、`POST /v1/chat/completions`、`completions`、`embeddings`），禁止访问 LM Studio 管理接口或静态目录之外的文件（屏蔽 `.env` 等点开头的文件）。

## 4. cuteboi 上今晚的运行状态与文件位置（全部在 `~/data/taskmaster/` 内）

```text
~/data/taskmaster/
├── web/                        # 网页（index.html, app.js, auth.js, llm.js, tools.js, styles.css）
├── server/                     # 零依赖 Node 网关（app.js, config.js, jwt-verifier.js, upstream.js, static-files.js, index.js）
├── scripts/                    # setup-pocket-id.mjs, pocketid-user-service.sh, deploy-cuteboi.sh, rollback-caddy-pocketid.sh
├── pocket-id/
│   ├── bin/pocket-id           # v3.6.0 官方 Linux amd64 二进制（SHA256 与 GitHub release checksums.txt 核对一致）
│   ├── pocket-id.env           # APP_URL / PORT / ENCRYPTION_KEY / STATIC_API_KEY / DB 路径（0600）
│   └── db/                     # SQLite 数据库（用户、passkey、客户端、密钥都在这里，备份必须连同 pocket-id.env 的 ENCRYPTION_KEY 一起备）
├── .env                        # LMSTUDIO_API_KEY + POCKET_ID_* + LMSTUDIO_BASE_URL（0600，不进 git）
├── run/                        # PID 文件与 last-caddy-backup 指针
├── logs/                       # pocket-id.log / gateway.log
└── backups/
    └── 2027-01-02-pocket-id-prep/   # 今晚改动前备份的 Caddyfile、nftables.conf、docker-compose.yml、.env、STATE.md（含原始 SHA256 与 Caddy 运行配置）
```

进程只监听本机回环地址，由系统 Caddy 反向代理到公网（Compose 容器化后端口与 Caddy 配置完全不变）：

- Pocket ID：监听 `127.0.0.1:14111`，`APP_URL=https://pocketid.eating-shits.dynv6.net`（公网 `https://pocketid.eating-shits.dynv6.net`）
- 网关：监听 `127.0.0.1:18081`，`POCKET_ID_ISSUER=https://pocketid.eating-shits.dynv6.net`（公网 `https://taskmaster.eating-shits.dynv6.net`）
- 系统 Caddy（Docker，80/443）：主 `Caddyfile` 保留 Memos 与 `/auth/admin` 不变，末尾一行 `import /data/taskmaster-caddy/*.caddy` 导入 Taskmaster 的两个独立站点块；容器自动为两个新主机名签发并管理真实 Let's Encrypt 证书。

### 4.1 Docker Compose 部署（cuteboi 生产已上线；官方首选方式）

Pocket ID 官方首选推荐就是 **Docker Compose + `restart: unless-stopped`**。仓库根目录提供 `docker-compose.yml`、`Dockerfile`、`.dockerignore`，与 cuteboi 上 `caddy`/`memos`/`rustdesk` 一致使用 `network_mode: host`、`restart: unless-stopped`、`TZ: Asia/Shanghai`，由 Docker 守护进程负责崩溃自启与开机自启（不再依赖 PID 脚本或 systemd linger）。

- **`pocket-id` 服务**：`ghcr.io/pocket-id/pocket-id:v3`，`user: "1000:1000"`（官方默认镜像用户是 `65532:65532`，而现有 `./pocket-id` 文件属主为 `1000:1000` 且权限 `0600`）。`./pocket-id` 挂载到容器 `/pocket-id-data`，通过 Compose `environment` 覆盖 `DB_CONNECTION_STRING=/pocket-id-data/db`、`CACHE_PATH=/pocket-id-data/cache`、`UPLOAD_PATH=/pocket-id-data/uploads`、`PORT=14111`、`HOST=127.0.0.1`；`APP_URL`、`ENCRYPTION_KEY`、`STATIC_API_KEY`、`TRUST_PROXY` 由 `env_file: ./pocket-id/pocket-id.env` 提供。**磁盘上的 `pocket-id.env` 不改写宿主路径**，以便随时回滚宿主二进制。不配置 Pocket ID 容器 healthcheck（`pocket-id healthcheck` CLI 默认探测 1411，会误报）；由部署脚本在宿主探测 `http://127.0.0.1:14111/healthz`。
- **`taskmaster-gateway` 服务**：根 `Dockerfile`（`public.ecr.aws/docker/library/node:22-slim` 官方 ECR 镜像 + `libnss-mdns`，并只读挂载 `/run/avahi-daemon` 通过宿主 Avahi 解析 `8G.local`，只 `COPY server/` 与 `web/`，`USER 1000:1000`）。`./.env` 只读挂载到 `/app/.env`；`./pocket-id/pocket-id.env` 只读挂载到 `/run/pocket-id.env` 并设 `POCKET_ID_ENV_FILE=/run/pocket-id.env`，网关从文件读取 `STATIC_API_KEY` 而不放进容器环境变量（`docker inspect` 看不到密钥）。`POCKET_ID_ISSUER` 继续取 `.env`。`.dockerignore` 排除 `.env*`、`pocket-id/`、`logs/`、`run/`、`backups/`、`.git`、`.local` 等，密钥绝不进镜像层。
- **铁律**：宿主二进制与容器绝不能同时运行（共享 SQLite DB 且争用端口 14111/18081）。迁移与回滚脚本会自动先停一方再启另一方。

**迁移步骤（在 cuteboi 上执行）**：
1. Docker 权限：`fatty` 不在 `docker` 组（有意保持），使用有密码的 `sudo` 运行部署/管理命令（无需改 `docker` 组）。`docker.service` 已是 `enabled`（开机自启）。注意 cuteboi 的 containerd snapshotter 通过 `socks5://` 守护进程代理解析 `docker.io` 元数据会超时，`Dockerfile` 已从 `public.ecr.aws/docker/library/node:22-slim`（Docker 官方镜像的 ECR Public 镜像源）直接拉取基础镜像。
2. 同步仓库文件到 `~/data/taskmaster/`（含 `docker-compose.yml`、`Dockerfile`、`.dockerignore`、`server/`、`web/`、`scripts/`；不要同步本地 `.env` 或 `pocket-id/`，远端已有生产 `.env` 与数据）。若 `scripts/deploy-cuteboi.sh` 已在远端，也可用它同步代码（它检测到 Compose 容器运行时会跳过 PID 重启）。
3. 运行迁移脚本：
   ```bash
   cd ~/data/taskmaster
   bash scripts/deploy-compose.sh        # fatty 无 docker 组时可用 sudo bash scripts/deploy-compose.sh
   ```
   脚本顺序：先 `docker compose pull pocket-id` 和 `build taskmaster-gateway`（拉取/构建失败时旧服务仍在运行，不影响线上）→ `pocketid-user-service.sh stop all` 停旧进程 → 将 `db/`（含 `pocket-id.db`、`francis.db` 和 WAL，绝不删文件）、`uploads/`、`pocket-id.env`、`.env` 用 `cp -a` 备份到 `backups/<timestamp>-pre-docker/` → 确认 `14111`/`18081` 端口空闲（被未知进程占用则明确报错退出，不强杀）→ `docker compose up -d` → 循环检查 `14111/healthz`、`18081/healthz` 与 `/api/auth-config`（含 `accessMode`），失败自动打印 `docker compose ps` 与尾部日志并以非零退出。

**日常管理（无需再碰 PID 文件）**：
```bash
cd ~/data/taskmaster
docker compose ps
docker compose logs --tail=100 pocket-id taskmaster-gateway
docker compose restart                 # 或 up -d --build taskmaster-gateway（改网关代码后）
```
注意：若 `fatty` 尚未加入 `docker` 组，上述 `docker compose` 命令前加 `sudo`。改 `caddy/taskmaster.caddy` 后仍需运行 `scripts/reload-caddy-import.sh`（Caddy 的 reload 与容器重启相互独立）。

**回滚到宿主二进制（数据与 passkey 保留）**：
```bash
sudo bash ~/data/taskmaster/scripts/rollback-docker.sh   # sudo 下会自动 drop 到目录属主启动旧进程
# 或先仅停服务并移除 Caddy 入口（--stop-services 也会同时停 compose 容器）：
bash ~/data/taskmaster/scripts/rollback-caddy-pocketid.sh --stop-services
```
`rollback-docker.sh` 执行 `docker compose down`（不加 `-v`，只删容器，保留 bind mount 的 `./pocket-id` 全部数据），再调用 `pocketid-user-service.sh start all`（读取未改写的宿主路径 `pocket-id.env` 与 `.env`）并做健康检查。若需从备份恢复数据库，先在双方服务都停止的状态下用 `backups/<timestamp>-pre-docker/db` 覆盖恢复整个 `db/` 目录。

## 5. 现在怎么试用（SSH 本地端口转发方式，不改系统配置）

在你自己的电脑上（Windows/macOS/Linux）开一条普通 SSH 本地转发，把 cuteboi 的两个回环端口映射到本机 `localhost`：

```bash
ssh -N \
  -L 127.0.0.1:14111:127.0.0.1:14111 \
  -L 127.0.0.1:18081:127.0.0.1:18081 \
  -p 222 fatty@eating-shits.dynv6.net
```

保持这个窗口不关，然后在浏览器打开 **`http://localhost:18081/`**：

- **你自己用 passkey 登录（给管理员 `master` 绑定 passkey）**：
  1. 首次使用时，`master` 还没注册 passkey。在 cuteboi 上用官方 CLI 或接口生成一次性登录链接（链接 1 小时有效）：
     ```bash
     # 在 cuteboi 上执行（输出里的 https/http 主机名如果不是 localhost:14111，把 URL 主机部分换成 http://localhost:14111 即可，path /lc/... 不变）
     cd ~/data/taskmaster/pocket-id
     set -a; . ./pocket-id.env; set +a
     ./bin/pocket-id one-time-access-token master
     ```
  2. 把链接最后的域名部分改成 `http://localhost:14111`（例如 `http://localhost:14111/lc/xxxxxxxxxxxx`），在浏览器打开并点确认。
  3. Pocket ID 会自动引导你 **Add a passkey**（Windows Hello / 指纹 / 人脸），加好后点页面上的「Skip」或打开 `http://localhost:18081/` 点「使用 Pocket ID 登录」，以后每次就是一键 passkey 登录。
- 今晚测试时，`master` 的客户端（`Taskmaster Web`）回调地址注册的是 `http://localhost:18081/`。如果以后要加正式域名地址，重跑 `setup-pocket-id.mjs` 传入 `TASKMASTER_EXTRA_CALLBACK_URLS` 即可（见下节）。

> 注意：通过 SSH 转发的 `http://localhost:...` 只适合测试/临时自用。passkey 与主机名绑定——今晚测试环境的主机名是 `localhost`；正式上线换到正式域名后，passkey 需要在正式域名下重新注册一次（Pocket ID 原生按域名隔离 passkey，这是浏览器 WebAuthn 规范决定的）。

## 6. 正式上线（Linux 机器上用独立 `.caddy` 文件 + 一行 `import`）

原则：**Taskmaster 的 Caddy 配置只放独立文件 `taskmaster.caddy`，主 `Caddyfile` 原有内容（Memos、`/auth/admin`）一字不动，只在末尾加一行 `import`。** nftables **不改**（公网只走 Caddy 已开放的 80/443，Pocket ID 和网关只监听 `127.0.0.1`）。**证书用 Caddy 在 cuteboi 上自动签发的真实 Let's Encrypt 公网证书**，不在任何客户端安装证书。

### 现状（已经放在 Linux 机器上的东西）

- 独立配置文件：`~/data/taskmaster/caddy/taskmaster.caddy`（仓库规范源 `caddy/taskmaster.caddy`）。
- Linux 版 Caddy 校验工具（仅用户目录、纯普通用户运行）：`~/data/taskmaster/bin/caddy`（官方 v2.11.9），用来 `caddy validate` 检查配置，不属于系统安装。
- 已在 Linux 上实测：该文件 `caddy validate` 通过；与当前系统 `Caddyfile` 合并内容经运行中容器 `/adapt` 解析通过；用户空间回环实测 Memos 和 `/auth/admin` 不受影响、Taskmaster 走网关鉴权、Pocket ID 内网可注册/公网注册 404。
- **尚未生效到系统 Caddy**：因为主 `Caddyfile` 和容器挂载目录都是 `root:root`，`sudo` 需要密码，`fatty` 不能直接往里面建文件。

> 以下两步已于 2027-01-02 13:34–13:40 由 agent 通过 sudo / dynv6 API 实际执行完成（解析已生效、证书已签发、回调已切换）。保留命令作为全新机器复现参考。

### 一次性接线两步（已完成；供复现参考）

**1. 在 dynv6 面板加 2 条 CNAME 记录**（`https://dynv6.com` → zone `eating-shits.dynv6.net` → **Records** → **Add Record**）：
   - Name 填 `taskmaster`，类型 `CNAME`，Target 填 `eating-shits.dynv6.net`
   - Name 填 `pocketid`，类型 `CNAME`，Target 填 `eating-shits.dynv6.net`
   （CNAME 跟随根域名 AAAA 由 ddns-go 自动同步。先建好解析再写入 Caddy，避免 Caddy 在域名解析还不存在时去跑 Let's Encrypt 验证。）

**2. 在 cuteboi 上跑这一条 sudo 命令**（只做一次性的 root 接线：建目录、chown 给 `fatty`、放文件、备份原 Caddyfile、追加一行 `import` 并 reload；**原 Caddyfile 内容一行不改**，可重复运行不会重复加行）：

```bash
sudo bash -c 'set -e; D=/home/fatty/data/caddy/data/taskmaster-caddy; mkdir -p "$D"; cp /home/fatty/data/taskmaster/caddy/taskmaster.caddy "$D/taskmaster.caddy"; chown -R fatty:fatty "$D"; cp -a /home/fatty/data/caddy/Caddyfile /home/fatty/data/caddy/Caddyfile.bak.before-taskmaster-import; grep -qF "import /data/taskmaster-caddy/*.caddy" /home/fatty/data/caddy/Caddyfile || printf "\nimport /data/taskmaster-caddy/*.caddy\n" >> /home/fatty/data/caddy/Caddyfile; docker exec caddy caddy validate --config /etc/caddy/Caddyfile && docker exec caddy caddy reload --config /etc/caddy/Caddyfile'
```

**这两步做完后告诉我一声**，剩下的我全部自己以 `fatty` 完成（不需要 sudo）：
- 验证两个子域名 HTTPS 和真实 Let's Encrypt 证书、确认公网 Memos 正常；
- 把 Pocket ID 的 `APP_URL` 切到 `https://pocketid.eating-shits.dynv6.net`，运行 `setup-pocket-id.mjs` 写入 `TASKMASTER_CALLBACK_URL=https://taskmaster.eating-shits.dynv6.net/`（并保留 `http://localhost:18081/` 备用回调）并重启用户态网关；
- 给你生成一次性的内网 passkey 注册链接（或你内网打开 `https://pocketid.eating-shits.dynv6.net/settings/account` 点 Add passkey）。

### 以后日常修改 / 重载 / 回滚（全部普通用户 `fatty` 即可，不用 root）

- 生效目录是宿主 `/home/fatty/data/caddy/data/taskmaster-caddy/`（上面已经 `chown` 给 `fatty`）。改其中的 `taskmaster.caddy`（或同步 `bash ~/data/taskmaster/scripts/deploy-cuteboi.sh`，它会自动把仓库/主副本的 `taskmaster.caddy` 复制进该目录），然后运行：
  ```bash
  bash ~/data/taskmaster/scripts/reload-caddy-import.sh
  ```
  它通过 Caddy admin API `127.0.0.1:2019` 先在容器内 `/adapt` 解析完整 Caddyfile（含 `import` 展开，验证失败直接退出、不影响现网），再原子 `POST /load` 热加载；每次执行都会先把当前运行中的 JSON 配置备份到 `~/data/taskmaster/backups/<时间戳>-caddy-api-before-load/config.json`。
- **一键回滚 Caddy 路由（不需要 root）**：
  ```bash
  bash ~/data/taskmaster/scripts/rollback-caddy-pocketid.sh
  ```
  它把生效目录里的 `taskmaster.caddy` 改名为 `taskmaster.caddy.disabled.<时间戳>`（移出 `*.caddy` 匹配；Caddy 通配 `import` 匹配 0 个文件已实测合法），再 reload。**主 `Caddyfile` 完全不用动**，Memos 不受影响。
- 如果连主 `Caddyfile` 里那一行 `import` 也想删掉（需要 root 写主 Caddyfile），执行 `sudo bash ~/data/taskmaster/scripts/rollback-caddy-pocketid.sh --remove-import-line --stop-services` 即可连用户态服务一起停掉。

### 上线后在哪注册 passkey、在哪登录

- **在内网注册 passkey**：内网打开 `https://taskmaster.eating-shits.dynv6.net/` 主页直接点「注册 Passkey（仅本地 Local）」（跳到 Pocket ID 给已有账号 `POCKET_ID_REGISTER_USERNAME` 绑定新 passkey，默认用户 `master`）；或使用 `setup-pocket-id.mjs` 输出的 `loginUrl`（形如 `https://pocketid.eating-shits.dynv6.net/lc/<code>`）；或内网打开 `https://pocketid.eating-shits.dynv6.net/settings/account` 点 **Add passkey**。
- **公网使用**：手机在外打开 `https://taskmaster.eating-shits.dynv6.net/` → 只看到全屏登录页 → 用 passkey 登录即可正常使用；公网访问 `/signup*`、`/settings/account`、注册 API 或 Pocket ID 管理后台全部返回 `404`。
- **内网 ACL 的 IPv6 前缀注意点**：`taskmaster.caddy` 中 `@pidLocalAllowed` 已包含 `/auth/admin` 的全部网段并补上当前家庭 IPv6 前缀 `2408:8248:607:9760::/64`。如果将来运营商换了 IPv6 前缀导致内网打开注册页拿到 `404`，直接把 `caddy/taskmaster.caddy`（或生效目录里的 `taskmaster.caddy`）里那行的 IPv6 前缀改成新前缀，再跑 `bash ~/data/taskmaster/scripts/reload-caddy-import.sh` 即可（普通用户权限足够，无需 sudo）。

## 7. 今晚改了什么 & 如何做到「相当于今晚什么事都没发生」

### 今晚实际改动的清单（完整透明）

**cuteboi（Linux 机器）**：
- **系统配置：0 改动**。`/home/fatty/data/caddy/Caddyfile`（SHA256 `8d8a6eb4...`）和 `/etc/nftables.conf`（SHA256 `18cdad7e...`）与备份 SHA256 完全一致；Caddy 运行配置无 taskmaster 条目；systemd、Docker compose、防火墙、sshd、sysctl、计划任务均未触碰。
- 所有新增文件都在 `~/data/taskmaster/` 内：`pocket-id/`（二进制、env、SQLite 数据）、`server/`、`web/`（更新）、`scripts/`（更新/新增 3 个脚本）、`logs/`、`run/`、`backups/2027-01-02-pocket-id-prep/`，以及 `.env`（在原有 `LMSTUDIO_API_KEY` 后追加了 `POCKET_ID_*` 和 `LMSTUDIO_BASE_URL`，原文件已备份在 `backups/2027-01-02-pocket-id-prep/taskmaster-.env`）。
- 运行中的进程：用户态 `pocket-id`（监听 `127.0.0.1:14111`）和 `node server/index.js`（监听 `127.0.0.1:18081`），均由 `fatty` 运行。

**Windows（本机）**：
- **系统设置 / 防火墙 / 计划任务 / 环境变量：0 改动**（`TaskmasterReverseTunnel` 计划任务在你今晚之前就已经不存在了；LM Studio 的 `0.0.0.0:1234` 绑定、API Key 也是你睡前自己开好的）。
- 唯一对运行态的影响：用 `lms load huihui-granite-4.0-h-tiny-abliterated-i1 --identifier granite-tiny` 把模型加载进了内存（约 3.7 GB 显存/内存）。卸载即可释放：
  ```powershell
  lms unload granite-tiny
  ```
- 本地代码仓库 `D:\8G_Project\Taskmaster`：新建了 `server/`、`web/auth.js` 等文件并在新分支 `feat/pocket-id-auth` 上提交，**没有删任何已有 commit，没有改动 `main` 分支，没有 force push**。

### 一键完整还原命令

1. 停掉 cuteboi 上运行的两个服务进程（若已切到 Docker Compose 用 `docker compose down` 或 `sudo docker compose -f ~/data/taskmaster/docker-compose.yml down`；若仍是用户态进程用下面命令）：
   ```bash
   ssh -p 222 fatty@eating-shits.dynv6.net 'bash ~/data/taskmaster/scripts/pocketid-user-service.sh stop all'
   ```
   执行后 14111 和 18081 不再监听，cuteboi 上没有任何今晚新增的运行进程。系统 Caddy 本来就一行没改，Memos 照常运行。
2. 如果你担心以后想清理文件（**可选，不影响系统**）：这些文件只在 `~/data/taskmaster/` 下，删掉今晚新增的目录即可（注意删 `pocket-id/db` 会连同今晚注册的 passkey 一起删掉）：
   ```bash
   # 可选清理，确认上面服务已停止后再执行
   rm -rf ~/data/taskmaster/pocket-id ~/data/taskmaster/server ~/data/taskmaster/logs ~/data/taskmaster/run
   cp -a ~/data/taskmaster/backups/2027-01-02-pocket-id-prep/taskmaster-.env ~/data/taskmaster/.env
   ```
3. 本地 Git 要回到你睡前的 commit：你的睡前 commit 是 `3d9db3a`（`Add project MCP config for Firefox at .mcp.json`）。在 `main` 分支上它没有被改动；新代码全在 `feat/pocket-id-auth` 分支，切换回 `git checkout main` 就回到睡前状态。

## 8. 测试验证记录（今晚全部实际运行通过）

| 测试 | 命令 | 结果 |
|------|------|------|
| JWT 验签单测（RS256 / PS256 / ES256、错误 issuer/aud/client_id、过期、client_credentials sub 拒绝、篡改签名、`alg:none` 攻击、JWKS 缓存与密钥轮换） | `node scripts/test_jwt_verifier.mjs` | PASS |
| 前端 PKCE / S256 单测（RFC 7636 Appendix B 标准向量、授权 URL、code 换票无 secret、refresh 轮换、UTF-8 claim 解码、.env upsert 保留原密钥） | `node scripts/test_web_auth.mjs` | PASS |
| 网关集成测试（无 token 401 且不打到上游、错 token 401、正确 token 注入 `LMSTUDIO_API_KEY` 且绝不透传 Pocket ID token、非白名单路径拒绝、`.env` 不泄露、basePath 支持） | `node scripts/test_gateway.mjs` | PASS |
| 原 `llm.js` + `tools.js` 集成回归（对真实 LM Studio `127.0.0.1:1234`，模型 `granite-tiny` 3 个提示词骰子工具调用） | `LMSTUDIO_API_KEY=... node scripts/test_web_tools.mjs http://127.0.0.1:1234/v1` | PASS |
| 真实 passkey 端到端（Chrome CDP 虚拟验证器 + WebAuthn 真 passkey）：建测试用户 → 注册 passkey（`/webauthn/register/finish` 200）→ 清 cookie → 未登录时 0 次 `/v1` 请求 → 点击登录 → passkey 登录 → 回到应用换 code 拿 token → 网关 JWKS 验证 → 状态 `在线 · granite-tiny` → 点 10 骰子按钮 → 模型工具调用 → JS 算 sum/avg → 最终回答 | `node scripts/e2e_pocketid_chrome.mjs <config.json>` | PASS（在 Windows 本地与 **cuteboi 部署上各跑通多次**，骰子平均数与模型汇报完全一致） |
| 用户真实 Firefox（通过 Firefox MCP）：打开 `http://localhost:18081/` → 未登录显示登录横幅、状态 `未登录` → 点击「使用 Pocket ID 登录」→ 正确跳到 Pocket ID 的「Sign in to Taskmaster Web / Sign in with passkey」页面 | Firefox MCP `new_page` / `evaluate_script` | PASS（已在 Firefox 标签页停留登录页，明早可直接点 passkey 按钮体验） |
| `deploy-cuteboi.sh --user` 用户模式幂等部署与进程重启 | cuteboi 上 `bash ~/data/taskmaster/scripts/deploy-cuteboi.sh --user` | PASS（脚本位于 `~/data/taskmaster/scripts` 原地运行也能正确处理，重启后 Pocket ID 数据与客户端 ID 保留） |
| Caddy 脚本语法检查 | `bash -n` | PASS |
| 全屏登录门 + 退出回登录页 E2E（在 cuteboi 部署上真实 passkey） | `node scripts/e2e_pocketid_chrome.mjs .local/e2e-cuteboi.json`（增强断言后） | PASS：未登录仅 `#login-screen` 可见、输入框/设置 `getClientRects().length===0`、`#chat` 为空、0 次 `/v1` 请求 → passkey 登录后 `#app-shell` 显示且 `在线 · granite-tiny` → 10 骰子工具调用正确 → 退出后立即回到纯登录页且 token 清除；另存登录页截图 `-login.png` |
| 独立 `caddy/taskmaster.caddy` 离线测试（含真实 `caddy adapt`） | `CADDY_BIN=... python scripts/test_caddy_acl.py` | PASS：两个独立站点主机名不与主 `eating-shits.dynv6.net` 冲突（避免 `ambiguous site definition`）；所有注册/邀请/账户添加 passkey/管理路径均匹配 `@pidLocalOnly`；所有登录/OIDC/JWKS 路径均不匹配；`remote_ip` 与 `/auth/admin` 逐字一致；`import` 该文件与空目录通配 `import` 均适配通过 |
| **cuteboi Linux 机器用户空间独立文件实测**（Linux Caddy v2.11.9 二进制放在 `~/data/taskmaster/bin/caddy`） | 在 cuteboi 用户空间运行回环 HTTP 实例（无证书、不碰系统 Caddy；同时用容器 `/adapt` 验证合并） | PASS：① `taskmaster.caddy` 在 Linux 上 `caddy validate` 通过；② 主 Caddyfile + `taskmaster.caddy` 内容经系统 Caddy 容器 `/adapt` 解析通过（只读）；③ 内网来源真实 Memos 与 `/auth/admin` 返回码和直连完全一致，`taskmaster.` 主机返回含 `login-screen` 页面且 `/v1/models` 无 token 返回网关 401，Pocket ID `/login`、`/api/webauthn/login/start` 与 `/api/webauthn/register/start` 全部到达后端；④ 模拟公网来源（仅改 `@pidLocalAllowed` 的 remote_ip 为 `203.0.113.7/32`）所有注册/管理路径（GET/POST，含伪造 `X-Forwarded-For: 127.0.0.1`）全部返回空 body `404`，而 passkey 登录接口返回 200 challenge。测试后临时进程与临时目录已全部清理，系统 `Caddyfile` 与 `nftables.conf` SHA256 与备份一致 |
| **真实 Caddy 二进制运行时测试**（Caddy v2.11.9 官方 Windows 二进制反代到 cuteboi Pocket ID） | 本地临时启动两组 Caddy（内网白名单含 `127.0.0.1` vs 仅 `203.0.113.7/32` 模拟公网来源） | PASS：① 精确生产块合并后的 Caddyfile 通过 `caddy validate`；② 内网来源 `/login`、`/api/webauthn/login/start`、`/signup/add-passkey`、`/st/*`、`/api/webauthn/register/start` 全部到达 Pocket ID（非 404）；③ 模拟公网来源所有注册/账户/管理路径（GET/POST）均返回 Caddy 空 body `404`，伪造 `X-Forwarded-For: 127.0.0.1` 仍为 `404`，而 `/login`（200）、`/api/webauthn/login/start`（200 challenge）、`/api/webauthn/login/finish`（400 到达后端）、`/.well-known/openid-configuration`（200）全部正常 |
| `setup-pocket-id.mjs` 强制 `allowUserSignups=disabled` | 对运行中的 Pocket ID `GET` + `PUT /api/admin/application-configuration` | PASS（返回 200，值保持 `disabled`） |
| **正式上线生产 HTTPS E2E**（真实域名 `https://taskmaster.eating-shits.dynv6.net/` + `https://pocketid.eating-shits.dynv6.net`，真实 Let's Encrypt 证书，Chrome 真实 HTTPS 加载验证证书链） | `node scripts/e2e_pocketid_chrome.mjs`（config 指向正式域名，`--no-proxy-server` 直连） | PASS：注册 passkey → 未登录纯登录页（0 次 `/v1`）→ passkey 登录 → `在线 · granite-tiny` → 10 骰子 [2,2,5,5,1,1,6,2,6,3] 总和 33 均值 3.3 正确 → 退出回纯登录页，临时用户已清理 |
| 真实证书严格校验（Windows 系统信任库，无 `-k`、绕过本地代理 `--noproxy '*'`） | `curl.exe --noproxy '*'` 检查各域名 | PASS：Memos `/` 200、Taskmaster `/` 200 与 `/api/auth-config` issuer 正确、Pocket ID `/healthz` 204 与 `/login` 200（`curl` 若不加 `--noproxy '*'` 会走本地代理 `127.0.0.1:2080` 导致 SSL 报错，测试时注意绕过代理） |
| 生产 Caddy ACL 真实 A/B 验证（同一客户端公网 IPv6 在加/不加当前前缀下） | Windows `curl https://pocketid.eating-shits.dynv6.net/api/webauthn/register/start` | PASS：未加 `2408:8248:607:9760::/64` 时返回空 body `404`（被 Caddy 拦截）；补入后返回 `401` JSON `not_signed_in`（通过 ACL 到达 Pocket ID） |
| **生产非 root 热重载与回滚/恢复演练**（在 cuteboi 以 `fatty` 普通用户执行） | `reload-caddy-import.sh` 与 `rollback-caddy-pocketid.sh` | PASS：`reload-caddy-import.sh`（修复 `.result` 解包后）经 admin API 热重载成功且自动备份旧 JSON 配置；`rollback-caddy-pocketid.sh` 将 `taskmaster.caddy` 移出 `*.caddy` 匹配后 Taskmaster 立即下线而 **Memos 全程 200**；重新复制文件 reload 后全部恢复 200/204 |

## 9. 已知限制与安全提醒

1. **passkey 绑定域名**：测试环境 `APP_URL=http://localhost:14111` 注册的 passkey 只在 `localhost` 有效；正式域名一旦换到 `https://pocketid.eating-shits.dynv6.net`，需在该域名下重新注册 passkey（Pocket ID 提供 `PREVIOUS_APP_URL` 迁移机制，但简单重新注册一个 passkey 最省事）。
2. **令牌存储位置**：前端会话（access/refresh token）保存在浏览器 `localStorage`（`taskmaster.oidc.v1`）以便刷新页面/手机重开免登录；如果担心 XSS 偷 token，可改成 `sessionStorage`（`app.js` 顶部常量统一改一处即可）。`web/` 没有任何第三方 CDN 脚本。
3. **CrowdSec 401 封禁**：cuteboi 的 CrowdSec 会解析 Caddy 访问日志，短时间内大量 401 会封来源 IP 4 小时。前端已经保证**未登录不发任何 API 请求**（E2E 专门断言了这一点），登录后 token 过期会先走 refresh_token 刷新再重试一次。不要把 `/v1` 当公开接口去扫 401。
4. **LM Studio 监听在 `0.0.0.0:1234`**：你昨晚自己开了局域网访问和 API Key（已验证 cuteboi 直连 `http://8G.local:1234/v1` 带 key 返回 200）。Windows 防火墙的 `LM Studio` 入站规则当前 Profile 是 `Private, Public`、未限来源网段，虽然路由器没做公网端口转发、外网进不来，仍建议以后把该规则收紧到 `Private` + 来源网段 `192.168.1.0/24`（需要管理员权限，今晚按你的要求没动防火墙）。Taskmaster 本身仍然**不使用 Tailscale**，Windows 也不装 DDNS-Go。
5. **动态 IPv6 与公网可达**：`eating-shits.dynv6.net` 只有 AAAA 记录，手机流量访问没问题（你手机本来就有 IPv6）；纯 IPv4 网络直连不了（可加双栈中转或以后加 A 记录）。给 `pocketid` 子域名建 CNAME 到根域名最省事，前缀变化跟 ddns-go 同步。
6. **`pair.mjs` / `qr.mjs` / `taskmaster-tunnel.ps1`**：属于旧的「静态 Bearer 令牌 + SSH 反向隧道」方案，Pocket ID 模式下不再需要，仓库里暂时保留作历史参考，新部署不会调用它们。
