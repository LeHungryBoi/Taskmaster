# Taskmaster 环境与 Linux 主机（cuteboi）说明

> 最后更新：2027-01-02
> 本文档面向接手/协作的同事，描述 Taskmaster 当前完整环境和 cuteboi 上 `~/data` 目录的情况。内容整理自 cuteboi 的 `~/data/MAINTENANCE.md` 和当前实际部署状态。**本文档不包含任何密码、Bearer token、私钥、OAuth secret 或 rclone 凭证。**

## 1. 整体架构

当前认证方案为 **Pocket ID（passkey）+ 零依赖令牌校验网关**，详见 [`docs/POCKET_ID.md`](docs/POCKET_ID.md)。

```text
浏览器（手机 / 电脑）
  |  HTTPS（Caddy cutover 后）或 SSH 本地端口转发（loopback 测试）
  v
Taskmaster 网关 server/index.js（跑在 cuteboi 的 taskmaster-gateway 容器，host 网络，监听 127.0.0.1:18081）
  |  1) 用 Pocket ID JWKS 验证 access token（签发者为 127.0.0.1:14111 的 Pocket ID 容器）
  |  2) 服务端注入 LMSTUDIO_API_KEY（来自 ~/data/taskmaster/.env，0600）
  v
http://8G.local:1234/v1  --(cuteboi mDNS 解析 8G.local)-->  Windows LM Studio（0.0.0.0:1234，API key 必填）
```

- **Windows GPU 主机**：运行 LM Studio，模型 `Huihui-granite-4.0-h-tiny-abliterated-i1`（API 标识 `granite-tiny`）。已开启局域网服务（`0.0.0.0:1234`）并启用 **API Key** 验证；Windows 不装 DDNS-Go、Taskmaster 不用 Tailscale。
- **cuteboi → Windows 发现方式**：cuteboi 通过局域网 **mDNS 主机名 `8G.local`**（`avahi-daemon` + `libnss-mdns` 原生已装已配）找到 Windows 当前 IPv4，不写死局域网 IP；Windows IP 变化自动跟随。
- **cuteboi**：Debian 13（trixie），用户 `fatty`（sudo 组成员）。公网域名 `eating-shits.dynv6.net`（dynv6.com 免费 zone，只有 AAAA，由本机 `ddns-go` 容器维护），公网 HTTPS 由 Caddy 终止。SSH 在 TCP 222。
- **反向隧道状态**：旧的 `TaskmasterReverseTunnel` 计划任务与 `127.0.0.1:18080` 隧道当前**未运行**；`scripts/taskmaster-tunnel.ps1` 仅作为备用方案保留。

## 2. Taskmaster 在 cuteboi 上的部署

### 2.1 目录（全部在 `/home/fatty/data/taskmaster/` 内）

```text
/home/fatty/data/taskmaster/
├── web/                  # 静态网页源（index.html, styles.css, app.js, auth.js, llm.js, tools.js）
├── server/               # 零依赖 Node 网关（index.js, app.js, config.js, jwt-verifier.js, upstream.js, static-files.js）
├── docker-compose.yml    # 两服务 Compose（pocket-id + taskmaster-gateway，host 网络，restart: unless-stopped）
├── Dockerfile            # node:22-slim 网关镜像（含 libnss-mdns 解析 8G.local；仅 COPY server/ 与 web/）
├── .dockerignore         # 排除 .env*、pocket-id/、backups/ 等，禁止密钥进镜像
├── scripts/              # deploy-compose.sh, rollback-docker.sh, setup-pocket-id.mjs, pocketid-user-service.sh（旧模式/回滚）等
├── pocket-id/            # ./pocket-id 挂载为容器 /pocket-id-data；pocket-id.env（0600，含密钥）、db/、uploads/（bin/ 为旧宿主二进制）
├── .env                  # LMSTUDIO_API_KEY + LMSTUDIO_BASE_URL + POCKET_ID_ISSUER / CLIENT_ID / INTERNAL_URL（0600，只读挂载到 /app/.env）
├── run/                  # 旧 PID 模式 PID 文件与 last-caddy-backup
├── logs/                 # 旧 PID 模式 pocket-id.log / gateway.log（Compose 模式用 docker compose logs）
├── backups/              # 按日期/用途命名的配置备份（如 2027-01-02-pocket-id-prep/）
└── MAINTENANCE.md        # 项目级维护说明
```

