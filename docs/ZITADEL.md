# ZITADEL 自托管认证（Taskmaster 替代 Pocket ID 方案）

本文档记录 ZITADEL v4.23.2 在 cuteboi 上的**真实部署结果**（非纸面配置）、网关模块 `server/zitadel.js` 的契约与实测验签规则、Caddy 路由与 ACL、首次注册 / Passkey 绑定用户流程，以及与 Pocket ID 的客观对比。

> 所有部署、接口字段与 token 结构均在 cuteboi（Debian 13 trixie、Node v20.19.2、ZITADEL v4.23.2）上实测验证。文档中不含任何真实密码、PAT 或 masterkey。

---

## 1. ZITADEL 是什么 & 许可证

ZITADEL 是一个企业级自托管 IAM（身份与访问管理）系统，支持 OIDC / OAuth2、SAML、WebAuthn / Passkey（无密码登录）、多租户组织（Organization）、细粒度 IAM 角色和 API 权限体系。v4 版本把前端拆成了两个组件：

- **Go API 核心服务**（含内嵌管理控制台 `/ui/console`）：`zitadel` 二进制，负责 OIDC 签发、JWT/JWKS、WebAuthn 校验、Session 与策略存储（PostgreSQL）。
- **Login V2 UI**（Next.js 16 应用，`zitadel-login`）：独立的现代化登录界面，通过 Connect-RPC / REST 调用 API。

**许可证（基于 v4.23.2 仓库 `LICENSING.md` 与各目录 LICENSE 核实，不是旧版 Apache-2.0）：**

| 组件 | 许可证 |
| --- | --- |
| ZITADEL API 核心、`console/` 管理控制台等绝大部分代码 | **AGPL-3.0-only**（修改后对外提供网络服务有开源义务；商业闭源需购买商业授权） |
| `apps/login/`（Login V2 登录前端）、`packages/zitadel-client` | **MIT License** |
| `proto/`、`apps/docs/` | **Apache-2.0** |
| 对比：Pocket ID | **BSD 2-Clause**（宽松许可，无 copyleft） |

家庭内自用（仅作为认证服务、不修改再分发 ZITADEL 源码）通常不构成障碍，但若二次开发并对外提供商业服务需留意 AGPL-3.0 合规或商业授权。

---

## 2. 架构与两种部署方式

### 2.1 cuteboi 当前运行的用户态 rootless 部署（无 sudo / 无 Docker）

为不影响现有 `pocket-id`、`taskmaster-gateway`、`caddy` 容器（它们都是 `network_mode: host`），全部组件以普通用户 `fatty` 运行，数据库独立部署，端口固定分配：

| 组件 | 监听地址 | 数据 / 包路径 | PID 文件 | 日志 |
| --- | --- | --- | --- | --- |
| PostgreSQL 17.12 | `127.0.0.1:15432`（仅回环，另开 unix socket 于 `run/`） | `~/data/zitadel/pg`、`pgsql-root` | `run/pg.pid` | `logs/pg.log` |
| ZITADEL Go API | 端口 `14121`（注意 ZITADEL 默认绑定 `*:14121`，见 §9 风险说明） | `bin/zitadel` | `run/api.pid` | `logs/api.log` |
| Login V2 UI（Next.js 16.4.6） | `127.0.0.1:14122`（仅回环） | `login/` | `run/login.pid` | `logs/login.log` |

关键目录（均在 `/home/fatty/data/zitadel/` 下）：

- `pg/`：PG 数据目录（0700）。
- `pgsql-root/`：解包 `postgresql-17`、`postgresql-client-17`、`postgresql-common`、`postgresql-client-common`、`libpq5` 五个 `.deb` 得到的用户态 PG 根目录。
- `pkgs/`：原始 `.deb` 与官方 release 的 `zitadel-linux-amd64.tar.gz`、`zitadel-login.tar.gz`、`checksums.txt`（sha256 已核对）。
- `bin/zitadel`：从 `zitadel-linux-amd64.tar.gz` 解出的 `zitadel-linux-amd64/zitadel` 复制到该固定路径，便于 PID 校验与升级。
- `login/`：`zitadel-login.tar.gz` 解包根目录（对应 Docker 镜像中的 `/app`），含 `entrypoint.sh`、`healthcheck.mjs`、`server.mjs`、`apps/login/server.js`（与 `server.mjs` 相同，查找同目录 `next-server.js`）。
- `bootstrap/login-client.pat`：初始化自动生成的 `login-client` 机器账号 PAT（文件 0600）。Login V2 用它调用 ZITADEL API。
- `data/zitadel.env`：**0600**，存数据库 DSN、32 字符 masterkey、初始管理员密码、Cookie 签名密钥及脚本写入的 `ZITADEL_PAT`。
- `data/initial-credentials.txt`：**0600**，初始管理员凭据（供查看密码兜底）。
- `data/master-password`：**0600**，由 `scripts/setup-zitadel.mjs` 验证/写入的 `master` 当前可用密码。
- `run/`、`logs/`、`zitadel-user-service.sh`（仓库 `scripts/zitadel-user-service.sh` 的部署副本）、`setup-zitadel.mjs`（部署副本）、`.env.taskmaster`（setup 测试输出，主 Agent 合并时读取）。
- `~/data/taskmaster/.env` **未被修改**（主 Agent 上线时统一合并）。

