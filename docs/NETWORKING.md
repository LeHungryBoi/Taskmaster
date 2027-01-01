# Networking: External Access via Outbound Reverse Tunnel (No Tailscale, No Windows DDNS)

How Taskmaster on an Android phone (mobile data / outside the house) reaches LM Studio on the Windows GPU box through `cuteboi`.

## Hard rules (user-mandated)

- **No Tailscale** anywhere in Taskmaster traffic (`*.ts.net`, `100.x`, Tailscale VPN).
- **Do NOT install or configure DDNS-Go on the Windows machine.**
- **Do NOT open public inbound ports on the Windows machine.** Do not rely on Windows Firewall to expose port 1234 to the internet.
- Must work **from outside** (phone on cellular data), served from `cuteboi`'s public URL.

## Why RustDesk already works from cellular (and the pattern Taskmaster copies)

Verified on both machines:

- Windows RustDesk config (`RustDesk2.toml`) sets `rendezvous_server = 'eating-shits.dynv6.net:21116'` and `relay-server = 'eating-shits.dynv6.net'`.
- `cuteboi` runs `ddns-go` in Docker, which keeps `eating-shits.dynv6.net` updated to `cuteboi`'s current global IPv6 (AAAA record only, **no A/IPv4 record**). ISP IPv6 prefixes on this connection change over time; `ddns-go` on `cuteboi` absorbs that.
- The Windows RustDesk client **initiates outbound connections** to `cuteboi`. Nothing on the public internet has to open a new inbound connection to Windows. That is why the phone can remote-desktop Windows over mobile data.

## Taskmaster architecture (same outbound principle, plain OpenSSH + Caddy)

```text
Phone browser (cellular, IPv6)
  |  HTTPS (public 443 on cuteboi, already open & TLS-terminated by Caddy)
  v
https://eating-shits.dynv6.net/taskmaster/        -> Caddy file_server (static web page, /data/taskmaster)
https://eating-shits.dynv6.net/taskmaster/v1/*    -> Caddy checks Bearer token -> http://127.0.0.1:18080
                                                                       |
            (SSH reverse tunnel over cuteboi loopback 127.0.0.1:18080)  |
                                                                       v
Windows OpenSSH client --(outbound TCP to cuteboi 192.168.1.5:222)--> 127.0.0.1:1234 (LM Studio on Windows)
```

### Verified facts

- `cuteboi` LAN IPv4 is **`192.168.1.5`** (SSH TCP 222), Windows LAN IPv4 is `192.168.1.6` — both on the same `192.168.1.0/24` LAN. SSH to `192.168.1.5` works without Tailscale and with non-interactive key auth (`BatchMode=yes`).
- From Windows, TCP 222 to `cuteboi`'s global IPv6 `2408:8248:607:9760:...` times out because cuteboi's `nftables` does not expose TCP 222 on public IPv6 (only 80/443 + RustDesk ports are open publicly). That does **not** block the design: the reverse SSH tunnel goes from Windows to `192.168.1.5:222` on the LAN (pure IP direct, no Tailscale), while phone → cuteboi traffic arrives over public IPv6 443.
- `https://eating-shits.dynv6.net` over IPv6 443 from Windows returns `HTTP/1.1 200 OK` without proxy.
- LM Studio on Windows is bound strictly to **`127.0.0.1:1234`** (`lms server start --port 1234 --bind 127.0.0.1`). It is not listening on LAN or public interfaces at all.
- Reverse tunnel mapping `cuteboi` `127.0.0.1:18080` → Windows `127.0.0.1:1234` is **verified end-to-end**: `GET /v1/models` and `POST /v1/chat/completions` both succeeded from `cuteboi` through the tunnel.
- Caddy runs as Docker container `caddy` with `network_mode: host` and volumes `./Caddyfile:/etc/caddy/Caddyfile:ro` and `./data:/data`. Therefore:
  - `127.0.0.1:18080` inside Caddy is `cuteboi`'s loopback (where the SSH `-R` forward listens).
  - Static files placed in `/home/fatty/data/caddy/data/taskmaster` on the host appear at `/data/taskmaster` inside the Caddy container **with zero docker-compose changes and zero container restart**.

### Caddy routing block (installed by `scripts/deploy-cuteboi.sh`)

- `redir /taskmaster /taskmaster/` so relative asset paths resolve cleanly.
- `handle /taskmaster/v1/*`: `uri strip_prefix /taskmaster` (strips ONLY `/taskmaster`, keeping `/v1/chat/completions`), requires `Authorization: Bearer <token>`, `reverse_proxy http://127.0.0.1:18080` with `flush_interval -1` (supports SSE streaming if enabled later).
- `handle_path /taskmaster/*`: `root * /data/taskmaster` + `file_server` for `index.html`, `app.js`, etc.
- Existing Memos route (`handle { reverse_proxy 127.0.0.1:5230 }`) and `/auth/admin` ACL remain untouched below the Taskmaster blocks.

### Windows tunnel persistence

`scripts/taskmaster-tunnel.ps1` runs an infinite reconnect loop around Windows built-in `ssh.exe` (`-N -T -R 127.0.0.1:18080:127.0.0.1:1234 -p 222 ... fatty@192.168.1.5`, keepalives every 25s, `ExitOnForwardFailure=yes`) and restarts LM Studio on `127.0.0.1` if not listening.

It is registered as current-user logon Scheduled Task **`TaskmasterReverseTunnel`** (no admin needed, independent of any agent shell). Remove with `powershell -File scripts/taskmaster-tunnel.ps1 -UninstallStartup`.

## Caveat: IPv6-only public domain

`eating-shits.dynv6.net` has only an AAAA record. Phones on China mainland 4G/5G have IPv6 (and the user already accesses `eating-shits.dynv6.net` over mobile data). A purely IPv4-only network without IPv6 cannot open that domain directly — if that ever becomes a requirement, add a dual-stack domain on cuteboi or a small dual-stack relay in front, never Tailscale.

Note on earlier IPv4 test: testing `211.97.116.166` from inside the same home LAN is inconclusive because many routers do not support NAT hairpin. External IPv6 + cuteboi DDNS is the verified path used here.

## CrowdSec `401` brute-force ban interaction (important)

`cuteboi` runs **CrowdSec** with `crowdsec-firewall-bouncer` (`nftables` drop sets). Its `LePresidente/http-generic-401-bf` scenario bans a source IP for **4 hours across all protocols** after a burst of ~6 HTTP `401` responses from that IP on Caddy. This was observed directly on 2027-01-02: repeated unauthenticated probes from Windows' IPv6 caused CrowdSec to ban `2408:8248:607:9760:8bd5:b2b9:a12e:b309`, which made both HTTPS 443 and ICMPv6 to `cuteboi` time out while LAN IPv4 kept working.

Mitigations implemented:
- Web UI (`web/app.js`) **never calls `/models` or `/chat/completions` without a token**: when no token is configured, the status pill shows `未设置令牌` and makes zero network requests.
- Settings "测试连接" button is rate-limited client-side (3s cooldown) and warns against repeated retries.
- First-load token sharing uses URL fragment `#token=` so tokens never enter Caddy access logs.
- Other pre-existing CrowdSec bans on random internet IPs were left untouched. If a legitimate device gets banned by accident, unban only that IP on cuteboi with `sudo cscli decisions delete --ip <IP>`.