- 不再把 `web/` 放到 Caddy 的 `/home/fatty/data/caddy/data/taskmaster/` 静态目录直接对外服务（那样会绕过令牌校验）；Caddy 只反向代理到网关端口。

### 2.2 Caddy 配置（独立文件 + 一行 `import`，与 Memos 完全隔离）

- Taskmaster 的全部 Caddy 配置只放在一个独立文件 **`caddy/taskmaster.caddy`**（仓库规范源，cuteboi 上主副本在 `~/data/taskmaster/caddy/taskmaster.caddy`，生效位置在宿主 `/home/fatty/data/caddy/data/taskmaster-caddy/taskmaster.caddy` → 容器内 `/data/taskmaster-caddy/taskmaster.caddy`）。
- 主 `Caddyfile` 原有 `eating-shits.dynv6.net`（Memos）和 `/auth/admin` ACL **内容一字不改**，只在顶层加一行：`import /data/taskmaster-caddy/*.caddy`。复用容器已有的 `/data` 挂载（宿主 `./data` → `/data`），**不改 `docker-compose.yml`、不加挂载、不重建容器**。
- 文件内是两个独立主机名站点（**不能在这里再写 `eating-shits.dynv6.net`**，Caddy 会因 `ambiguous site definition` 拒绝）：
  - `taskmaster.eating-shits.dynv6.net` → `http://127.0.0.1:18081`（网关，负责登录页静态资源与 `/v1` 令牌校验）。按 `@localClient remote_ip`（与 `@pidLocalAllowed` 同一组内网白名单）互斥分流：`header_up X-Taskmaster-Access-Mode local` 或 `public` 覆盖后传给网关，供 `/api/auth-config` 和仅内网可用的 `POST /api/register-local` 判定本机来源。
  - `pocketid.eating-shits.dynv6.net` → `http://127.0.0.1:14111`（Pocket ID），注册相关路径（`/signup*`、`/st/*`、`/settings/account`、`/api/webauthn/register*`、`/api/webauthn/reauthenticate`、`/api/webauthn/credentials*`、`/api/signup*`）及管理后台（`/settings/admin*`、`/api/admin*`）受与 `/auth/admin` 相同的 `remote_ip` 内网白名单保护，公网返回 `404`；登录路径公网开放。详见 `docs/POCKET_ID.md` §2.1 与 §6。
- nftables **不需要改动**（公网只访问 Caddy 已在监听的 80/443，Pocket ID 和网关只监听 `127.0.0.1`）。
- 一旦上述一次性目录与 `import` 行就位，后续 `fatty` **无需 root** 就能改 `.caddy` 并用 `reload-caddy-import.sh`（admin API `127.0.0.1:2019` `/adapt`+`/load`，自动备份旧 JSON 配置）重载；回滚用 `rollback-caddy-pocketid.sh`（把 `taskmaster.caddy` 改名移出 `*.caddy` 通配再重载，主 Caddyfile 完全不动；通配匹配 0 个文件是合法的）。
- **当前已正式上线生效**：两个子域名的 CNAME 已通过 dynv6 v2 API 建好（均指向 `eating-shits.dynv6.net`），主 `Caddyfile` 第 39 行已有 `import /data/taskmaster-caddy/*.caddy`（原内容除多一个空行外字节不变，改前备份在 `~/data/taskmaster/backups/20270102-133400-before-caddy-import/`）。两个新域名均已拿到真实 Let's Encrypt 证书。Pocket ID `APP_URL` 已切为 `https://pocketid.eating-shits.dynv6.net`，Taskmaster 公网入口为 `https://taskmaster.eating-shits.dynv6.net/`。已实测普通用户 `fatty` 执行 `reload-caddy-import.sh` 和 `rollback-caddy-pocketid.sh` 回滚/恢复成功且 Memos 全程 200。注意 `@pidLocalAllowed` 在 `/auth/admin` 网段基础上额外加了当前家庭 IPv6 前缀 `2408:8248:607:9760::/64`，否则家用 IPv6 访问注册页会被误拦成 404。