#### rootless PostgreSQL 17 安装与初始化步骤（可复现）

```bash
mkdir -p ~/data/zitadel/{pg,pgsql-root,pkgs,data,run,logs}
cd ~/data/zitadel/pkgs
apt-get download postgresql-17 postgresql-client-17 postgresql-common postgresql-client-common libpq5
for f in *.deb; do dpkg-deb -x "$f" ~/data/zitadel/pgsql-root; done
ROOT=~/data/zitadel/pgsql-root
BIN=$ROOT/usr/lib/postgresql/17/bin
export LD_LIBRARY_PATH=$ROOT/usr/lib/x86_64-linux-gnu:$ROOT/lib/x86_64-linux-gnu

# 1) 检查 ldd（缺 libpq.so.5 就是还没解包 libpq5）
ldd $BIN/postgres $BIN/initdb | grep "not found" && echo "缺库"

# 2) initdb 必须显式传 -L 指定 share 目录（Debian 编译时写死 /usr/share/postgresql/17）
openssl rand -hex 24 > ~/data/zitadel/data/pg-password
chmod 600 ~/data/zitadel/data/pg-password
$BIN/initdb -D ~/data/zitadel/pg -L "$ROOT/usr/share/postgresql/17" \
  --no-locale -E UTF8 -U postgres --auth-local=trust --auth-host=scram-sha-256 \
  --pwfile=~/data/zitadel/data/pg-password

# 3) 日常启动/停止交给服务脚本（内部直接 exec postgres 二进制，保证 PID 准确）：
bash ~/data/zitadel/zitadel-user-service.sh start pg
PGPASSWORD=$(cat ~/data/zitadel/data/pg-password) \
  LD_LIBRARY_PATH=$ROOT/usr/lib/x86_64-linux-gnu:$ROOT/lib/x86_64-linux-gnu \
  $BIN/psql -h 127.0.0.1 -p 15432 -U postgres -c "CREATE DATABASE zitadel;"  # 首次已建好则跳过
```

> 若手动用 `pg_ctl` 启动过，需先停掉再交给 `zitadel-user-service.sh start pg`，否则脚本 `run/pg.pid` 不掌握该进程 PID。

#### 服务管理脚本用法

```bash
bash ~/data/zitadel/zitadel-user-service.sh status
bash ~/data/zitadel/zitadel-user-service.sh start   [all|pg|api|login]
bash ~/data/zitadel/zitadel-user-service.sh stop    [all|pg|api|login]
bash ~/data/zitadel/zitadel-user-service.sh restart [all|pg|api|login]
bash ~/data/zitadel/zitadel-user-service.sh init    # 首次生成 data/zitadel.env（0600）
```

安全设计：

- 杀进程前校验 `/proc/<pid>/cmdline` 包含本目录固定 marker（绝不含 masterkey 等参数），且 `/proc/<pid>/cwd` 在 `$BASE_DIR` 内；PID 文件非纯数字、PID 为脚本自身或不匹配时不杀并清理过期 PID 文件。
- **Next.js 16 特殊坑**：启动后会把 `process.title` 设为 `next-server (v16.4.6)`，**覆盖 `/proc/<pid>/cmdline` 里的脚本路径**！因此 `login` 的校验改为：`cmdline` 含 `server.js` 路径或 `next-server`，且 `cwd` 在 `login/` 目录下，且 `/proc/<pid>/environ` 含本实例的 `ZITADEL_SERVICE_USER_TOKEN_FILE=$BASE_DIR/bootstrap/login-client.pat`。
- 停止顺序：`login -> api -> pg`（pg 用 `SIGINT` fast shutdown），启动顺序：`pg -> api -> login`，启动 `pg` 后轮询 `pg_isready` 最多 20 秒。

### 2.2 Docker Compose 参考部署（仅作文档说明，不建额外 compose 文件）

若在有 root/Docker 的服务器部署，直接参考官方 `deploy/compose/docker-compose.yml`（v4.23.2）。精简等效示例：

