# 多认证方案对比分支说明（`feat/auth-alternatives`）

本分支同时集成 **ZITADEL**、**Logto** 与原有的 **Pocket ID** 三种 OIDC 登录方式，提供互相独立的入口以便对比首次注册与 Passkey 绑定体验。

- `feat/pocket-id` 分支引用保持原样（基线提交 `10371a6`），Pocket ID 服务容器（`14111`）和原 Docker 网关容器（`127.0.0.1:18081`）仍在运行未动，作为一键回滚目标。
- **主域名 `https://taskmaster.eating-shits.dynv6.net/` 现在直接展示 ZITADEL / Logto / Pocket ID 三个登录入口**：Caddy 主站 `taskmaster.caddy` 的 `reverse_proxy` 已从 `18081` 切到 `127.0.0.1:18082`（多提供方网关），仓库 `caddy/taskmaster.caddy` 与 `scripts/test_caddy_acl.py` 已同步为 `18082`。
- 详细方案文档：[ZITADEL](ZITADEL.md)（v4.23.2）、[Logto](LOGTO.md)（v1.47.0）、[Pocket ID](POCKET_ID.md)。

## 1. 线上可直接体验的入口（均在 cuteboi 运行中）

| 入口 | URL |
|------|-----|
| **主域名（推荐直接刷新/收藏）** | **`https://taskmaster.eating-shits.dynv6.net/`** |
| ZITADEL 主域名独立入口 | `https://taskmaster.eating-shits.dynv6.net/?provider=zitadel`（直达自动登录用 `?login=zitadel`） |
| Logto 主域名独立入口 | `https://taskmaster.eating-shits.dynv6.net/?provider=logto`（直达自动登录用 `?login=logto`） |
| Pocket ID 主域名独立入口 | `https://taskmaster.eating-shits.dynv6.net/?provider=pocketid` |
| 对比别名入口（同一网关，仍保留可用） | `https://taskmaster-alts.eating-shits.dynv6.net/` |
| ZITADEL 独立入口（选中 ZITADEL 卡片） | `https://taskmaster-alts.eating-shits.dynv6.net/?provider=zitadel` |
| ZITADEL 直达登录（自动跳转 IdP 登录页） | `https://taskmaster-alts.eating-shits.dynv6.net/?login=zitadel` |
| Logto 独立入口（选中 Logto 卡片） | `https://taskmaster-alts.eating-shits.dynv6.net/?provider=logto` |
| Logto 直达登录（自动跳转 IdP 登录页） | `https://taskmaster-alts.eating-shits.dynv6.net/?login=logto` |
| Pocket ID 独立入口（对照） | `https://taskmaster-alts.eating-shits.dynv6.net/?provider=pocketid` |
| ZITADEL 服务域名（issuer） | `https://zitadel.eating-shits.dynv6.net` |
| Logto 服务域名（OIDC issuer 为 `.../oidc`） | `https://logto.eating-shits.dynv6.net` |
| Logto 管理后台（仅内网/Tailscale ACL） | `https://logto-admin.eating-shits.dynv6.net/console` |
| ZITADEL 管理控制台（管理路径限内网/Tailscale ACL） | `https://zitadel.eating-shits.dynv6.net/ui/console` |

`?provider=<zitadel|logto|pocketid>` 只高亮对应卡片并生成可收藏链接；`?login=<provider>` 在已配置好且未登录时自动发起该提供方的 OIDC PKCE 跳转。

### 本地注册/绑定 Passkey 按钮（仅内网可见）

Caddy `taskmaster-alts.caddy` 与 `taskmaster.caddy` 使用同一组 `remote_ip` 白名单并下发 `X-Taskmaster-Access-Mode`。从家里局域网（或家庭 IPv6 / Tailscale 网段）访问时徽标显示 `本地访问 · Local`，每个卡片下方显示黄色注册/绑定按钮，点击会在**新标签页**打开对应提供方的注册入口（原标签页留在 Taskmaster 登录页）：