### 2.3 Pocket ID 与 passkey（替代旧的 Bearer token + 二维码配对）

- 用户在网页点击「使用 Pocket ID 登录」，浏览器走 OIDC Authorization Code + PKCE（Public 客户端，无 secret）；`web/login-flow.js`（由 `web/app.js` 调用）处理回调换票、refresh token 轮换和登录/注册跳转。
- 登录页与登录后顶栏显示 `本地访问 · Local` / `公网访问 · Public` 徽标（来自 `/api/auth-config` 的 `accessMode`）。仅当内网且网关持有 Pocket ID `STATIC_API_KEY`（默认自动读同目录 `pocket-id/pocket-id.env`，也可用 `POCKET_ID_API_KEY` 覆盖，仅服务端使用）时，`allowRegistration` 为 `true` 并显示琥珀色虚线边框的「注册 Passkey（仅本地 Local）」按钮；公网隐藏且服务端 `POST /api/register-local` 返回 404。点击后为 `POCKET_ID_REGISTER_USERNAME`（默认 `master`）铸造 30 分钟一次性登录链接 `/lc/<token>?redirect=/signup/add-passkey`，在内网完成绑定后回主页登录；`allowUserSignups` 仍为 `disabled`。
- 网页持有 Pocket ID access token 调网关 `/v1/*`；网关在服务端用 JWKS 验签后注入 `LMSTUDIO_API_KEY` 转发给 LM Studio。浏览器和 git 中都没有 `LMSTUDIO_API_KEY`。
- 旧 `pair.mjs` / `qr.mjs` 与 `~/data/taskmaster/token` 静态令牌流程已被替代，不再由部署脚本生成。
- 重新部署代码（Docker Compose 模式，仓库已就绪；cuteboi 现场迁移需先让 `fatty` 有 Docker 权限：`sudo usermod -aG docker fatty` 后重开 SSH，或用 `sudo` 执行 docker 命令）：

```bash
# 从 Windows 先通过 SSH（端口 222）同步 web/、server/、scripts/、docker-compose.yml、Dockerfile、.dockerignore 到 ~/data/taskmaster/
# （不要覆盖远端生产 .env 和 pocket-id/ 数据目录）
cd ~/data/taskmaster && bash scripts/deploy-compose.sh
# 若 caddy/taskmaster.caddy 有改动（例如 header_up 访问模式头），必须再热重载 Caddy：
bash ~/data/taskmaster/scripts/reload-caddy-import.sh
```

`deploy-compose.sh` 会先拉取 Pocket ID 镜像并构建网关镜像（失败不影响旧服务），再停旧 PID 进程、备份 `db/`/`uploads/`/`pocket-id.env`/`.env` 到 `backups/<timestamp>-pre-docker/`、确认 14111/18081 端口空闲后 `docker compose up -d` 并做回环健康检查。详见 `docs/POCKET_ID.md` §4.1。

- 服务管理与回滚：

```bash
# Compose 模式（未入 docker 组时加 sudo）
cd ~/data/taskmaster
docker compose ps / logs --tail=100 / restart all

# 回滚到宿主二进制（docker compose down 保留数据，再启动旧用户态进程；切勿同时运行两边）
bash ~/data/taskmaster/scripts/rollback-docker.sh

# 旧 PID 模式（仅未迁移或回滚后使用）
bash ~/data/taskmaster/scripts/pocketid-user-service.sh status
bash ~/data/taskmaster/scripts/deploy-cuteboi.sh   # 检测到 Compose 容器在跑时会跳过 PID 重启
```

### 2.4 LM Studio 常用命令（Windows）

- LM Studio 安装目录：`D://AI//LM Studio`（`lms` 在 PATH 中，也可直接调 `D://AI//LM Studio\resources\app\.webpack\lms.exe`）；模型目录 `D://AI//models`。

```powershell
lms server status
lms ps
lms load huihui-granite-4.0-h-tiny-abliterated-i1 --identifier granite-tiny -y
```

### 2.5 验证方式