```yaml
services:
  postgres:
    image: postgres:17-alpine
    environment:
      POSTGRES_USER: postgres
      POSTGRES_PASSWORD: ${POSTGRES_ADMIN_PASSWORD}
      POSTGRES_DB: zitadel
    volumes:
      - pgdata:/var/lib/postgresql/data

  zitadel-api:
    image: ghcr.io/zitadel/zitadel:v4.23.2
    command: start-from-init --masterkey "${ZITADEL_MASTERKEY}"
    environment:
      ZITADEL_PORT: 8080
      ZITADEL_EXTERNALDOMAIN: zitadel.example.com
      ZITADEL_EXTERNALPORT: 443
      ZITADEL_EXTERNALSECURE: "true"
      ZITADEL_TLS_ENABLED: "false"
      ZITADEL_DATABASE_POSTGRES_DSN: postgresql://postgres:${POSTGRES_ADMIN_PASSWORD}@postgres:5432/zitadel?sslmode=disable
      ZITADEL_FIRSTINSTANCE_ORG_HUMAN_USERNAME: master
      ZITADEL_FIRSTINSTANCE_ORG_HUMAN_PASSWORD: ${ZITADEL_MASTER_PASSWORD}
      ZITADEL_FIRSTINSTANCE_ORG_HUMAN_PASSWORDCHANGEREQUIRED: "false"
      ZITADEL_FIRSTINSTANCE_LOGINCLIENTPATPATH: /zitadel/bootstrap/login-client.pat
      ZITADEL_FIRSTINSTANCE_ORG_LOGINCLIENT_MACHINE_USERNAME: login-client
      ZITADEL_FIRSTINSTANCE_ORG_LOGINCLIENT_MACHINE_NAME: Automatically Initialized IAM_LOGIN_CLIENT
      ZITADEL_FIRSTINSTANCE_ORG_LOGINCLIENT_PAT_EXPIRATIONDATE: "2099-01-01T00:00:00Z"
      ZITADEL_DEFAULTINSTANCE_FEATURES_LOGINV2_REQUIRED: "true"
      ZITADEL_DEFAULTINSTANCE_FEATURES_LOGINV2_BASEURI: https://zitadel.example.com/ui/v2/login/
      ZITADEL_OIDC_DEFAULTLOGINURLV2: https://zitadel.example.com/ui/v2/login/login?authRequest=
      ZITADEL_OIDC_DEFAULTLOGOUTURLV2: https://zitadel.example.com/ui/v2/login/logout?post_logout_redirect=
      ZITADEL_SAML_DEFAULTLOGINURLV2: https://zitadel.example.com/ui/v2/login/login?samlRequest=
      ZITADEL_INSTRUMENTATION_TRACE_EXPORTER_TYPE: none
    volumes:
      - bootstrap:/zitadel/bootstrap:rw

  zitadel-login:
    image: ghcr.io/zitadel/zitadel-login:v4.23.2
    environment:
      ZITADEL_API_URL: http://zitadel-api:8080
      NEXT_PUBLIC_BASE_PATH: /ui/v2/login
      ZITADEL_SERVICE_USER_TOKEN_FILE: /zitadel/bootstrap/login-client.pat
      ZITADEL_SESSION_COOKIE_SECRET: ${LOGIN_SESSION_COOKIE_SECRET} # 至少 32 字符
      CUSTOM_REQUEST_HEADERS: Host:zitadel.example.com,X-Forwarded-Proto:https
    volumes:
      - bootstrap:/zitadel/bootstrap:ro
    # 公网前置反代分流（对应官方 Traefik 标签）：
    #   /                        -> rewrite 到 /ui/v2/login/ -> login:3000
    #   /ui/v2/login*            -> login:3000（HTTP/1.1）
    #   /api*                    -> strip 掉 /api 前缀后 -> api:8080（h2c）
    #   其余所有路径             -> api:8080（h2c，控制台 /ui/console 需端到端 HTTP/2）

volumes:
  pgdata:
  bootstrap:
```

---

## 3. 自动配置脚本 `scripts/setup-zitadel.mjs`

零 npm 依赖（Node 20+，只用 `node:` 内置模块），单文件可 `scp` 到服务器独立运行。参数：

```bash
node scripts/setup-zitadel.mjs \
  --env-file ~/data/zitadel/.env.taskmaster \
  --base-dir ~/data/zitadel
# 可选：--issuer、--internal-url、--username（默认 master）、--password-file
```

流程与幂等行为（已在 cuteboi 连续运行 3 次验证通过，结果一致）：

1. **Passkey / 登录策略**：读取 `/management/v1/policies/login`，确认 `passwordlessType = PASSWORDLESS_TYPE_ALLOWED` 且 `allowUsernamePassword != false`（默认策略已满足，幂等跳过写请求；不一致时才调 `PUT /admin/v1/policies/login` 补齐 Passkey 并保留密码兜底）。
2. **专用用户（默认 `master`）**：查找已有用户（支持精确 `username`/`loginNames` 或 `username@...` 前缀匹配；不存在则用管理员 token 经 `POST /v2/users/human` 创建，邮箱默认 `master@zitadel.local`）。密码来源依次为候选密码文件、`master-password`、初始环境文件；若已有密码可通过 Session 验证则沿用并写入 `data/master-password`（0600），若密码已变更无法验证则用管理员权限重置为新的随机强密码并写回 0600 文件（`noChangeRequired: true`，不强制下次修改）。
3. **OIDC Public 客户端**：在默认项目（`ZITADEL`）中确保名为 `Taskmaster` 的应用存在：
   - `authMethodType: OIDC_AUTH_METHOD_TYPE_NONE`（Public client，PKCE S256）
   - `appType: OIDC_APP_TYPE_USER_AGENT`
   - `accessTokenType: OIDC_TOKEN_TYPE_JWT`（**关键**：ZITADEL 默认可能签 opaque token 或 JWE，必须显式设为 JWT）
   - `devMode: false`（严格校验重定向与 PKCE）
   - `grantTypes`: `authorization_code` + `refresh_token`（实测 `offline_access` 可正常换到 refresh_token）
   - `redirectUris` 精确包含 `https://taskmaster.eating-shits.dynv6.net/` 与 `http://localhost:8080/`（更新时与已有 URI 取并集，不清空其它合法配置），`postLogoutRedirectUris` 包含 `https://taskmaster.eating-shits.dynv6.net/`。
   - 已存在时仅在配置有差异时调 `PUT .../oidc_config`，不重复建应用（三次运行 `clientId` 始终不变）。