- **ZITADEL**（「绑定 ZITADEL Passkey」）：网关用服务端 PAT 调 `POST /v2/users/{userId}/passkeys/registration_link`（`returnCode` 模式，无需 SMTP）返回一次性 `/ui/v2/login/passkey/set?...` 链接 → 页面一键 **Continue** 完成系统 Passkey 创建（实测绑完即登录成功）。登录时服务端已在 `.env` 配了 `ZITADEL_LOGIN_HINT=master@zitadel.zitadel.eating-shits.dynv6.net`，会预填登录名跳过输用户名页。`master` 未预填时的完整登录名是 `master@zitadel.zitadel.eating-shits.dynv6.net`（ZITADEL 默认域后缀规则）。
- **Logto**（「自助注册 Logto 账号 / Passkey」）：网关返回 `https://logto.eating-shits.dynv6.net/account/passkey/add`（与 issuer 同源）。未登录时先走 Logto 登录/注册：自助建号流程为 **填用户名 → 设密码（≥8位）→ 引导创建 Passkey（可 Skip）**，全程无需邮箱/SMTP；也可登录后在 Passkey 管理页点 `Continue` → WebAuthn 验证 → **给 Passkey 命名** → 完成。注意：若账号已经绑过 Passkey，账户中心的安全校验会要求先「Verify via passkey」验证旧 Passkey 才能再绑新设备（正常 step-up 行为）。Logto 登录页有独立 `Continue with passkey` 按钮可一键免密登录。
- **Pocket ID**：沿用原有一次性 OAT `/lc/<code>` → 手动确认 Sign in → `/signup/add-passkey` 绑定流程。

## 2. cuteboi 上的运行形态（rootless 用户态进程，不占 Docker、不改 nftables）

因部署时非交互 sudo 密码缓存过期，ZITADEL、Logto 与对比版网关均以普通用户 `fatty` 的用户态进程运行（官方 GitHub release 二进制/压缩包 + 用户态解包 PostgreSQL 17），保持现有 Docker 容器不受影响：

| 组件 | 监听地址 | 目录 / 生命周期脚本 |
|------|----------|---------------------|
| 对比版网关（本分支代码，主域名后端） | `127.0.0.1:18082`（`node server/index.js`） | `/home/fatty/data/taskmaster-alts/`（`.env` 0600）。由系统 systemd 单元 `taskmaster-alts-gateway.service` 托管（`Restart=always`、已 `enable` 开机自启）。ZITADEL 与 Logto 也有对应 systemd 单元 `taskmaster-zitadel.service`、`taskmaster-logto.service`（oneshot 调各自 user-service 脚本，已 enable 且 active）。 |
| ZITADEL API（h2c） | `127.0.0.1` / `*:14121`（实例按 Host 校验） | `/home/fatty/data/zitadel/`，脚本 `scripts/zitadel-user-service.sh`（`all\|pg\|api\|login`） |
| ZITADEL Login V2（Next.js） | `127.0.0.1:14122` | 同上 |
| ZITADEL PostgreSQL 17 | `127.0.0.1:15432` | `~/data/zitadel/pg`（`pgsql-root` 存解包二进制） |
| Logto Core / Admin | `*:13101` / `*:13102`（Logto 固定监听 `*`，Caddy 反代把关） | `/home/fatty/data/logto/`，脚本 `scripts/logto-user-service.sh` |
| Logto PostgreSQL 17 | `127.0.0.1:15433` | `~/data/logto/pg` |

密钥与初始凭据（均 mode `0600`，**不进 git**）：
- ZITADEL：`~/data/zitadel/data/zitadel.env`（`ZITADEL_PAT`、DB 密码、masterkey 等）、`~/data/zitadel/data/master-password` 与 `initial-credentials.txt`（`master` 初始密码）。
- Logto：`~/data/logto/data/logto.env`（`LOGTO_MASTER_PASSWORD`、M2M `LOGTO_M2M_CLIENT_ID/SECRET`、`DB_URL`）与 `~/data/logto/data/admin-credentials.txt`（Admin Console 用户 `admin` 密码）。Admin Console 管理员用户名是 `admin`，租户默认用户是 `master`。