- 用户态健康检查：`curl -sS http://127.0.0.1:18081/healthz`（网关）、`curl -sS http://127.0.0.1:14111/healthz`（Pocket ID）。
- 未带 token 请求 `http://127.0.0.1:18081/v1/models` 必须返回 `401`（网关直接拦截，不打到 LM Studio）。
- 通过 SSH 本地转发（`-L 127.0.0.1:14111:... -L 127.0.0.1:18081:...`）在浏览器打开 `http://localhost:18081/` 登录使用（详见 `docs/POCKET_ID.md` §5）。
- 自动化测试：`node scripts/test_jwt_verifier.mjs && node scripts/test_web_auth.mjs && node scripts/test_gateway.mjs && node scripts/test_access_ui.mjs && node scripts/test_app_boot.mjs`，以及真实 passkey 浏览器 E2E `node scripts/e2e_pocketid_chrome.mjs`（运行与结果见 `docs/POCKET_ID.md` §8）。

### 2.6 CrowdSec 与 401 的关系（容易踩坑）

- Caddy 日志中的大量 `401` 会被 CrowdSec `LePresidente/http-generic-401-bf` 解析，短时间多次触发对来源 IP 约 4 小时的**全端口封禁**。
- 新网页在**未登录状态完全不发送任何 `/v1/*` 请求**（状态栏显示「未登录」，E2E 已验证请求数为 0）；token 过期先自动刷新，失败才提示重新登录。「测试连接」按钮也有冷却时间。
- 不要在脚本里循环探测 `/taskmaster/v1/*` 的无 token 响应。

## 3. cuteboi 主机情况

### 3.1 系统与磁盘

- 系统：Debian 13（trixie），主机名 `cuteboi`，用户 `fatty`（sudo 组）。
- `/dev/sda1` ext4 → `/`（系统盘约 19G 可用，避免往 `/home` 塞大文件）。
- `/dev/sdb1` btrfs → `/mnt/data`（数据盘，挂载选项 `noatime,compress=zstd:1,nodiscard,nofail,x-systemd.device-timeout=10`；已启用 zstd:1 透明压缩，未建子卷/未启用快照，TRIM 走 `fstrim.timer`）。
- 注意：服务实际目录都在 `/home/fatty/data/...`；全局维护文档中部分旧章节仍写 `/mnt/data`，是迁移前路径，已不适用。迁移备份 `/home/fatty/data-migration.tar` 还在（确认无误后可删）。

### 3.2 网络、域名、防火墙

- 域名：`eating-shits.dynv6.net`（dynv6 DDNS，由 `~/data/ddns-go` 容器维护）。只有 AAAA 记录，无 IPv4 A 记录；纯 IPv4 网络无法直接访问。ISP 重新分配 IPv6 前缀后需同步修改 `/etc/nftables.conf` 与 `~/data/caddy/Caddyfile` 里的前缀。
- 公网 HTTPS 443/80 由 Caddy 提供（Let's Encrypt，HTTP-01 经 IPv6）。
- SSH：端口 222（`/etc/ssh/sshd_config.d/port.conf`）；公网 TCP 222 已于 2027-01-02 对 Taskmaster 反向隧道放行（见 `.bak.taskmaster.*` 备份与 `/etc/nftables.conf`）。sshd 目前仍允许密码认证，建议改为仅公钥。
- `~/.ssh/config`（Windows 侧）里 `cuteboi` 主机别名指向 Tailscale MagicDNS `cuteboi.anoa-ule.ts.net`；Taskmaster 不使用 Tailscale，直接走公网域名。
- 防火墙：`/etc/nftables.conf`，表 `inet hostfw`，input 默认 `drop`；放行 LAN `192.168.1.0/24`、Tailscale/ZeroTier 接口、loopback、ICMP/ICMPv6、DHCP、mDNS；公网放行 TCP 80/443、UDP 443、TCP 222、RustDesk TCP 21115-21117 / UDP 21116、Tailscale UDP 41641、ZeroTier UDP 9993；禁公网访问 ddns-go 9876。日志前缀 `FW-DROP-IN`（限速）。修改后 `sudo nft -f /etc/nftables.conf`；应急回滚 `sudo nft delete table inet hostfw`。
- `/auth/admin`（Memos）：Caddy 仅允许 loopback、`10.0.0.0/8`、`172.16.0.0/12`、`192.168.0.0/16`、`100.64.0.0/10`、`fe80::/10`、`fd7a:115c:a1e0::/48` 以及配置中的局域网 IPv6 前缀访问，其余返回 404（伪装不存在）。

