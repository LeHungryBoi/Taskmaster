# Taskmaster + Pocket ID (passkey 登录) 集成说明

> 状态（2027-01-02 凌晨完成）：
> - **已集成并用真实浏览器 passkey 端到端测试通过**（Pocket ID v3.6.0 + 项目自带网页 + 网关 + LM Studio `granite-tiny`）。
> - **cuteboi 上今晚只在 `~/data/taskmaster/` 内运行了用户态服务**（Pocket ID `127.0.0.1:14111`、网关 `127.0.0.1:18081`），**没有改 Caddy、nftables、systemd、Docker 配置或任何系统设置**。
> - 公网正式对外（`https://...` HTTPS + 自定义域名）只需要你起来后跑一条 `sudo` 命令改 Caddy（自动备份、自动校验、失败自动回滚），步骤见下文「明天正式上线」。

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
- 不引入 oauth2-proxy / caddy-security 等额外组件；Caddy 只需做普通的反向代理。

## 3. Pocket ID 里自动建了什么（`scripts/setup-pocket-id.mjs`）

脚本通过 Pocket ID 的 `STATIC_API_KEY`（只写在本机 `pocket-id.env`，0600）调官方 REST API（`X-API-Key` 头）幂等完成，可重复运行不会重复建对象：

1. **用户组**：`taskmaster-users`（可按需改名），只允许这个组登录 Taskmaster 客户端（Pocket ID 的 Access 控制层把关，不在组里的人直接被 Pocket ID 拒绝）。
2. **管理员账号**：默认用户名 `master`（首次创建时设 `isAdmin: true`）。初次建号时还没有 passkey，脚本通过官方接口生成 **one-time-access-token**（一次性登录码，链接形如 `<issuer>/lc/<code>`，默认 24h 有效），打开后确认登录即可去绑定自己的 passkey。也可以在 Pocket ID 管理后台直接管理用户。
3. **OIDC 客户端**：
   - `Name`: `Taskmaster Web`
   - `Client type`: **Public**（`isPublic: true`），`pkceEnabled: true`，`skipConsent: true`（不反复弹授权同意页）
   - `isGroupRestricted: true` + 允许组 = `taskmaster-users`
   - `callbackURLs` / `logoutCallbackURLs`：脚本按参数精确注册（**必须与浏览器地址完全相等，包括末尾斜杠**）
4. 把非敏感配置写进 `~/data/taskmaster/.env`（保留原有 `LMSTUDIO_API_KEY` 不变，权限保持 `0600`）：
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

当前进程由普通用户 `fatty` 运行，**只监听本机回环地址**：

- Pocket ID：`127.0.0.1:14111`，`APP_URL=http://localhost:14111`（测试用地址）
- 网关：`127.0.0.1:18081`
- 系统 Caddy（Docker，80/443）**保持原样**（仍只反代 Memos 到 `127.0.0.1:5230`），因此现在公网 `https://eating-shits.dynv6.net/` 仍是原来的 Memos，今晚没有任何对外路由被改动。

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

## 6. 明天正式上线（公网 HTTPS，手机直接打开）

正式对外需要两个步骤：**给 Pocket ID 一个独立 HTTPS 主机名**（不能放在子路径下），**让 Caddy 把 `/taskmaster/` 反代到网关**（不再用 `file_server` 直接出网页，所有请求都必须经过网关验 token）。

### 第一步：dynv6 子域名（`eating-shits.dynv6.net` 是在 dynv6.com 的免费 zone）

1. 登录 `https://dynv6.com` → 打开 zone `eating-shits.dynv6.net` → **Records** → **Add Record**：
   - **Name** 填 `pocketid`（最终就是 `pocketid.eating-shits.dynv6.net`）
   - 类型建议 **CNAME**，目标填 `eating-shits.dynv6.net`（或 AAAA 填 cuteboi 当前 IPv6；CNAME 跟根域名走，IPv6 前缀变化时不用单独改子域名）。