## 3. 多提供方网关与前端契约

- `server/config.js`：在原有 Pocket ID 配置之上调用 `readZitadelConfig` / `readLogtoConfig`（同时有 issuer + clientId 才启用），构造 `config.authProviders`。`publicAuthConfig()` 返回原有顶层 Pocket ID 字段 + `providers` 字典（白名单字段，绝不包含 PAT/密码/API key），并下发按 `accessMode` 计算的 `allowRegistration`。
- `server/providers.js` `createMultiTokenVerifier`：解析 JWT `iss` 仅用于选择对应提供方的验证器，再由该提供方做完整 JWKS 签名与 claims 校验（ZITADEL 自写 `validateZitadelClaims` 兼容 `typ: JWT` 与无 `scope` claim；Logto 兼容 ES384 JWT 与 opaque token 的回环 `/oidc/token/introspection` 校验）。`iss` 不属于任何已启用提供方直接 `401 invalid_issuer`。
- `POST /api/register-local`：非本地一律 `404`；空 body/默认 `provider: "pocketid"` 保持原有 OAT 行为；传 JSON `{ "provider": "zitadel" }` 或 `"logto"` 时调用对应 provider 的 `mintLocalRegisterUrl`，并校验返回 URL 的 origin 与 provider `issuer` origin 一致。
- 前端 `web/login-flow.js`：PKCE `sessionStorage` 记录 `provider`，回调用对应提供方的 `tokenEndpoint`/`clientId` 换票并在 session 中持久化 `provider`/`tokenEndpoint`/`clientId`/`revocationEndpoint`；刷新 token 和 logout revoke 均沿用本次会话所属提供方。
- 顺带修复了 `web/app.js` 在 `feat/pocket-id` 基线就存在的漏 import：`checkBackend` 与 `runChatTurn` 原代码未从 `./llm.js` 导入，导致登录后状态检查与发消息抛 `is not defined`（生产容器 `18081` 未改动，对比版网关已修复并验证在线与掷骰工具调用）。

## 4. 许可证核实结果

| 方案 | 许可证（按仓库实际文件核实） |
|------|------------------------------|
| Pocket ID | BSD 2-Clause |
| Logto v1.47.0 | **MPL-2.0**（非 MIT，见 `docs/LOGTO.md`） |
| ZITADEL v4.23.2 | 核心 Go API 与管理控制台为 **AGPL-3.0-only**；Login V2 (`zitadel-login`) 为 MIT（见 `docs/ZITADEL.md`） |

## 5. 部署与测试验证记录

### 部署 / 更新命令（本机 Git Bash）

- 同步对比版网关代码并重启 `18082`：`bash scripts/deploy-alts.sh`（Windows/MSYS 下默认显式调用 `C:/Windows/System32/OpenSSH/ssh.exe` 走 Windows ssh-agent；可用 `SSH_BIN` 或 `ALTS_SSH_HOST` 覆盖）。
- Caddy 站点文件：`caddy/zitadel.caddy`、`caddy/logto.caddy`、`caddy/taskmaster-alts.caddy` 均为独立站点文件，拷入宿主 `/home/fatty/data/caddy/data/taskmaster-caddy/` 后运行 `bash ~/data/taskmaster/scripts/reload-caddy-import.sh`（非 root，自动备份并先 `/adapt` 再 `/load`）。注意 Let's Encrypt ACME 客户端偶发 HTTP/2 响应头超时，若证书在 `authz_status: valid` 后未及时落盘，再执行一次 `reload-caddy-import.sh` 即可断掉旧连接重新下载完成。
- 幂等配置脚本：`node scripts/setup-zitadel.mjs --env-file ... --base-dir ~/data/zitadel`、`node scripts/setup-logto.mjs --env-file=...`（均已包含 `taskmaster-alts` 回调 URI 并保留 `.env` 原有键）。