### 3.3 Docker 容器（`~/data` 下）

| 容器 | 目录 | 网络 | 说明 |
|------|------|------|------|
| `caddy` | `~/data/caddy` | host | Caddy 2，反向代理 + HTTPS，监听 80/443；配置 `Caddyfile`，数据挂载 `./data:/data`，日志挂载 `/dev/shm/caddy:/var/log/caddy` |
| `memos` | `~/data/memos` | host | Memos 便签应用，监听 127.0.0.1:5230；当前 26.11.3（`neosmemo/memos:stable`） |
| `hbbs` | `~/data/rustdesk` | host | RustDesk ID/rendezvous server（`rustdesk/rustdesk-server:latest`） |
| `hbbr` | `~/data/rustdesk` | host | RustDesk relay server |
| `ddns-go` | `~/data/ddns-go` | host | ddns-go，维护 dynv6 AAAA；管理面板 9876 仅内网/Tailscale |
| `pocket-id` | `~/data/taskmaster`（仓库 `docker-compose.yml`） | host | `ghcr.io/pocket-id/pocket-id:v3`，`user: "1000:1000"`，`./pocket-id:/pocket-id-data`，`127.0.0.1:14111`（Compose 迁移后启用） |
| `taskmaster-gateway` | `~/data/taskmaster`（根 `Dockerfile` 构建） | host | ECR `node:22-slim` + `libnss-mdns` + Avahi socket，uid 1000，`127.0.0.1:18081`（cuteboi 已上线） |

> Docker 命令需要 docker 组或 sudo（截至文档更新时 `fatty` 不在 docker 组，迁移 Compose 前先 `sudo usermod -aG docker fatty` 并重开 SSH，或临时用 sudo）。各服务用各自目录下的 `docker-compose.yml` 管理。

### 3.4 `/home/fatty/data` 目录清单

```text
/home/fatty/data/
├── MAINTENANCE.md              # 全局主机维护说明（root 所有；含主机/磁盘/服务/防火墙/CrowdSec/升级记录）
├── caddy/                      # Caddy 容器目录
│   ├── Caddyfile               # 路由 + Taskmaster 块 + JSON 日志 + 安全头
│   ├── Caddyfile.bak*          # 历史备份
│   ├── docker-compose.yml      # caddy:2, host network, ./data:/data, ./config:/config, /dev/shm/caddy:...
│   ├── config/                 # Caddy 配置持久化
│   ├── data/                   # 证书/ACME 数据；data/taskmaster/ 为 Taskmaster 静态文件托管目录
│   └── README.md
├── ddns-go/
│   ├── docker-compose.yml
│   ├── config/.ddns_go_config.yaml   # 含 DDNS 凭证，0600，不要外传
│   └── README
├── memos/
│   ├── docker-compose.yml
│   ├── data/                   # Memos SQLite 数据（属主 10001:10001）
│   ├── backup-data.sh          # 备份脚本（软链接到 /usr/local/sbin/backup-data.sh）
│   ├── backup-data.service     # systemd 服务（/etc/systemd/system/ 下为软链接）
│   └── backup-data.timer       # 每天 03:00 左右触发；备份前短暂停 memos
├── null_nuke/
│   ├── null_nuke.py            # 无线/设备相关脚本
│   ├── launch.sh / check.sh    # 启动/检查脚本（~/c、~/l 软链接指向这里）
│   ├── 312.list / ocmac.list   # 数据列表
│   └── .git                    # 独立 git 仓库
├── rustdesk/
│   ├── docker-compose.yml      # hbbs/hbbr
│   └── data/
│       ├── db_v2.sqlite3*      # RustDesk 数据库
│       ├── id_ed25519          # 服务器私钥，0600，不要外传
│       └── id_ed25519.pub      # 服务器公钥
├── taskmaster/                 # Taskmaster 安装目录（见第 2 节）
│   ├── web/
│   ├── scripts/
│   ├── token                   # 0600
│   ├── pairing.svg             # 0600
│   └── MAINTENANCE.md
└── thanox                      # 单文件（4346 字节，Android Thanox 相关备忘/数据）
```

