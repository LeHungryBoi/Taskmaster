# Taskmaster 环境与 Linux 主机（cuteboi）说明

> 最后更新：2027-01-02
> 本文档面向接手/协作的同事，描述 Taskmaster 当前完整环境和 cuteboi 上 `~/data` 目录的情况。内容整理自 cuteboi 的 `~/data/MAINTENANCE.md` 和当前实际部署状态。**本文档不包含任何密码、Bearer token、私钥、OAuth secret 或 rclone 凭证。**

## 1. 整体架构

```text
手机浏览器 (蜂窝数据 / 外网 IPv6)
  |  HTTPS 443
  v
https://eating-shits.dynv6.net/taskmaster/        Caddy file_server（静态网页）
https://eating-shits.dynv6.net/taskmaster/v1/*    Caddy 检查 Bearer -> 127.0.0.1:18080
                                                        |
                   SSH 反向隧道（cuteboi 127.0.0.1:18080 -> Windows 127.0.0.1:1234）
                                                        v
Windows GPU 主机：LM Studio（Granite 4.0 H Tiny，granite-tiny，仅监听 127.0.0.1:1234）
```

- **Windows GPU 主机**：运行 LM Studio，模型 `Huihui-granite-4.0-h-tiny-abliterated.i1-Q4_K_S`（API 标识 `granite-tiny`），只监听 `127.0.0.1:1234`，不开放局域网/公网监听，Windows 上也不开入站端口、不装 Tailscale/DDNS-Go。
- **cuteboi**：Debian 13（trixie）Linux 主机，主机名 `cuteboi`，用户 `fatty`（有 sudo 权限）。有公网域名 `eating-shits.dynv6.net`（只有 AAAA 记录，由本机 `ddns-go` 容器维护），公网 HTTPS 由 Caddy 终止。`/etc/ssh/sshd_config.d/port.conf` 把 SSH 改在 TCP 222。
- **Taskmaster 仓库**：`LeHungryBoi/Taskmaster`，默认分支 `main`。静态网页在 `web/`，部署/配对脚本在 `scripts/`，契约文档在 `docs/`，本说明在根目录。
- **隧道方向**：Windows 上的 `ssh.exe` 主动出站连接 `eating-shits.dynv6.net:222`，建立 `-R 127.0.0.1:18080:127.0.0.1:1234`。cuteboi 不需要解析或连接 Windows 的 IP；Windows 局域网 IP 变化不影响隧道，也不要在脚本里写死任何局域网 IP。
- **cuteboi 侧公网端口**：`/etc/nftables.conf` 的 `inet hostfw` input 链原先只对公网放行 80/443、RustDesk、VPN；2027-01-02 已增加 `tcp dport 222 accept` 供 Windows 反向隧道连接（cuteboi 的 sshd 目前仍允许密码登录，建议后续改为仅公钥认证）。

## 2. Taskmaster 在 cuteboi 上的部署

### 2.1 目录（按 `~/data/<project>/` 约定）

```text
/home/fatty/data/taskmaster/
├── web/                  # 静态网页源（规范位置）
│   ├── index.html
│   ├── styles.css
│   ├── app.js            # 仅 UI/DOM/localStorage
│   ├── llm.js            # OpenAI 兼容请求 + 工具调用循环
│   ├── tools.js          # roll_dice schema/执行、SYSTEM_PROMPT
│   └── package.json      # {"type":"module"}，供 Node 测试导入
├── scripts/
│   ├── deploy-cuteboi.sh # sudo 运行：同步 web、写 Caddyfile、重载 Caddy、写本目录 MAINTENANCE.md、生成配对二维码
│   ├── pair.mjs          # 读取 token 文件，输出终端二维码 + 可选 SVG
│   └── qr.mjs            # 零依赖 QR 编码器（byte 模式、ECC L、版本 1-5，最大 106 字节）
├── token                 # Bearer token，0600，不进 git
├── pairing.svg           # 手机配对二维码，0600（含 token）
└── MAINTENANCE.md        # 项目级维护说明（由 deploy-cuteboi.sh 生成）
```

Caddy 容器只挂载了 `~/data/caddy`，因此 `deploy-cuteboi.sh` 会把 `web/` 同步复制到 Caddy 实际托管目录：

```text
/home/fatty/data/caddy/data/taskmaster/   # 宿主机路径
/data/taskmaster                          # Caddy 容器内路径
```

### 2.2 Caddy 路由

