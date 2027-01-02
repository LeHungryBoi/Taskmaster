# Networking: cuteboi ↔ Windows LM Studio & Public Access

How Taskmaster's browser client reaches Pocket ID and LM Studio. Current design (Pocket ID era) uses **LAN mDNS discovery (`8G.local`) + server-side gateway**; the old SSH reverse tunnel remains documented below as an optional fallback.

## Hard rules (user-mandated)

- **No Tailscale** anywhere in Taskmaster traffic (`*.ts.net`, `100.x`, Tailscale VPN).
- **Do NOT install or configure DDNS-Go on the Windows machine.**
- Do not rely on Windows mDNS resolution of `cuteboi.local` — cuteboi → Windows direction uses `8G.local` from Linux (verified working), which is reliable.
- Keep user data and service state on cuteboi inside `~/data/taskmaster/` unless explicitly authorized.

## Current active path (Pocket ID + gateway + LAN mDNS)

```text
Browser
  | HTTPS (public) or SSH port-forward (loopback test)
  v
Caddy (taskmaster.eating-shits.dynv6.net) -- sets X-Taskmaster-Access-Mode local|public from remote_ip ACL
  v
Taskmaster gateway (server/index.js on cuteboi in taskmaster-gateway container with network_mode: host, 127.0.0.1:18081)
  | 1. Verifies Pocket ID access token (JWT) against Pocket ID JWKS (POCKET_ID_INTERNAL_URL=http://127.0.0.1:14111)
  | 2. Adds Authorization: Bearer ${LMSTUDIO_API_KEY} from ~/data/taskmaster/.env (ro bind mount /app/.env)
  v
http://8G.local:1234/v1   <-- mDNS A record resolution to Windows LAN IPv4 (currently 192.168.1.6)
  v
LM Studio on Windows GPU box (bound 0.0.0.0:1234, API key required; model granite-tiny)
```

### Verified facts (checked on live machines)

- **Pocket ID on cuteboi:** `avahi-daemon` (0.8) is active, `libnss-mdns` installed, `/etc/nsswitch.conf` has `hosts: files mdns4_minimal [NOTFOUND=return] dns`. `getent ahostsv4 8G.local` returns `192.168.1.6`.
- **mDNS inside the gateway container:** `node:22-slim` does not ship `libnss-mdns` and containers do not inherit the host's `/etc/nsswitch.conf`; the root `Dockerfile` therefore installs `libnss-mdns` (Debian postinst adds `mdns4_minimal` to nsswitch). With `network_mode: host`, `mdns4_minimal` resolves `8G.local` via direct multicast DNS on the host network even when `/run/avahi-daemon` is not bind-mounted into the container. Gateway container also uses `POCKET_ID_INTERNAL_URL=http://127.0.0.1:14111` to reach host-network Pocket ID over loopback (avoiding NAT hairpin and preserving `iss` validation against `POCKET_ID_ISSUER`).
- **Direct LAN API call from cuteboi:** `curl http://8G.local:1234/v1/models` with `Authorization: Bearer $LMSTUDIO_API_KEY` returns **HTTP 200**; without key returns **401** on Windows.
- **LM Studio config on Windows:** `~/.lmstudio/.internal/http-server-config.json` has `networkInterface: "0.0.0.0"`, `port: 1234`, `autoStartOnLaunch: true`. LM Studio listens on `0.0.0.0:1234`.
- **Windows Firewall for LM Studio:** existing `LM Studio` inbound allow rules exist for `lm studio.exe` (TCP/UDP, Profile `Private, Public`, currently no RemoteAddress restriction). Public internet hosts cannot reach Windows directly through the router/NAT, but tightening the rule to Private profile + source `192.168.1.0/24` is recommended when convenient (requires admin PowerShell; not changed tonight).

### Why mDNS `8G.local` instead of static IP or reverse tunnel?

- Windows DHCP IPv4 may change; `8G.local` follows automatically without touching router DHCP settings, router passwords, or Tailscale.
- Uses standard multicast DNS already supported by Windows 11 and already configured on cuteboi.

## Legacy / optional fallback: outbound SSH reverse tunnel

- Scripts: `scripts/taskmaster-tunnel.ps1` (Windows) and old Caddy block pattern (`-R 127.0.0.1:18080:127.0.0.1:1234` to `eating-shits.dynv6.net:222`).
- **Current state:** NOT active — nothing listens on cuteboi's `127.0.0.1:18080`, and Scheduled Task `TaskmasterReverseTunnel` is not registered on Windows (removed by user).
- If ever needed as a fallback when away from the LAN: run `powershell -ExecutionPolicy Bypass -File scripts\taskmaster-tunnel.ps1 -InstallStartup` on Windows and point gateway `LMSTUDIO_BASE_URL` to `http://127.0.0.1:18080/v1` in `.env` (`LMSTUDIO_API_KEY` is still sent by gateway and validated by LM Studio).

## Public domain, DNS & HTTPS on cuteboi

- Public domain: `eating-shits.dynv6.net` — registered free at **dynv6.com**, AAAA-only, maintained by `ddns-go` Docker container (`~/data/ddns-go`) on cuteboi.
- `ddns-go` keeps the root zone `eating-shits.dynv6.net` updated; additional subdomains (like `pocketid.eating-shits.dynv6.net` for Pocket ID, since Pocket ID `APP_URL` cannot contain a path) can be added in dynv6 panel under **Records → Add Record** (CNAME to `eating-shits.dynv6.net` follows prefix updates automatically).
- System Caddy runs as Docker container `caddy` with `network_mode: host`, mounting `~/data/caddy/Caddyfile` (container path `/etc/caddy/Caddyfile`, read-only) and `./data:/data`. Active Caddyfile currently contains **only Memos** (`reverse_proxy 127.0.0.1:5230` plus `/auth/admin` ACL) — untouched by tonight's Pocket ID work.
- Taskmaster and Pocket ID are exposed via a standalone file `caddy/taskmaster.caddy` (`taskmaster.eating-shits.dynv6.net` → gateway `18081`, `pocketid.eating-shits.dynv6.net` → Pocket ID `14111` with LAN-only registration ACL), imported by one top-level line `import /data/taskmaster-caddy/*.caddy` in main Caddyfile — never editing Memos routes, never changing docker-compose mounts, never touching nftables, never restarting the Caddy container. Full steps in `docs/POCKET_ID.md` §6. On `taskmaster.*`, Caddy also matches `@localClient remote_ip` (identical CIDRs to Pocket ID's `@pidLocalAllowed`) and proxies with `X-Taskmaster-Access-Mode: local` or `public` so the gateway's `/api/auth-config` and local-only `/api/register-local` can tell LAN from public clients without trusting client-spoofed headers.

## CrowdSec `401` brute-force ban interaction (important)

`cuteboi` runs **CrowdSec** with `crowdsec-firewall-bouncer` (`nftables` drop sets). Scenario `LePresidente/http-generic-401-bf` bans a source IP for **4 hours across all protocols** after a burst of HTTP `401` responses in Caddy's JSON access log.

- Taskmaster's web UI **never calls `/v1/*` without a Pocket ID session token** (verified by E2E network-event assertion). Status pill shows `未登录` and login banner is shown instead.
- On expired tokens, `app.js` uses the refresh token first, then retries at most once on `401`, and never loops.
- Do not run scripts that repeatedly hit `/v1/*` without a valid Pocket ID token; such probes through Caddy will get your IP banned.