4. **真实 token 结构核验**：通过 ZITADEL v2 Session API（密码 check）+ `/oauth/v2/authorize`（带 PKCE S256）+ `POST /v2/oidc/auth_requests/{id}`（`sessionId` + `sessionToken` 回调换授权码）+ `/oauth/v2/token` 完整走通 Authorization Code + PKCE，解码真实 `access_token` 校验它是未加密 RS256 JWT 且 `iss`/`aud`/`client_id` 正确。
5. **写入配置**：
   - `--env-file`（保留原有 `LMSTUDIO_API_KEY`、`POCKET_ID_*` 等键不动，文件 0600）写入：
     - `ZITADEL_ISSUER=https://zitadel.eating-shits.dynv6.net`
     - `ZITADEL_CLIENT_ID=<实测 clientId，如 406656885320581381>`
     - `ZITADEL_INTERNAL_URL=http://127.0.0.1:14121`
     - `ZITADEL_SCOPES=openid profile email offline_access`
     - `ZITADEL_ENV_FILE=/home/fatty/data/zitadel/data/zitadel.env`
     - `ZITADEL_REGISTER_USERNAME=master`
   - PAT（`login-client.pat`）追加/更新到 `data/zitadel.env` 的 `ZITADEL_PAT`（文件保持 0600）。

---

## 4. 网关 `server/zitadel.js` 接口契约与验签规则

导出：

- `readZitadelConfig(env = process.env)`：`ZITADEL_ISSUER` 或 `ZITADEL_CLIENT_ID` 任一缺失/空白返回 `null`。支持 `ZITADEL_PAT`、`ZITADEL_PAT_FILE`、`ZITADEL_ENV_FILE`（读取其中 `ZITADEL_PAT`）。默认回环 PAT 路径 `~/data/zitadel/bootstrap/login-client.pat`（存在才读取）。默认 scope 为 `openid profile email offline_access`（实测 ZITADEL v4.23.2 支持 `offline_access` 并正常签发 refresh token）。可选 `ZITADEL_AUDIENCE`（进 `extraParams.audience`）、`ZITADEL_LOGIN_HINT`（进 `extraParams.login_hint`，Login V2 支持用它跳过输入用户名页）。
- `createZitadelProvider(cfg, { fetchImpl = fetch } = {})`：**同步**返回 provider。固定端点来自实测 discovery：
  - `authorizationEndpoint`: `<issuer>/oauth/v2/authorize`
  - `tokenEndpoint`: `<issuer>/oauth/v2/token`
  - `endSessionEndpoint`: `<issuer>/oidc/v1/end_session`
  - `revocationEndpoint`: `<issuer>/oauth/v2/revoke`
  - `signupUrl`: `<issuer>/ui/v2/login`
  - `allowRegistration: true`，`registrationLabel: "绑定 ZITADEL Passkey（本机/内网）"`。
  - `mintLocalRegisterUrl({ fetchImpl } = {})`：不传内层 `fetchImpl` 时自动继承外层 `fetchImpl`。

### 4.1 真实 access token 形态（cuteboi 实测）

`GET {internalUrl}/oauth/v2/keys` 返回 2 个 RSA JWK（`alg: RS256`）。用我们创建的 Public JWT 客户端 + `master` 密码完成 PKCE 后，真实 access token 解码为：

```jsonc
// Header
{
  "alg": "RS256",
  "kid": "406655938163048709",       // 密钥 ID，非机密
  "typ": "JWT"                        // 注意：是 "JWT"，不是 RFC 9068 的 "at+jwt"！
}

// Payload（脱敏示例值，结构为真实结构）
{
  "iss": "https://zitadel.eating-shits.dynv6.net",
  "sub": "406655934355013893",        // 用户 ID（数字字符串）
  "aud": [
    "406655938146074885",
    "406655938162852101",
    "406655938162917637",
    "406655938162983173",
    "406656885320581381",              // 我们的 clientId 确实在 aud 中
    "406655934354555141"               // 项目 ID 也在 aud 中
  ],
  "exp": 1798925594,
  "iat": 1798882394,
  "nbf": 1798882394,
  "client_id": "406656885320581381",  // 客户端 ID 在 client_id claim 中
  "jti": "V2_...-at_..."
}
```

**关键实测结论：**

1. **`typ` 是 `JWT`**：仓库原有 `jwt-verifier.js` 的 `validateAccessTokenClaims` 强制要求 `typ=at+jwt` 会直接拒绝 ZITADEL token，因此 `server/zitadel.js` 自己实现了 `validateZitadelClaims`（复用 `splitJwt` 与 `verifyJwtSignature`）。
2. **默认 access token 不含 `scope` / `scp` claim**（已用真实 token 和 refresh_token 刷新结果验证）。因此 `scope` 校验规则为：若 token 中存在非空 `scope`/`scp` claim，则要求包含 `openid`；若不存在（默认形态）则通过 audience + `client_id` + 签名保证绑定。所有校验逻辑与文档一致，不做未经验证的 scope 假设。
3. **`aud` 是数组**且包含多个内部 API `client_id` 和项目 ID，其中包含本客户端 `clientId`；同时 `client_id` claim 精确等于本客户端 ID。
4. **回环拉 JWKS 与调管理 API 的 Host 头**：ZITADEL 按请求域名解析实例。Node 20 原生 `fetch`（undici）会**忽略自定义 `Host` 头**，只发 `127.0.0.1:14121` 会导致 404 `unable to set instance using origin`。解决：请求内部地址时同时带 `Host`、`X-Forwarded-Host: <issuer host>`、`X-Forwarded-Proto: https`（实测 undici 带 `X-Forwarded-Host` 可正确解析实例）。

