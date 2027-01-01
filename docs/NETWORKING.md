# Networking: Direct IP, No Tailscale

How Taskmaster on an Android device reaches LM Studio on the Windows GPU box.

## Hard rules

- **Never use Tailscale** (`100.x` addresses, `*.ts.net` MagicDNS names, Tailscale VPN tunneling) for Taskmaster app-to-backend traffic.
- Prefer **direct IP connections** between hosts. The public-facing entry point when off LAN is the Linux box `cuteboi` via its URL.
- Never commit real bearer tokens to this repository. Tokens live in app Settings (Android Keystore-backed storage) and on `cuteboi`'s Caddy config only.

## Verified network facts (2027-01-01)

| Host / service | Address / fact |
|----------------|----------------|
| Windows GPU box (`LM Studio` on port `1234`) | LAN IPv4 **`192.168.1.6`** (`Ethernet 2`), global IPv6 `2408:8248:607:9760:8bd5:b2b9:a12e:b309` (plus a temporary IPv6 that rotates) |
| Linux box `cuteboi` | LAN IPv4 **`192.168.1.5`** (`enp2s0`), global IPv6 `2408:8248:607:9760:cb74:9365:7030:8c5e` |
| Same broadcast domain | Both machines sit in `192.168.1.0/24` behind the same router; verified `curl http://192.168.1.6:1234/v1/models` and full chat+tool inference from `cuteboi` succeed directly |
| Public IPv4 | Both share egress IPv4 `211.97.116.166`, **inbound IPv4 is unreachable** (ISP NAT / no port forwarding; tested ports 80, 443, 222, 21116 all time out from outside) |
| Public domain / URL | `eating-shits.dynv6.net` on `cuteboi` (dynv6 DDNS via `ddns-go` container). **AAAA record only (IPv6-only)**. Caddy (Docker container `caddy`, host network) listens on public TCP 80/443 + UDP 443 and terminates Let's Encrypt TLS. Currently proxies everything to Memos (`127.0.0.1:5230`) except `/auth/admin`. |
| cuteboi firewall (`/etc/nftables.conf`) | TCP 80/443 already open to the public internet — adding an HTTPS route in Caddy requires **no new firewall port** |
| Other services on cuteboi | RustDesk OSS `hbbs`/`hbbr` (Rust binaries, TCP 21115–21117, UDP 21116), Memos (5230), xray, ZeroTier (9993). EasyTier was installed before but **uninstalled** (`easytier.service` and binaries removed, only empty `/opt/easytier/config` remains) |

### Why not reuse the "Rust Discovery Server" on cuteboi?

The Rust program actually running on `cuteboi` that acts as a rendezvous/discovery server is **RustDesk's `hbbs`**. Its discovery/rendezvous protocol only brokers RustDesk remote-desktop sessions (with `hbbr` relaying screen traffic); it **cannot forward LM Studio's OpenAI HTTP API** or provide a general reverse HTTPS tunnel. Reusing it as Taskmaster's LLM transport is not possible.

Likewise, pure client-side NAT hole punching to the Windows GPU box's IPv4 fails because inbound IPv4 to the home connection is blocked upstream. The clean direct-IP path is Caddy on `cuteboi` reverse-proxying over the LAN straight to `192.168.1.6:1234`.

## Connection profiles in the app

Settings exposes a backend profile selector (or editable Base URL + optional Bearer token):

1. **LAN Direct (home Wi-Fi, default at home)**
   - Base URL: `http://192.168.1.6:1234/v1`
   - Pure IP direct from phone to Windows. No cuteboi hop, no Tailscale, no TLS needed on a trusted LAN.
   - Android requirement: targetSdk 28+ blocks cleartext HTTP by default. Use a `network_security_config.xml` that permits cleartext **only** for `192.168.1.6` (or make LAN URL configurable with per-host cleartext opt-in); do not set global `usesCleartextTraffic="true"` for release builds.

2. **Remote via cuteboi HTTPS (cellular / outside home)**
   - Base URL: `https://eating-shits.dynv6.net/taskmaster/v1`
   - Phone → cuteboi over public HTTPS (`eating-shits.dynv6.net`, IPv6/AAAA only — see caveat below for IPv4-only clients) → Caddy reverse-proxies over LAN via **direct IPv4** `http://192.168.1.6:1234`.
   - Auth: LM Studio itself has **no built-in API key auth** on `/v1/chat/completions`. Caddy must reject requests lacking the expected `Authorization: Bearer <token>` header before proxying, so exposing port 443 does not let strangers burn the user's GPU.

### Caveat: AAAA-only domain and IPv4-only clients

Because `eating-shits.dynv6.net` only has an AAAA record, clients on IPv4-only networks cannot reach it by domain name. China mainland 4G/5G networks provide IPv6, so phones on cellular generally work; for guaranteed IPv4-only reachability in the future, either add a proxied DNS record on a dual-stack domain or a small dual-stack VPS relay. Do not silently fall back to Tailscale.

### Caddy configuration to add on cuteboi (requires user `sudo`)

`/home/fatty/data/caddy/Caddyfile` inside `/home/fatty/data/caddy` (mounted at `/etc/caddy/Caddyfile` in the `caddy` container). Add a `handle_path /taskmaster/*` block **before** the catch-all `handle` so path prefix `/taskmaster` is stripped and `https://eating-shits.dynv6.net/taskmaster/v1/chat/completions` becomes `/v1/chat/completions` at LM Studio:

```caddyfile
eating-shits.dynv6.net {
  encode gzip

  handle_path /taskmaster/* {
    @authorized header Authorization "Bearer REPLACE_WITH_LONG_RANDOM_TOKEN"
    handle @authorized {
      reverse_proxy http://192.168.1.6:1234 {
        flush_interval -1
      }
    }
    handle {
      respond 401
    }
  }

  # keep existing @adminPath block and catch-all handle below unchanged
```

`flush_interval -1` disables response buffering so LLM streaming (`stream: true`, SSE) flushes immediately.

Apply on cuteboi (needs `fatty` password for `sudo`, which an unattended agent does not have):

```bash
# edit /home/fatty/data/caddy/Caddyfile first (or use sudo tee)
sudo docker exec caddy caddy validate --config /etc/caddy/Caddyfile
sudo docker exec caddy caddy reload --config /etc/caddy/Caddyfile
```

Then verify from outside LAN (or from a phone with Wi-Fi off):

```bash
TASKMASTER_API_KEY=<token> python3 scripts/verify_dice_tools.py https://eating-shits.dynv6.net/taskmaster
```