`~/data/caddy/Caddyfile` 中由部署脚本维护 `# BEGIN TASKMASTER WEB` … `# END TASKMASTER WEB` 块：

- `redir /taskmaster /taskmaster/`
- `/taskmaster/v1/*`：`uri strip_prefix /taskmaster`，检查 `Authorization: Bearer <token>`（token 从 `~/data/taskmaster/token` 读取后写入配置）；匹配则反代到 `http://127.0.0.1:18080`（`flush_interval -1`），否则返回 **401**。
- `/taskmaster/*`：`root * /data/taskmaster` + `file_server`。
- 其余路径仍走原有 Memos 反代 `handle { reverse_proxy 127.0.0.1:5230 }`；`/auth/admin` 访问控制不变。

### 2.3 令牌与手机配对

- Bearer token 只保存在 `~/data/taskmaster/token`（0600），不在仓库、命令行参数或文档中出现。
- `node ~/data/taskmaster/scripts/pair.mjs --token-file ~/data/taskmaster/token --svg ~/data/taskmaster/pairing.svg` 生成配对二维码，内容是 `https://eating-shits.dynv6.net/taskmaster/#token=<token>`。手机扫码后网页把 token 存入 `localStorage`，并立即用 `history.replaceState` 去掉地址栏中的 fragment；fragment 不会进入 HTTP 请求或 Caddy 访问日志。
- 重新部署：`sudo bash ~/data/taskmaster/scripts/deploy-cuteboi.sh`（需在 `fatty` 会话下用 sudo 执行，以便脚本通过 `SUDO_USER` 识别 home）。
- 更换 token：删除 `~/data/taskmaster/token` 后重新部署，重新生成二维码；旧手机需重新扫码。

### 2.4 Windows 侧隧道

- 脚本：仓库 `scripts/taskmaster-tunnel.ps1`。
- 计划任务：`TaskmasterReverseTunnel`（当前用户登录时自动启动，无需管理员权限）；安装/卸载用 `-InstallStartup` / `-UninstallStartup`。
- 默认连接 `eating-shits.dynv6.net:222`（用户 `fatty`），可用 `-CuteboiHost` 覆盖。循环检测并启动 LM Studio：默认从 `$env:LMS_EXE`、`%LOCALAPPDATA%\LM Studio\...\lms.exe` 或 `D:\AI\LM Studio\resources\app\.webpack\lms.exe` 查找。
- LM Studio 实际安装：`D:\AI\LM Studio`（`lms.exe` 在 `resources\app\.webpack\`），模型目录 `D:\AI\models`。常用命令：

```powershell
& 'D:\AI\LM Studio\resources\app\.webpack\lms.exe' server status
& 'D:\AI\LM Studio\resources\app\.webpack\lms.exe' load huihui-granite-4.0-h-tiny-abliterated-i1 --context-length 8192 --gpu max --identifier granite-tiny -y
```

### 2.5 验证方式

- 静态资源：`https://eating-shits.dynv6.net/taskmaster/`、`styles.css`、`app.js`、`llm.js`、`tools.js` 均为 200。
- API：带 `Authorization: Bearer <token>` 请求 `/taskmaster/v1/models` 返回 200。
- 工具链：`node scripts/test_web_tools.mjs https://eating-shits.dynv6.net/taskmaster/v1 <token>`。
- 反向隧道：cuteboi 上 `ss -ltn | grep 18080` 有监听，`http://127.0.0.1:18080/v1/models` 返回 200。

### 2.6 CrowdSec 与 401 的关系（容易踩坑）

- 没有专门 API 对接：Caddy 对缺少或错误 Bearer 的 `/taskmaster/v1/*` 直接 `respond 401`。
- Caddy 访问日志为 JSON，写入 `/dev/shm/caddy/access.log`（宿主）/ `/var/log/caddy/access.log`（容器），挂载为 RAMDISK，重启即清空。
- CrowdSec 的 `LePresidente/http-generic-401-bf` 解析该日志，短时间内多次 401 会通过 `crowdsec-firewall-bouncer`（nftables）封来源 IP 约 4 小时、**全端口生效**。
- 因此网页在未配置 token 时不会发任何请求；设置页“测试连接”有 3 秒冷却；配对令牌走 URL fragment。
- 2027-01-02 实测 public HTTPS API 与工具调用均通过；不要用脚本反复无 token 探测。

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

> Docker 命令需要 sudo（`fatty` 不在 docker 组）。各服务用各自目录下的 `docker-compose.yml` 管理。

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