### 4.2 `verifyAccessToken` 校验顺序（绝不跳过签名）

1. `splitJwt` 解析三段，解码 JSON。
2. `alg` 必须在 `RS256 / PS256 / ES256 / EdDSA` 白名单（`none`、`HS256` 等直接抛 `unsupported_alg`）。
3. 从 `cfg.internalUrl/oauth/v2/keys` 拉 JWKS（缓存 10 分钟、并发请求合并、遇到未知 `kid` 在 15s 冷却期外强制刷新以支持密钥轮换）。
4. `verifyJwtSignature` 验签，失败抛 `invalid_signature`。
5. Claims 校验（均抛带 `.code` 的 `TokenVerifyError`）：
   - `typ` 若存在须在 `JWT` / `at+jwt` / `application/at+jwt` 内（拒绝 `dpop+jwt` 等）；
   - `iss` 去末尾斜杠后等于 `issuer`（`invalid_issuer`）；
   - `exp` 为数字且 `now - 60 < exp`（60 秒容忍，`token_expired`）；
   - `nbf` 若存在须 `now + 60 >= nbf`（`token_not_yet_valid`）；
   - `aud`（数组或单字符串）必须包含 `clientId`（`invalid_audience`）；
   - `client_id` 若存在必须等于 `clientId`（`invalid_client`）；
   - `sub` 非空字符串且不以 `client-` 开头（`invalid_subject`）；
   - `scope`/`scp` 若存在则须含 `openid`（`insufficient_scope`）。
6. 返回原始 `claims` 对象。

---

## 5. 本地注册 / Passkey 绑定链接（`mintLocalRegisterUrl`）

采用 ZITADEL **官方 User v2 `CreatePasskeyRegistrationLink` 接口**（已实测 PAT 权限与页面加载全部走通）：

1. 服务端用 `cfg.pat` 调 `POST {internalUrl}/v2/users` 分页查找目标用户（`ZITADEL_REGISTER_USERNAME`，默认 `master`）。
2. 调 `POST {internalUrl}/v2/users/{userId}/passkeys/registration_link`，body 为 `{"returnCode": {}}`。
   - **必须传 `returnCode`**：传 `{}` 会走邮件通知分支（未配 SMTP 时发不出邮件）。`returnCode` 直接返回 `{ code: { id, code } }` 一次性验证码，不依赖邮件服务。
3. 返回公网链接（origin 与 `issuer` 完全一致，**不含 PAT**）：

```text
https://zitadel.eating-shits.dynv6.net/ui/v2/login/passkey/set?userId=<userId>&codeId=<code.id>&code=<code.code>
```

已实测该 URL 通过 `14122` 回环访问返回 **HTTP 200**，`<title>Setup a passkey</title>`，无 session cookie 时直接进入 code flow（页面 `passkey/set/page.tsx` 明确支持 `userId + code + codeId` 免会话绑定）。链接含一次性 code，泄露窗口短且用后即失效；PAT 只走回环请求头，绝不出现在 URL 中。无 PAT 时兜底返回同 origin 的标准 OIDC authorize 链接。

---

## 6. Caddy 配置（`caddy/zitadel.caddy`）与公网/内网 ACL

### 6.1 官方 Traefik 标签到 Caddy 的等价映射

严格对照官方 v4.23.2 `deploy/compose/docker-compose.yml` 标签：

| 优先级 / 顺序 | 条件 | 动作 | 上游 |
| --- | --- | --- | --- |
| ACL（最前） | `@zitadelAdminOnly path ...` | 内网 `remote_ip` 放行，其余 `respond 404` | `127.0.0.1:14121`（h2c） |
| 1 | `path /` | `rewrite * /ui/v2/login/` | `127.0.0.1:14122`（HTTP/1.1） |
| 2 | `path /ui/v2/login*` | 直接代理 | `127.0.0.1:14122`（HTTP/1.1） |
| 3 | `path /api /api/*` | `uri strip_prefix /api`（对应 `stripprefix.prefixes=/api, forceSlash=false`） | `127.0.0.1:14121`（`transport http { versions h2c 1.1 }`） |
| 4 | 兜底 `handle` | 直接代理 | `127.0.0.1:14121`（`versions h2c 1.1`） |

- API 的 `reverse_proxy` 均设 `transport http { versions h2c 1.1 }`，满足管理控制台 `/ui/console` 端到端 HTTP/2（gRPC/h2c）要求。
- 所有 `reverse_proxy` 设 `header_up X-Forwarded-Proto https` 和 `header_up X-Forwarded-Host {http.request.host}`，Caddy 默认保留原始 `Host`（`zitadel.eating-shits.dynv6.net`），保证 ZITADEL 解析到正确实例且回调地址为公网 HTTPS。
- 关于 `rewrite * /ui/v2/login/`：Next.js 对带尾斜杠的 `/ui/v2/login/` 会回 `308` 到 `/ui/v2/login`（同域 Login V2 路径），再返回 200，与官方 compose 行为一致，非跳转循环。
- cuteboi 的 Caddy 容器是 `network_mode: host`，可直接访问 `127.0.0.1:14121/14122`。**主 Agent 上线步骤**：把 `caddy/zitadel.caddy` 放到宿主 `/home/fatty/data/caddy/data/taskmaster-caddy/zitadel.caddy`（容器内已被 `import /data/taskmaster-caddy/*.caddy` 覆盖），运行仓库的 `scripts/reload-caddy-import.sh`（内部先做 `caddy adapt` 预检再 reload）并确认 `zitadel.eating-shits.dynv6.net` 的 CNAME 已指向正确目标后由 Caddy 自动签 Let's Encrypt 证书。本 Agent 未拷贝该文件、未 reload Caddy。

