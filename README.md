# GamesNight

Multiplayer party-games platform (Jackbox / Codenames inspired).

**Current status: MVP — shared cursors + chat.** Games come later; see [PLAN.md](PLAN.md).

- **Client** — static site on GitHub Pages: enter your name + the host's invite code, see everyone's cursor live, chat.
- **Server** — small Node WebSocket server run by the party host on their own machine. Star topology: all traffic goes through the host, no peer-to-peer.

```
Player A (browser, GitHub Pages) ──┐
Player B (browser, GitHub Pages) ──┼── wss://host ──> Host machine (Node WS server)
Player C (browser, GitHub Pages) ──┘
```

## Play

**Host**

1. Install Node.js 18+.
2. `cd server && npm install`
3. `npm start` — the server prints your **invite code**. Port and other settings live in `server/config.json` (copy `config.example.json`); see [Configuration](#configuration).
4. Friends on the same Wi-Fi: no port forwarding — see [HOSTING.md](HOSTING.md) §3. Internet friends need the TLS setup in [HOSTING.md](HOSTING.md) §4 (GitHub Pages is HTTPS, so `ws://` is blocked — the host needs a tiny Caddy reverse proxy).

**Players**

1. Open the site: `https://<user>.github.io/<repo>/`
2. Enter your name + the host's invite code. Done.

## Development

```bash
cd server
npm install
npm run dev          # starts server + serves the client at http://localhost:<port>
npm test             # unit + integration tests

# `npm run dev` prints a LOCAL invite code automatically (or: npm run code -- --local)
```

Open http://localhost:8080 in two windows, join with the local code, move your mouse, chat.

Or serve the client separately (e.g. `npx serve client`) and connect it to `ws://localhost:8080` — plain http pages are allowed to open `ws://`.

## Configuration

Copy `server/config.example.json` to `server/config.json` and edit. Precedence:
built-in defaults < `config.json` < env vars < CLI flags. `config.json` is gitignored.

| Key | Default | Meaning |
|---|---|---|
| `port` | `8080` | Port the server listens on locally |
| `publicPort` | *(falls back to `port`)* | Port embedded in invite codes — set to your **external** forwarded port (e.g. `443` behind Caddy) |
| `publicIp` | auto-detect | Your public IP for invite-code printing — must be a valid IPv4 or empty; `0.0.0.0` is treated as "auto" |
| `maxPlayers` | `12` | Room capacity |
| `serveClient` | `false` | Also serve the client over http (local play) |
| `allowedOrigin` | *(empty = any)* | Comma-separated exact origins that may connect (e.g. your GitHub Pages URL). Include your local/LAN client URLs too |

Privacy: the client never displays the IP decoded from an invite code — it only uses it to connect.

## Deploy the client (GitHub Pages)

The client deploys automatically via `.github/workflows/deploy.yml`:

1. Push to `main`.
2. Repo **Settings → Pages → Build and deployment → Source: GitHub Actions** (one time).
3. The site goes live at `https://<user>.github.io/<repo>/`.

## Layout

```
client/   static web app (vanilla JS, no build) — deployed to GitHub Pages
server/   Node + ws server: room state, validation, rate limits, invite-code codec
```

## Docs

- [PLAN.md](PLAN.md) — architecture, protocol spec, milestones
- [HOSTING.md](HOSTING.md) — host setup: port forwarding, TLS, troubleshooting