2. 等解析生效（`Resolve-DnsName pocketid.eating-shits.dynv6.net -Type AAAA` 能查到 IPv6）。
3. Pocket ID 的 `APP_URL` 不能带路径（必须整台 host 给它），所以单独给它 `pocketid.eating-shits.dynv6.net`；Taskmaster 可以继续留在 `https://eating-shits.dynv6.net/taskmaster/`，回调地址 `https://eating-shits.dynv6.net/taskmaster/` 带路径完全合法。
4. **给 Pocket ID 加 HTTPS site 块**需要改系统 Caddy（需要 sudo）：在 `eating-shits.dynv6.net { ... }` **同级**加一个独立块：
   ```caddy
   pocketid.eating-shits.dynv6.net {
     reverse_proxy 127.0.0.1:14111
   }
   ```
   （Caddy 会自动向 Let's Encrypt 申请证书；前提：DNS 已指向 cuteboi、UDP/TCP 80/443 公网可达，这些 cuteboi 已经满足。改之前务必先备份 Caddyfile：`cp -a ~/data/caddy/Caddyfile ~/data/taskmaster/backups/$(date +%F)-before-pid-host-Caddyfile`，改后 `sudo docker exec caddy caddy validate --config /etc/caddy/Caddyfile` 再 `reload`。）
5. 改 Pocket ID 的 `pocket-id/pocket-id.env`：`APP_URL=https://pocketid.eating-shits.dynv6.net`，然后用用户态脚本重启 Pocket ID（不需要 sudo）：
   ```bash
   bash ~/data/taskmaster/scripts/pocketid-user-service.sh restart pocket-id
   ```
   然后重新跑 `setup-pocket-id.mjs` 把 `POCKET_ID_ISSUER`、正式回调地址写入 `.env` 并绑定客户端：
   ```bash
   cd ~/data/taskmaster
   STATIC_KEY=$(grep '^STATIC_API_KEY=' pocket-id/pocket-id.env | head -1 | sed 's/^STATIC_API_KEY=//')
   POCKET_ID_URL=http://127.0.0.1:14111 \
   POCKET_ID_PUBLIC_URL=https://pocketid.eating-shits.dynv6.net \
   POCKET_ID_INTERNAL_URL=http://127.0.0.1:14111 \
   TASKMASTER_CALLBACK_URL=https://eating-shits.dynv6.net/taskmaster/ \
   LMSTUDIO_BASE_URL=http://8G.local:1234/v1 \
   POCKET_ID_API_KEY="$STATIC_KEY" \
   ENV_FILE=$HOME/data/taskmaster/.env \
   node scripts/setup-pocket-id.mjs
   bash scripts/pocketid-user-service.sh restart gateway
   ```
   输出里的 `loginUrl` 就是你在正式域名下注册 passkey 的一次性登录入口，用浏览器打开完成注册即可。

### 第二步：把 Taskmaster `/taskmaster/` 切到网关（一条命令，自动备份/回滚）

```bash
sudo bash ~/data/taskmaster/scripts/deploy-cuteboi.sh
```

它做的事（**只动 `~/data/taskmaster/` 和 Caddyfile 的 Taskmaster 块，绝不碰防火墙/nftables，不重启容器，不动 Memos**）：

1. 把 `web/`、`server/`、`scripts/` 同步到 `~/data/taskmaster/`，以 `fatty` 用户重启用户态 Pocket ID + 网关并确认 `/healthz` 健康（网关不健康直接停止，不碰 Caddy）。
2. 按日期+用途建备份目录：`~/data/taskmaster/backups/<时间戳>-caddy-taskmaster-deploy/Caddyfile`，并把路径记到 `run/last-caddy-backup`。
3. 幂等替换 Caddyfile 中 `# BEGIN TASKMASTER WEB` … `# END TASKMASTER WEB` 块为：
   ```caddy
   redir /taskmaster /taskmaster/
   handle_path /taskmaster/* {
     reverse_proxy http://127.0.0.1:18081 {
       flush_interval -1
     }
   }
   ```
   （Memos 的 `handle { reverse_proxy 127.0.0.1:5230 }` 和 `/auth/admin` ACL 原封不动。）