### 6.2 ACL 保护范围与放行边界

内网白名单与 Pocket ID 完全一致：
`127.0.0.0/8 ::1 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 100.64.0.0/10 fe80::/10 fd7a:115c:a1e0::/48 2408:8248:602:de00::/64 2408:8248:607:9760::/64`。

- **封公网（仅内网/Tailscale 可访问，公网 404）**：
  - `/ui/console`、`/ui/console/*`（管理控制台 SPA）
  - `/admin/v1`、`/admin/v1/*`（Admin API，实测存在且需鉴权）
  - `/management/v1`、`/management/v1/*`（Management API，实测存在且需鉴权）
- **实测不存在故未列入**：`/iam/v2`（回环实测 404）、gRPC Connect 形式的 `...AdminService/*` / `...ManagementService/*`（POST 实测 404，v4.23.2 管理接口走 `/admin/v1`、`/management/v1` REST 网关）。
- **明确保持公网开放（Login V2 passkey 登录与网关验签必需）**：
  - `/.well-known/openid-configuration`、discovery 等
  - `/oauth/v2/authorize`、`/oauth/v2/token`、`/oauth/v2/keys`、`/oauth/v2/revoke`、`/oauth/v2/introspect`
  - `/oidc/v1/userinfo`、`/oidc/v1/end_session`
  - `/ui/v2/login*`（Login V2 页面、静态资源与 Next.js Server Actions——登录页的 WebAuthn challenge/verify 都由服务端在回环直连 `14121` 完成，浏览器不直接调公网 `/v2/sessions`）
- **未封但需说明的路径**：`/v2/*`（如 `/v2/sessions`）。为防误伤开放 API 兼容性或外部设备流程未做一刀切封锁；ZITADEL 对这些接口自身强制鉴权（无 token 回环实测返回 401）。公网登录全流程测试用 `scripts/test_zitadel_caddy.py` 离线覆盖，验证 ACL 不误伤任何公开登录 URL。

---

## 7. 首次注册 / Passkey 绑定 UX（用户视角一步步说明）

这是 ZITADEL 相对 Pocket ID 的核心对比点之一。当前部署默认策略：Passkey（`passwordlessType`）已允许、密码登录兜底开启、登录名受 ZITADEL 域策略约束。

### 重要实测细节：登录名格式

`master` 用户的 `username` 在 ZITADEL 默认 Domain Policy 下被拼成 **`master@zitadel.zitadel.eating-shits.dynv6.net`**（格式为 `<用户名>@<组织名小写>.<外部域名>`）。

实测结果：

- `loginName = master` -> HTTP 404 找不到用户
- `loginName = master@zitadel.local` -> HTTP 404 找不到用户（默认未启用邮箱直接登录或不在 loginNames 内）
- `loginName = master@zitadel.zitadel.eating-shits.dynv6.net` -> HTTP 201 建 Session 成功、可完整换 token

所以手动输用户名时请用上面这个完整登录名（可在服务器 `~/data/zitadel/data/initial-credentials.txt` 或 `master-password` 旁查到密码兜底）。也可以在 `.env` 加 `ZITADEL_LOGIN_HINT=master@zitadel.zitadel.eating-shits.dynv6.net`，通过 `provider.extraParams.login_hint` 传给 authorize（Login V2 实测支持 `login_hint` 自动解析并跳过输用户名页，直接落到该账号的下一步验证页）。

### 场景 A：在内网/本机首次给账号绑定 Passkey（推荐入口）

1. 手机或电脑与 cuteboi 在同一内网（或 Tailscale 网络），打开 Taskmaster 登录页。
2. 点击「绑定 ZITADEL Passkey（本机/内网）」按钮（网关 `local` 模式开放该入口，由 `mintLocalRegisterUrl` 现场生成一次性链接）。
3. 浏览器跳转到 `https://zitadel.eating-shits.dynv6.net/ui/v2/login/passkey/set?userId=...&codeId=...&code=...`，页面标题为 **Setup a passkey**，显示账号头像/登录名与说明，**不需要先输密码**（链接里的 `code` 即一次性授权凭证）。
4. 点击页面上的注册 Passkey 按钮，浏览器弹出系统级 WebAuthn 窗口（Windows Hello 人脸/PIN/指纹、macOS Touch ID、或手机扫码/硬件安全密钥），按提示完成一次生物识别/密钥触碰。
5. ZITADEL 完成 `passkeys` 注册并保存到 `master` 账号下（`passkey/set` 通过官方 `RegisterPasskey` code 校验接口写入，无需 SMTP 邮件）。
6. 回到 Taskmaster 页面，点击 **ZITADEL 登录**：
   - 首次跳转到 ZITADEL `/oauth/v2/authorize` -> 302 到 `/ui/v2/login/login?authRequest=...` -> Login V2。
   - 如果浏览器没有会话：未带 `login_hint` 时落在「登录名」页，粘贴完整登录名 `master@zitadel.zitadel.eating-shits.dynv6.net` 点 Continue；在密码页可选择 Passkey 方式并用刚才绑定的 Passkey 完成验证（若配置了 `ZITADEL_LOGIN_HINT` 会自动跳过输登录名这一步）。
   - 授权通过后浏览器跳回 `https://taskmaster.eating-shits.dynv6.net/?code=...&state=...`，前端用 PKCE verifier 换到 JWT access token，网关验签通过进入应用。