### 实际执行的测试

1. 离线回归与新增单测（本地 Windows 全部通过）：
   `test_multi_auth.mjs`（多 issuer 路由与拒绝、分提供方注册 API 与 origin 校验、按提供方 PKCE/换票/revoke 流程）、`test_gateway.mjs`、`test_web_auth.mjs`、`test_access_ui.mjs`、`test_app_boot.mjs`、`test_jwt_verifier.mjs`、`test_zitadel_provider.mjs`、`test_logto_provider.mjs`（9/9），以及 `test_caddy_acl.py`、`test_compose_config.py`、`test_zitadel_caddy.py`、`test_logto_caddy.py`。
2. 真实公网浏览器 E2E（Chrome headless CDP + 虚拟 WebAuthn 验证器，对真实公网 HTTPS 域名和网关）：
   - ZITADEL：本地注册接口生成一次性 passkey 绑定链接 → 一键创建 Passkey → 清 Cookie → Taskmaster 页面点击「使用 ZITADEL 登录」→ PKCE 换票入库 `provider=zitadel` → 状态灯 `在线 · granite-tiny` → 发送「帮我掷 2 个骰子，告诉我总和」→ `roll_dice` 工具卡生成（如 2、4 总和 6）→ 模型返回自然语言结果。
   - Logto：本地注册接口返回 `/account/passkey/add` → 用户名密码登录 → 创建 Passkey 并命名显示 `Passkey added!` → 清 Cookie → Taskmaster 点击「使用 Logto 登录」→ PKCE 换票入库 `provider=logto` → 状态灯 `在线 · granite-tiny` → 发送「帮我掷 1 个骰子」→ `roll_dice` 工具卡生成（如 5）→ 模型回复「你掷出的骰子结果是 5。」。
   - 验证期间按用户授权临时加过 CrowdSec IP 白名单（`/etc/crowdsec/parsers/s02-enrich/zz-taskmaster-temp-e2e-whitelist.yaml`），测试结束后**已删除并 reload（服务 active，无封禁决策）**；E2E 在 `master` 上创建的测试 Passkey 也已通过官方 API 全部清除，两边账号目前均为 **0 个 Passkey** 的干净初始状态，供用户自行绑定真机体验。LM Studio 的 `granite-tiny` 模型已通过 `lms load` 恢复加载。

## 6. 回滚 / 停用对比入口（不影响生产 Pocket ID）

- **主域名一键回滚到原 Pocket ID Docker 网关（`18081`）**：原 `taskmaster.caddy` 备份在 `~/data/taskmaster/backups/taskmaster.caddy.18081-backup-*`。把 `caddy/taskmaster.caddy` 的 `reverse_proxy http://127.0.0.1:18082` 改回 `18081`（或恢复备份到 `/home/fatty/data/caddy/data/taskmaster-caddy/taskmaster.caddy`）后运行 `bash ~/data/taskmaster/scripts/reload-caddy-import.sh` 即可（`18081` 上的 `taskmaster-gateway` Docker 容器一直在运行）。注意原 `18081` 容器内的旧 `web/app.js` 存在漏 import `checkBackend`/`runChatTurn` 的旧 bug。
- 重启对比网关（systemd）：`sudo systemctl restart taskmaster-alts-gateway.service`（`deploy-alts.sh` 检测到 systemd 托管时也会优先走 `sudo -n systemctl restart`）。
- 单独停用某个新 IdP 入口：把对应 `zitadel.caddy` 或 `logto.caddy` 移出 Caddy import 目录并 `reload-caddy-import.sh`（不影响 Memos 与 Pocket ID 主站登录按钮）。
- 回滚仓库代码分支：`git switch feat/pocket-id`（其引用始终指向 `10371a6`）。
