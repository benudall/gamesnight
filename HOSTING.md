# Hosting GamesNight (host guide)

You are the host: the server runs on your machine and players connect to it.

## 0. Requirements

- Node.js 18+
- Your router's admin access (for port forwarding)

## 1. Start the server

```bash
cd server
npm install
npm start
```

The startup log prints your **invite code** and your detected public IP.

Quick sanity check: open `http://localhost:8080/healthz` → `{"ok":true,...}`.

## 2. Play on your own machine (local)

```bash
npm run dev                # same as npm start + serves the client
```

`npm run dev` prints an **"Invite code for LOCAL testing"** — use that one
(or generate it any time with `npm run code -- --local`). Open
`http://localhost:<port>` and enter the name + local code. Use this to test
before inviting anyone. Do **not** use the internet code locally — it points
at your external port where nothing listens without the TLS proxy.

## 3. Play on your local network (Wi-Fi)

**No port forwarding needed** — devices on your Wi-Fi talk to your PC directly.

1. Start with the client served: `npm run dev` (or `SERVE_CLIENT=1 npm start`).
2. The console prints an **"Invite code for your Wi-Fi/LAN"** next to a URL like
   `http://192.168.0.96:64812` (also: `npm run code -- --lan`).
3. On the other device (same Wi-Fi), open **that URL** and enter the LAN code.

Two things that trip people up:

- Don't use the GitHub Pages site for LAN play — it serves over HTTPS and can only
  connect through a TLS proxy (§4).
- Don't use the LOCAL (127.0.0.1) code on another device — it would make that device
  connect to itself.

If the page doesn't even load on the other device:

- **Windows Firewall** is the usual culprit. When Node first listened, Windows showed
  an "Allow access" prompt — it must be allowed for **Private networks**. Check:
  Windows Security → Firewall & network protection → Allow an app through firewall →
  tick **Node.js** (Private). Or from an admin PowerShell:
  `netsh advfirewall firewall add rule name="GamesNight" dir=in action=allow protocol=TCP localport=64812`
- Both devices must be on the **same network** — guest Wi-Fi often isolates clients
  from each other (AP isolation).
- Find your PC's LAN IP with `ipconfig` (IPv4 Address).

## 4. Play over the internet

**Important:** the GitHub Pages site is served over **HTTPS**, and browsers block insecure
`ws://` connections from HTTPS pages. Players can only connect via **`wss://`**, so the host
needs a TLS terminator with a real certificate. Recommended setup (~10 minutes, free):

### Step 1 — Port forwarding (router settings)

Port forwarding is only needed for players coming from the **internet** — never for LAN
play (§3).

1. **Give your PC a fixed LAN IP** so the rule keeps working: router admin → DHCP /
   "Address Reservation" / "Static DHCP" → reserve your PC's MAC address →
   e.g. `192.168.0.96`. Find IP + MAC with `ipconfig /all`.
2. **Create the rules**: router admin → "Port Forwarding" / "NAT" / "Virtual Servers" →
   two **TCP** rules:

   | External port | → Internal IP | Internal port |
   |---|---|---|
   | 443 | your PC's LAN IP (e.g. 192.168.0.96) | 443 |
   | 80  | your PC's LAN IP | 80 |

   Port 80 is only needed for certificate issuance/renewal; 443 carries the game traffic.
3. **Allow them through your PC's firewall** for the Caddy app: Windows Security →
   Firewall & network protection → Advanced settings → Inbound Rules → New Rule →
   Port → TCP → `80,443` → Allow. Or from an admin PowerShell:
   `netsh advfirewall firewall add rule name="GamesNight TLS" dir=in action=allow protocol=TCP localport=80,443`
4. **Test before inviting anyone**: from a phone on **mobile data** (not your Wi-Fi) open
   `https://<your-ip-in-dashes>.sslip.io/healthz` — it should return JSON. If it doesn't,
   the forwarding isn't working yet (CGNAT? see §5).

### Step 2 — Caddy (automatic TLS) — detailed

Caddy is a tiny web server that gets a real Let's Encrypt certificate for your hostname
and renews it automatically. Players' browsers then trust the connection — no warnings.

1. **Download Caddy** from https://caddyserver.com (Windows amd64 zip). Extract
   `caddy_windows_amd64.exe` into a new folder, e.g. `C:\caddy`, and rename it `caddy.exe`.
2. **Create the Caddyfile**: in `C:\caddy`, create a plain-text file named `Caddyfile`
   (no extension — in Notepad choose "Save as type: All files"). If your public IP is
   `203.0.113.7` and your server port is `8080`:

   ```
   203-0-113-7.sslip.io {
       reverse_proxy 127.0.0.1:8080
   }
   ```

   - `203-0-113-7.sslip.io` = your public IP with dots replaced by dashes. sslip.io is a
     free public DNS that always resolves that name back to the IP.
   - The client derives this exact hostname from the IP inside the invite code, so the
     name in the Caddyfile **must** match your current public IP. If your home IP changes,
     update the Caddyfile and regenerate the code (`npm run code`).
   - `127.0.0.1:8080` = your game server's local port (`port` in config.json).