7. **之后的日常登录**：ZITADEL Login V2 会记住登录 cookie（有 `ZITADEL_SESSION_COOKIE_SECRET` 签名的 session cookie），短期内点击 ZITADEL 登录可无感回跳；cookie 过期时再用 Passkey（指纹/人脸/PIN）一键登录，不需要背密码。若浏览器已有多个 ZITADEL 会话会显示账号选择页。

### 场景 B：密码兜底登录

在内网或公网（密码登录路径未被 ACL 封禁）进入 ZITADEL 登录页，输入完整登录名 `master@zitadel.zitadel.eating-shits.dynv6.net` 和密码（密码存于服务器 0600 文件 `data/master-password` / `data/initial-credentials.txt`，绝不在代码仓库或前端配置里），验证通过后即可进入；登录后也可在账号设置里自行添加/管理更多 Passkey。

### 场景 C：新增家庭成员/新用户注册

ZITADEL 支持组织内多用户与角色授权（项目里可把客户端限制给特定用户/组）。若希望新用户公网自助注册，可开启登录策略 `allowRegister`（当前 ZITADEL 默认策略 `allowRegister: true`，Login V2 登录页会出现「Register new user」入口）；若希望只允许管理员邀请的用户，建议由管理员在控制台或在主 Agent 合并后把 `allowRegister` 关掉，改为通过 Passkey 注册链接邀请。公网开放自助注册前请确认知悉注册风控（未接邮件服务前建议关闭自助注册或仅内网开放）。

### 与 Pocket ID 绑定流程的直观差异

- **Pocket ID**：网关调 Pocket ID `one-time-access-token` 生成 `/lc/<token>?redirect=/signup/add-passkey` 链接，用户打开后一步绑定，界面极简、目的单一。
- **ZITADEL**：链接机制同样是一步直达（`/ui/v2/login/passkey/set?...&code&codeId`，连密码都不用先设），页面信息更完整（显示用户头像、账户名、安全说明）。差异在于**后续日常登录界面**更“企业级”：会经历账号/登录名解析 -> 选择验证方式 -> 跳转回应用，页面跳转层级比 Pocket ID 稍多；但功能更全（多账号切换、组织选择、密码/MFA/Passkey 组合、账号安全设置页）。

---

## 8. 与 Pocket ID 的客观对比

| 维度 | Pocket ID（现有方案） | ZITADEL v4.23.2（本方案实测） |
| --- | --- | --- |
| 许可证 | BSD 2-Clause（宽松） | 核心与控制台 **AGPL-3.0-only**，Login V2 **MIT** |
| 架构与依赖 | 单个 Go 二进制 + SQLite，单进程（`127.0.0.1:14111`） | 3 个组件：PostgreSQL 17 + Go API + Next.js Login V2（或 Docker 3 容器 + 代理） |
| rootless 部署难度 | 低，官方单二进制直接跑 | 中高：PG 17 需解包 deb 补 `LD_LIBRARY_PATH` 与 `-L`；Go 二进制与 Login tar.gz 分开配置；环境变量较多；首次初始化迁移在 2 核机器上耗时约 3.5 分钟 |
| 资源占用（cuteboi 实测 RSS） | 单个进程约几十 MB 级 | pg 主进程 RSS ~28MB（所有 pg 子进程合计 RSS ~420MB，含共享 shared_buffers 重复计数）；Go API RSS ~165MB；Login UI RSS ~140MB（三进程合计 RSS 粗算 ~700MB）。日常 CPU 空闲接近 0，2 核 7.7GB 内存机器可同时跑 Pocket ID 与 ZITADEL |
| 登录/绑定 UX | 极简 Passkey 专用流程，登录名预填或直达 | 专业 Login V2 界面，支持 Passkey、密码、外部 IdP、多账号；链接绑定同样免密码直达，但登录页跳转层级略多、默认登录名较长（受域策略约束） |
| 功能与扩展性 | 专注 OIDC + Passkey，功能聚焦 | 企业级 IAM：多组织、项目/角色/授权、管理控制台、审计事件、多种 IdP、Session API、Service Account / PAT |
| 公网暴露面 | 一个进程 | 一个公开域名分流到两个进程（管理台与管理 API 已用 Caddy ACL 限制为内网） |
| 运维要点 | SQLite 单文件备份、配置少 | 需备份 PG 数据库与 `masterkey`（丢了 masterkey 加密数据无法解密）；升级 API 时自动跑迁移；Login UI 与 API 需保持同版本 |

---

## 9. 当前运行状态、测试凭据与回滚方法

### 9.1 cuteboi 当前状态（交付时保持运行）