另有 `~/.ssh`、`~/.config/rclone` 等用户配置；`/home/fatty/taskmaster-web` 是旧版 Taskmaster 临时暂存目录，已由 `~/data/taskmaster` 取代。

### 3.5 备份

- 真身脚本/unit 在 `~/data/memos/backup-data.sh`、`backup-data.service`、`backup-data.timer`；系统路径 `/usr/local/sbin/backup-data.sh`、`/etc/systemd/system/backup-data.service|.timer` 是指向它们的软链接。
- 流程：备份前短暂停 `memos` 保证 SQLite 一致，完成后重启；`rclone sync /home/fatty/data` 到两个云端，不做本地快照。
- 云端：OneDrive `onedrive_cuteboi_backup:cuteboi-backup`（直连）和 Google Drive `gdrive:cuteboi-backup`（走本机代理 `127.0.0.1:2080`，脚本用 `http_proxy`/`https_proxy` 环境变量）。
- 远端列表：`/etc/backup-data.remotes`（每行一个 `remote:path`）。
- rclone：`/usr/local/bin/rclone` v1.76.1（覆盖系统旧包 1.60.1）；root 配置 `/root/.config/rclone/rclone.conf`（600，含 tokens）；`fatty` 的 `~/.config/rclone/rclone.conf` 只有 OneDrive。
- Google OAuth：自建 Desktop 客户端（GCP 项目 `cuteboi-memos`，Account B 名下；OAuth client JSON 在 Windows `D:\Documents\_Token\secret\`，凭证不要外传）；OAuth 应用必须保持 Production，Testing 模式 refresh token 7 天过期。
- 常用：`sudo systemctl start backup-data.service`；`sudo journalctl -u backup-data.service --since "-1 day"`；`sudo rclone lsd onedrive_cuteboi_backup:cuteboi-backup`；gdrive 检查需带代理 `sudo env http_proxy=http://127.0.0.1:2080 https_proxy=http://127.0.0.1:2080 rclone lsd gdrive:cuteboi-backup`。

### 3.6 其他运行中的系统服务

- `crowdsec.service`、`crowdsec-firewall-bouncer.service`
- `docker.service`、`containerd.service`
- `xray.service`：本机代理 `127.0.0.1:2080`（HTTP + SOCKS5 mixed），供 CrowdSec 访问 Hub/CAPI 及 gdrive 备份使用；Xray 路由规则 geoip:cn/geosite:cn 直连。
- `tailscaled.service`、`zerotier-one.service`：内网/远程管理 VPN（Taskmaster 流量不使用 Tailscale）。
- `xrdp.service`、`xrdp-sesman.service`：远程桌面。
- 常规定时器：`backup-data.timer`（每日约 03:00）、`crowdsec-hubupdate.timer`、`apt-daily*.timer`、`fstrim.timer`、`logrotate.timer`、`dpkg-db-backup.timer` 等。

### 3.7 CrowdSec（IDS / 封禁）

- 版本：`crowdsec` 1.8.2 + `crowdsec-firewall-bouncer-nftables` 0.0.38。
- Collections：`crowdsecurity/sshd`、`crowdsecurity/caddy`、`crowdsecurity/linux`、`crowdsecurity/base-http-scenarios`、`crowdsecurity/http-cve`、`crowdsecurity/whitelist-good-actors`。
- 数据源：
  - SSH：journald（`/etc/crowdsec/acquis.d/setup.sshd.yaml`，过滤 `_SYSTEMD_UNIT=ssh.service`；Debian 13 的 sshd-session 日志也能被捕获）。
  - Caddy：`/etc/crowdsec/acquis.d/caddy.yaml`，读取 `/dev/shm/caddy/access.log`，label `type: caddy`。
  - 系统日志：`/etc/crowdsec/acquis.d/setup.linux.yaml`。