4. 先 `caddy validate`，通过后才 `caddy reload`，再探测本机 HTTP 端口确认 Caddy 活着；**任何一步失败都会自动把刚才的备份 Caddyfile 复制回去并 reload 还原**。

手机打开 `https://eating-shits.dynv6.net/taskmaster/` 即可看到「使用 Pocket ID 登录」，登录后直接调 `http://8G.local:1234` 的模型。

### 回滚 Caddy（一键恢复原配置）

```bash
# 恢复最近一次部署前的 Caddyfile（同时可选停掉用户态 Pocket ID 和网关）
sudo bash ~/data/taskmaster/scripts/rollback-caddy-pocketid.sh --stop-services

# 也可以显式指定今晚 03:38 备份的原始 Caddyfile（今晚未改 Caddy，本来就一致）：
sudo bash ~/data/taskmaster/scripts/rollback-caddy-pocketid.sh ~/data/taskmaster/backups/2027-01-02-pocket-id-prep/Caddyfile
```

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

1. 停掉 cuteboi 上今晚跑的两个用户态进程：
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
| Caddy 块替换幂等性与脚本语法检查 | `bash -n` + Python 幂等断言 | PASS |

## 9. 已知限制与安全提醒

1. **passkey 绑定域名**：测试环境 `APP_URL=http://localhost:14111` 注册的 passkey 只在 `localhost` 有效；正式域名一旦换到 `https://pocketid.eating-shits.dynv6.net`，需在该域名下重新注册 passkey（Pocket ID 提供 `PREVIOUS_APP_URL` 迁移机制，但简单重新注册一个 passkey 最省事）。
2. **令牌存储位置**：前端会话（access/refresh token）保存在浏览器 `localStorage`（`taskmaster.oidc.v1`）以便刷新页面/手机重开免登录；如果担心 XSS 偷 token，可改成 `sessionStorage`（`app.js` 顶部常量统一改一处即可）。`web/` 没有任何第三方 CDN 脚本。
3. **CrowdSec 401 封禁**：cuteboi 的 CrowdSec 会解析 Caddy 访问日志，短时间内大量 401 会封来源 IP 4 小时。前端已经保证**未登录不发任何 API 请求**（E2E 专门断言了这一点），登录后 token 过期会先走 refresh_token 刷新再重试一次。不要把 `/v1` 当公开接口去扫 401。
4. **LM Studio 监听在 `0.0.0.0:1234`**：你昨晚自己开了局域网访问和 API Key（已验证 cuteboi 直连 `http://8G.local:1234/v1` 带 key 返回 200）。Windows 防火墙的 `LM Studio` 入站规则当前 Profile 是 `Private, Public`、未限来源网段，虽然路由器没做公网端口转发、外网进不来，仍建议以后把该规则收紧到 `Private` + 来源网段 `192.168.1.0/24`（需要管理员权限，今晚按你的要求没动防火墙）。Taskmaster 本身仍然**不使用 Tailscale**，Windows 也不装 DDNS-Go。
5. **动态 IPv6 与公网可达**：`eating-shits.dynv6.net` 只有 AAAA 记录，手机流量访问没问题（你手机本来就有 IPv6）；纯 IPv4 网络直连不了（可加双栈中转或以后加 A 记录）。给 `pocketid` 子域名建 CNAME 到根域名最省事，前缀变化跟 ddns-go 同步。
6. **`pair.mjs` / `qr.mjs` / `taskmaster-tunnel.ps1`**：属于旧的「静态 Bearer 令牌 + SSH 反向隧道」方案，Pocket ID 模式下不再需要，仓库里暂时保留作历史参考，新部署不会调用它们。