3. **Run it**: open a terminal in `C:\caddy` and run `caddy run` (keep the window open
   while playing). First run shows certificate challenges — success looks like
   "certificate obtained successfully" / "serving initial configuration". Renewals are
   automatic after that.
   - `caddy validate` checks the Caddyfile syntax.
   - `caddy start` runs it in the background (`caddy stop` ends it).
4. **Verify the whole chain** from a phone on **mobile data** (not Wi-Fi):
   `https://203-0-113-7.sslip.io/healthz` → should return JSON. From the host PC itself
   this URL may fail (NAT hairpin) — that's normal, trust the phone test.
5. **Then the real test**: phone → GitHub Pages site → name + internet code → Connected.

If it misbehaves:

- Certificate challenge errors in the log → port 80 or 443 not reachable from the
  internet: recheck the router rules (right LAN IP?), the firewall rule, ISP blocking.
- "connection refused" in the log → game server not running (`npm start`).
- "bind: address already in use" on 443 → another app owns the port:
  `netstat -ano | findstr :443`.
- ISP blocks inbound 80/443 entirely → §5 (Cloudflare Tunnel).

### Step 3 — Invite code with the external port

Tell the server which port belongs in invite codes: copy `server/config.example.json`
to `server/config.json` and set the external forwarded port:

```json
{
  "port": 8080,
  "publicPort": 443,
  "publicIp": ""
}
```

`npm start` (and `npm run code` with no arguments) now prints the code players should use.
Hand out **that** code. Players type it into the site; the client decodes the address and
connects via TLS — it never displays the IP on screen.

Manual alternative (no config file): `npm run code -- 203.0.113.7 443`.

### Verify

1. From a phone on mobile data (not your Wi-Fi), open the GitHub Pages site.
2. Enter name + the 443 code.
3. You should see "Connected" and your cursor moving on the host's screen.

## 5. If port forwarding doesn't work

**CGNAT check:** compare your router's WAN IP with what https://api.ipify.org reports.
If they differ (or the WAN IP is in 100.64.0.0/10), your ISP uses CGNAT and forwarding is
impossible. Also possible: the ISP blocks inbound 80/443.

**Fallback — Cloudflare Tunnel (no port forwarding, free):**

```bash
cloudflared tunnel --url http://localhost:8080
```

It prints a `https://<something>.trycloudflare.com` URL. The MVP invite code only encodes
IP + port, so with a tunnel just share the full address: players can paste a
`wss://<something>.trycloudflare.com` URL directly into the invite-code field
(power-user escape hatch built into the client).

## 6. Configuration

Settings come from `server/config.json` (copy `config.example.json`), overridden by env
vars, then CLI flags (`--serve-client`, `--port=9000`). `config.json` is gitignored.

| Env var / config key | Default | Meaning |
|---|---|---|
| `PORT` / `port` | `8080` | Port the server listens on locally |
| `PUBLIC_PORT` / `publicPort` | *(falls back to `PORT`)* | Port embedded in invite codes — the **external** forwarded port (e.g. `443` behind Caddy) |
| `PUBLIC_IP` / `publicIp` | auto-detect | Public IP used for invite-code printing |
| `MAX_PLAYERS` / `maxPlayers` | `12` | Room capacity |
| `SERVE_CLIENT=1` / `serveClient` | off | Also serve `client/` over http (local play) |
| `ALLOWED_ORIGIN` / `allowedOrigin` | *(empty = any)* | Comma-separated **exact** origins WebSocket clients may connect from, e.g. `https://you.github.io,http://localhost:64812,http://192.168.0.96:64812`. Include every URL players use — browsers always send Origin, and clients without one (scripts/tools) are rejected too. Raises the bar, but is not a substitute for a room PIN |
| `PING_INTERVAL_MS` | `30000` | Heartbeat interval (dead-connection eviction) |

## 7. Troubleshooting

- **Other device on Wi-Fi can't connect** — it must open `http://<LAN-IP>:<port>` (not GitHub Pages) and use the **Wi-Fi/LAN code**; the local (127.0.0.1) code connects the device to itself, and the internet code points at your external port. Page won't load at all → Windows Firewall or AP isolation (§3).
- **"Stuck on Connecting…" / "Could not connect"** — most common cause: using the INTERNET code while testing locally. It contains `publicPort` (e.g. 443) where nothing listens without the TLS proxy. Use the LOCAL code from the server console instead. If real players fail with the internet code: server not running, port not forwarded, TLS proxy down, or CGNAT (§5).
- **"Could not connect" on the player's screen** — server not running, wrong port in the code, or port not forwarded. Test `http://<public-ip>:443` health check through the tunnel first: `https://203-0-113-7.sslip.io/healthz` should return JSON.
- **Connects locally, not from the internet** — forwarding/firewall issue, or you handed out the 8080 code instead of the 443 code.
- **Cert errors in Caddy logs** — port 80 not reachable during issuance; check the forward and firewall, then restart Caddy.
- **Player randomly disconnects** — heartbeat evicts dead connections after ~60s; laptop sleep or network switch explains most cases (the client auto-reconnects).
- **Privacy note:** the invite code contains your public IP — share it only with people you invite. Players' clients use it to connect but never display it.