- Caddy 日志格式**必须是 JSON**（`~/data/caddy/Caddyfile` 的 `log` 块，输出到 `/var/log/caddy/access.log` → 宿主 `/dev/shm/caddy/access.log`，10MiB 轮转、保留 2 个）。改回 console 会导致 CrowdSec 静默失效；重启后 `/dev/shm/caddy` 被清空，Docker 会重建，CrowdSec 自动重新跟踪，无需手动干预。
- Bouncer 在 nftables 中维护独立表 `ip crowdsec` / `ip6 crowdsec6`，优先级 -10，挂 input/forward，对所有端口前置封禁。
- 代理：`/etc/systemd/system/crowdsec.service.d/proxy.conf` 使用 `http://127.0.0.1:2080`，并设置严格 NO_PROXY 确保本地 LAPI `127.0.0.1:8080` 不走代理。
- 运维命令：

```bash
sudo journalctl -fu crowdsec
sudo cscli metrics
sudo cscli decisions list
sudo cscli decisions add --ip 1.2.3.4 --reason "manual ban"
sudo cscli decisions delete --ip 1.2.3.4
sudo cscli capi status
sudo cscli bouncers list
sudo systemctl restart crowdsec && sudo systemctl restart crowdsec-firewall-bouncer
sudo nft list table ip crowdsec | grep -c timeout
```

- 临时停用（调试防火墙时先停 bouncer 再停主程序；停止 bouncer 会移除两张 crowdsec 表）：

```bash
sudo systemctl stop crowdsec-firewall-bouncer
sudo systemctl stop crowdsec
```

- 已知问题：`LePresidente/http-generic-401-bf` 会把 Memos `RefreshToken` 连续 401 误判为爆破并封自己的 IPv6（2026-12-24 已解封，尚未添加豁免/UAC 白名单）。Taskmaster 的 401 也会触发同一规则（见 2.6）。

### 3.8 Memos

- 当前版本 26.11.3（`neosmemo/memos:stable`），监听 `127.0.0.1:5230`，对外通过 Caddy `https://eating-shits.dynv6.net/`。
- 2026-12-25 从 0.31.0 升级，未改 `docker-compose.yml`，拉新镜像后重建容器，自动迁移 SQLite schema（迁移 2 项、重建 191 条 memo payload）。
- 旧的 0.31.0 镜像 tag、数据备份 tar 均已删除，**目前没有 0.31.0 本地回滚材料**（仅保留历史步骤记录）。
- 26.10.0 起 access token 绑定密码；升级后浏览器会话会重新登录；`/etc/secrets` 不再读取（本机未使用）。
- 升级后曾出现的 `backup-data.service` 云端同步失败已解决（升级 rclone 1.76.1、重建 gdrive OAuth remote 并实测两条远端成功）。

### 3.9 常用维护命令

```bash
# Caddy 配置校验与热重载（不改容器/docker-compose，不影响 Memos）
sudo docker exec caddy caddy validate --config /etc/caddy/Caddyfile
sudo docker exec caddy caddy reload --config /etc/caddy/Caddyfile

# 重新加载主机防火墙
sudo nft -f /etc/nftables.conf

# 查看容器
sudo docker ps

# 手动触发备份
sudo systemctl start backup-data.service
sudo journalctl -u backup-data.service --since "-1 day"
```

### 3.10 安全与注意事项

- 不要在仓库、脚本、文档中写死密码、Bearer token、SSH 私钥、OAuth secret、rclone token 或局域网 IP。
- `fatty` 曾使用弱密码；当前仍存在密码登录，建议更换强密码并改为 SSH 仅公钥登录（Taskmaster 的隧道依赖 Windows 侧已配置好的公钥）。
- `eating-shits.dynv6.net` 只有 AAAA 记录；无 IPv6 的纯 IPv4 网络无法访问。
- ISP 重新分配 IPv6 前缀后，需同步检查 `/etc/nftables.conf` 与 `~/data/caddy/Caddyfile` 中的局域网 IPv6 前缀规则。
- 如果合法设备被 CrowdSec 误封：`sudo cscli decisions delete --ip <IP>`；不要批量清空或改动其他 IP 的封禁决策。
- 改动挂载/服务单元后执行 `sudo systemctl daemon-reload`。
- 备份/密钥文件（`~/data/ddns-go/config/.ddns_go_config.yaml`、`~/data/rustdesk/data/id_ed25519`、`/root/.config/rclone/rclone.conf`、`~/data/taskmaster/token`、`pairing.svg`）权限敏感，禁止提交到 git 或公开转发。