- `zitadel-user-service.sh status`：
  - `pg: running`（127.0.0.1:15432，仅监听回环）
  - `api: running`（14121，回环 discovery HTTP 200，`issuer` 精确为 `https://zitadel.eating-shits.dynv6.net`）
  - `login: running`（127.0.0.1:14122，`/ui/v2/login/healthy` HTTP 200）
- 配置产物：
  - 目标客户端 `clientId`（公开 OIDC 标识，非密钥）：`406656885320581381`（默认项目 ID `406655934354555141`，名字 `ZITADEL`）。
  - 测试用网关 env：`/home/fatty/data/zitadel/.env.taskmaster`（0600，含 `ZITADEL_*` 与 `ZITADEL_ENV_FILE`，已验证保留其它键）。**尚未**合并进 `~/data/taskmaster/.env`。
  - 初始凭据与密码：`/home/fatty/data/zitadel/data/initial-credentials.txt`、`master-password`、`zitadel.env`（均 0600）。
  - PAT：服务端配置读取 `data/zitadel.env` 的 `ZITADEL_PAT`（由 `ZITADEL_ENV_FILE` 自动带入），或 `bootstrap/login-client.pat`。**前端与 `.env.taskmaster` 均不含 PAT。**

### 9.2 环境变量速查（Taskmaster 网关 `.env`）

| 变量 | 必填 | 说明 |
| --- | --- | --- |
| `ZITADEL_ISSUER` | 是 | 公网 issuer，例如 `https://zitadel.eating-shits.dynv6.net`（自动去末尾斜杠） |
| `ZITADEL_CLIENT_ID` | 是 | Public OIDC 客户端 ID |
| `ZITADEL_INTERNAL_URL` | 否 | 服务端拉 JWKS/调管理 API 的内部地址，默认等于 issuer；cuteboi 建议 `http://127.0.0.1:14121` |
| `ZITADEL_SCOPES` | 否 | 默认 `openid profile email offline_access`（实测支持 refresh token） |
| `ZITADEL_PROJECT_ID` / `ZITADEL_AUDIENCE` | 否 | audience 相关；`ZITADEL_AUDIENCE` 写入 `extraParams.audience` |
| `ZITADEL_REGISTER_USERNAME` | 否 | 绑定 Passkey 目标用户，默认 `master` |
| `ZITADEL_LOGIN_HINT` | 否 | 可选，预设 `login_hint` 以跳过输入登录名页 |
| `ZITADEL_PAT` | 否* | 服务端专用 PAT（绝不进浏览器） |
| `ZITADEL_PAT_FILE` | 否* | PAT 文件路径（0600） |
| `ZITADEL_ENV_FILE` | 否* | 存 `ZITADEL_PAT` 的环境文件路径，cuteboi 为 `/home/fatty/data/zitadel/data/zitadel.env` |

### 9.3 遗留风险与注意事项

1. **API 端口监听地址**：ZITADEL Go 服务 `ZITADEL_PORT=14121` 默认绑定 `*:14121`（所有网卡），没有公开简单的 `ZITADEL_LISTEN_ADDRESS` 环境变量。公网经 Caddy 访问有域名与 ACL 控制；在局域网内若直接访问 `http://<cuteboi-LAN-IP>:14121`，ZITADEL 仍要求 Host/域名为 `zitadel.eating-shits.dynv6.net`（否则报 instance not found）且管理 API 强制鉴权，风险可控。若需严格只绑回环，可在宿主机用防火墙限制 14121 外部入站，或在 Docker 部署时绑定 `127.0.0.1:14121:8080`。
2. **公网密码登录仍可用**：当前保留 `allowUsernamePassword=true` 作为未绑 Passkey 前的兜底，登录接口公网可达（与 Pocket ID 登录页公网可达相同）。绑好 Passkey 后可在控制台或策略中关掉密码登录实现纯 Passkey 策略。由于初始密码较强且仅存 0600 文件，当前风险可接受。
3. **CrowdSec**：公网连续 401 可能触发封禁，测试务必优先打回环 `127.0.0.1` 端口。
4. **AGPL-3.0 许可**：若修改 ZITADEL 核心源码并对外提供服务需注意开源义务。

### 9.4 停止与回滚

- **临时停止 ZITADEL 服务（不影响 Pocket ID / Taskmaster 网关 / Caddy）**：
  ```bash
  bash ~/data/zitadel/zitadel-user-service.sh stop all
  ```
- **网关切回 Pocket ID**：在网关 `.env` 移除或注释 `ZITADEL_ISSUER` / `ZITADEL_CLIENT_ID`（`readZitadelConfig` 返回 `null` 即视为未配置 ZITADEL），重启网关进程即可恢复 Pocket ID 单一认证。Pocket ID 容器与其 `.env` 全程未被改动。
- **完全回滚 Caddy（主 Agent 上线后若需回滚）**：将 `/home/fatty/data/caddy/data/taskmaster-caddy/zitadel.caddy` 移出或改名为 `.caddy.disabled`，用 `reload-caddy-import.sh` 预检并 reload；Caddy 容器无需重建。
- **彻底卸载数据**：确认不再需要后，先 `stop all`，再备份需要的数据库与凭据文件，删除 `~/data/zitadel/` 目录即可；不会残留 systemd 服务、Docker 容器或 apt 全局安装包。
