# GamesNight — MVP Plan

Multiplayer party-games platform (Jackbox / Codenames inspired). **MVP scope: shared cursors + chat only.** No games yet.

- **Client:** static web app hosted on GitHub Pages (`https://<user>.github.io/<repo>/`)
- **Server:** small WebSocket server run by the host on their own machine, reachable via port forwarding
- **Topology:** star. All traffic goes client ↔ host server. No peer-to-peer, so no NAT traversal problems for players — only the host needs a reachable port.

```
Player A (browser, GitHub Pages) ──┐
Player B (browser, GitHub Pages) ──┼── wss://host:port ──> Host machine (Node WS server)
Player C (browser, GitHub Pages) ──┘                          (authoritative room state)
```

---

## 1. Critical design constraint: HTTPS page → WebSocket

GitHub Pages always serves over **HTTPS**, and browsers **block insecure `ws://` connections from secure pages** (mixed content). So the client must connect via **`wss://`**, which means the host's WebSocket endpoint needs a valid TLS certificate — a raw `ws://IP:port` will silently fail for every remote player.

Options, in order of recommendation:

| Option | How | Pros | Cons |
|---|---|---|---|
| **A. sslip.io + Caddy (recommended)** | Host forwards 80+443. Caddy listens on 443, auto-issues a real Let's Encrypt cert for `1-2-3-4.sslip.io` (wildcard DNS that resolves `1-2-3-4.sslip.io` → `1.2.3.4`), and reverse-proxies to the game server on localhost. | Free, real certs, auto-renewal, no domain purchase, keeps "invite code = IP + port" model (client derives `X-X-X-X.sslip.io` from the decoded IP) | Two extra host-setup steps: port-forward 80/443, install Caddy (~5 lines of config) |
| B. Cloudflare Tunnel | Host runs `cloudflared`; players connect to a `trycloudflare.com` / custom-domain wss URL | No port forwarding at all, works behind CGNAT | Departs from "port forwarded" model; invite code must encode a hostname (v2 codec mode) |
| C. Self-signed cert | Host generates cert; players must first visit `https://IP:port` in the browser and accept the warning | No external services | Janky UX; unreliable on Safari/iOS; not recommended |

> If the host's ISP uses CGNAT (common), plain port forwarding is impossible regardless — check with e.g. a port-check tool; fall back to option B. This goes in HOSTING.md.

**Dev loop is unaffected:** when developing, serve the client from `http://localhost:8081` and connect to `ws://localhost:8080` — no TLS needed. TLS is purely a deployment concern, so MVP implementation can proceed with plain `ws://` and the TLS path lands in the deploy milestone.

Escape hatch regardless of option: invite codec has a **version byte**, so a future code format can carry a full hostname instead of an IP.

---

## 2. Tech stack

- **Server:** Node.js 20+ (ES modules) + [`ws`](https://github.com/websockets/ws). No framework, no DB — in-memory state only.
- **Client:** vanilla HTML/CSS/JS, no build step for MVP (revisit bundling/TS when first real game lands).
- **Shared logic** (invite codec, protocol constants): small enough to duplicate between `client/` and `server/` for MVP; extract to a shared module if it grows.
- **Testing:** Node's built-in test runner for codec/protocol unit tests + one scripted multi-client integration test. Manual e2e for real-network testing.

---

## 3. Repo layout

```
gamesnight/
├─ client/                  # deployed to GitHub Pages
│  ├─ index.html            # join screen + game screen
│  ├─ style.css
│  ├─ main.js               # screen switching, boot
│  ├─ net.js                # WS wrapper: connect, reconnect/backoff, message dispatch
│  ├─ invite.js             # invite-code decode (+ validation)
│  ├─ cursors.js            # send own cursor (throttled), render remote cursors
│  └─ chat.js               # chat UI
├─ server/
│  ├─ package.json
│  ├─ config.example.json   # copy to config.json (gitignored) for host settings
│  └─ src/
│     ├─ index.js           # WS server bootstrap + config
│     ├─ room.js            # room state, broadcast, tick
│     ├─ protocol.js        # message validation, rate limits, heartbeat
│     └─ invite.js          # invite-code encode (+ CLI: `npm run code -- <ip> <port>`)
├─ .github/workflows/deploy.yml   # Pages deploy (client/ → Pages)
├─ PLAN.md
├─ README.md
└─ HOSTING.md               # host setup: Node install, port forwarding, Caddy/sslip.io, invite code
```

**Pages deploy:** GitHub Actions workflow (Source: "GitHub Actions") that uploads `client/`. Zero-config alternative is the legacy `/docs` folder on `main`, but Actions won't fight us later when the client needs a build step.

---

## 4. Invite code spec

The code is a **capability token**: it encodes the host's public IPv4 + port. It's *obfuscation*, not encryption — anyone with the code can decode it (that's the point). Share it privately; it exposes the host's IP, which is noted in the security section.

```
Wire format (9 bytes):
[ version:1 | port:2 big-endian | ip:4 | checksum:1 ]
→ Crockford base32 → grouped:  XXXX-XXXX-XXXX-XX   (~13 chars, no I/L/O/1/0 confusion)

version = 1 (IPv4 + port)
checksum = simple additive/hash byte → catches typos before a connection attempt
```

- Host flow: server prints the code at startup (public IP auto-detected via e.g. `api.ipify.org`, overridable in config; port from config). Also `npm run code -- 1.2.3.4 9000`.
- Player flow: enter code → client validates checksum → decodes → **displays "Connecting to 1.2.3.4:9000…"** → derives `wss://1-2-3-4.sslip.io:9000` (option A) or `ws://1.2.3.4:9000` when the page itself is non-HTTPS (local dev) → connects.
- Note: with option A the *external* forwarded port in the code is 443 (Caddy); the game server's own port stays internal.

---

## 5. WebSocket protocol

JSON, one object per frame. Message type in `t`.

**Client → Server**

| t | payload | notes |
|---|---|---|
| `hello` | `{ name }` | first message; must arrive within 5s of connect or socket is dropped |
| `cursor` | `{ x, y }` | normalized 0..1 coordinates (resolution-independent); client throttles to ~20 Hz and only sends on change |
| `chat` | `{ text }` | ≤ 300 chars after trim |
| `rename` | `{ name }` | ≤ 16 chars after sanitize; broadcasts `update` |
| `color` | `{ color }` | must be a free palette color; broadcasts `update` |

**Server → Client**

| t | payload | notes |
|---|---|---|
| `welcome` | `{ you, players[], chat[] }` | your id, roster with colors, last 50 chat messages |
| `join` | `{ player }` | player = `{ id, name, color }` |
| `leave` | `{ id }` | |
| `cursors` | `{ moves: [{ id, x, y }] }` | server relays (sanitized); batching per tick is the upgrade path |
| `chat` | `{ id, name, text, ts }` | server assigns id/ts |
| `system` | `{ text }` | "Ben joined", "Ben left" |
| `update` | `{ player }` | name/color change: `player = { id, name, color }` |
| `error` | `{ message }` | e.g. "Room full" — client returns to join screen |

**Server-side rules (never trust the client):**
- `hello`: name trimmed, 1–16 chars, control chars stripped; duplicates allowed (ids disambiguate).
- `cursor`: clamp x/y to 0..1, drop otherwise; per-connection rate limit (e.g. 40 msg/s token bucket).
- `chat`: length limit + rate limit (e.g. 5 msgs / 10 s).
- `rename`/`color`: shared rate limit (10 / 10 s); color must be a palette color not held by another player (warn otherwise).
- Max 12 players; reject with `error`. Max frame size 1 KB.
- Heartbeat: WS ping every 30 s, terminate after 2 missed pongs → broadcast `leave`.
- Optional hardening: check `Origin` header against the expected GitHub Pages origin.
- Client renders all remote strings via `textContent` only — no `innerHTML`, ever.

**Colors:** server assigns a free color from a fixed 12-color palette on join; players can change it in settings.

---

## 6. Client behavior

**Screens**
1. **Join:** name input, invite-code input, Connect button. Live validation (name length, code checksum). While connecting: decoded address + status.
2. **Game:** full-viewport board area + right sidebar (player list, chat log, chat input) + top status strip (connection state).

**Cursors**
- Transparent full-screen overlay (`pointer-events: none`) over the board; each remote player = absolutely-positioned arrow SVG + colored name tag.
- Own cursor: capture `pointermove` on the board, normalize by element size, send via rAF-throttled dirty flag (~20 Hz).
- Render remote cursors from `cursors` messages; lerp toward target each frame for smoothness (small polish, cheap to add).
- Player leaves → cursor removed. Own cursor is never rendered remotely (server excludes sender from fan-out).

**Chat**
- Enter to send; log is plain text nodes; auto-scroll only when already at bottom; system messages styled differently.
- Disconnected → input disabled, "Reconnecting…" shown.

**Connection lifecycle**
- States: `idle → connecting → connected → reconnecting → error/closed`.
- On unexpected close: exponential backoff reconnect (1s→2s→4s… max 15s), re-`hello` on success. A silent (half-open) socket is force-reconnected after 20s without a server message.
- Each browser carries a persistent client id (localStorage) sent with `hello`. A returning client is reattached to its previous player (same id + color) — votes and game scores stay attributed across reconnects; a parked lobby/end vote is restored on rejoin. A brand-new client id (or one already live) is a brand-new player.

---

## 7. Milestones

### M0 — Scaffold & deploy pipeline (~0.5 d)
- [ ] Repo layout above, `.gitignore`, README stub
- [ ] Node server skeleton: boots, prints config, accepts WS connections, logs frames
- [ ] Static client skeleton with both screens stubbed
- [ ] GitHub Actions Pages deploy green; page reachable at `https://<user>.github.io/<repo>/`

**Done when:** empty page live on Pages; `node server` accepts a connection and echoes a log line.

### M1 — Connect & lobby (~1 d)
- [ ] Invite codec (server encode + CLI, client decode + checksum) + unit tests
- [ ] Client join screen → decode → connect → `hello`/`welcome` handshake
- [ ] Server room state: players map, color assignment, `join`/`leave`/`system` broadcast, max-players rejection
- [ ] Player list UI; heartbeat + dead-connection cleanup

**Done when:** two browsers (one can be the host) both see both names; closing a tab removes the player everywhere.

### M2 — Shared cursors (~1 d)
- [ ] Client capture + normalize + 20 Hz throttle; server sanitize + relay
- [ ] Remote cursor rendering with name tags + palette colors; removal on leave
- [ ] Frame interpolation polish; server-side cursor rate limit

**Done when:** two machines on different networks see each other's cursors move smoothly (~50 ms feels fine); yanking the network kills the cursor within ~1 min (heartbeat).

### M3 — Chat (~0.5–1 d)
- [ ] Send/receive/render, server-assigned id/ts, history (last 50) in `welcome`
- [ ] System messages for join/leave; rate + length limits; autoscroll behavior

**Done when:** 3 clients chat in real time; a late joiner sees prior history.

### M4 — Deployment & robustness (~1–2 d)
- [ ] Chosen TLS path (A: Caddy + sslip.io config + forwarding 80/443; document B as CGNAT fallback)
- [ ] HOSTING.md: Node install, router port forwarding walkthrough, firewall, invite-code printing, CGNAT check
- [ ] Client reconnect/backoff + status strip; error toasts; edge cases (code typo, room full, server down)
- [ ] Real-network e2e: host + 2 remote players incl. one phone on mobile data

**Done when:** a friend with zero setup joins from their phone using only the code, and cursors + chat work.

**Estimated total: ~4–6 days part-time.**

---

## 8. Testing

- **Unit:** invite codec roundtrip + checksum rejection; name/chat/cursor validators.
- **Integration (Node):** scripted WS clients — join two, assert roster broadcasts; chat roundtrip; rate-limit rejection; heartbeat eviction (fake dead socket).
- **Manual e2e:** two networks + mobile; reconnect mid-session; room-full behavior.

---

## 9. Security & privacy notes

- Invite code exposes the host's public IP to whoever holds it → share privately, treat like a house key. Optional later: PIN gate or hostname-only codes.
- Encoding ≠ encryption: fine for a capability token, but the WebSocket should be TLS (it is, per §1) — chat is plaintext otherwise.
- All input validated + rate-limited server-side; all rendering via `textContent`.
- No persistence of chat or player data beyond process lifetime.

---

## 10. Risks & mitigations

| Risk | Mitigation |
|---|---|
| `ws://` blocked from HTTPS Pages (mixed content) | §1: TLS path is mandatory for deployment; dev uses localhost http |
| Host ISP = CGNAT → port forwarding impossible | Port-check in HOSTING.md; Cloudflare Tunnel fallback (codec v2 hostname mode) |
| ISP blocks inbound 80/443 | Tunnel fallback |
| Message flood / abuse | Token-bucket rate limits, frame-size cap, player cap |
| Background-tab throttling pauses cursor sends | Harmless for MVP; heartbeats unaffected (WS pings are server-initiated) |
| Touch devices: no hover cursor | Touch-drag sends cursor position; acceptable for MVP |

---

## 11. Open decisions (defaults proposed, cheap to change)

1. TLS path — **proposed: A (sslip.io + Caddy)**; say the word for B (tunnel).
2. Node vs Bun for the server — **proposed: Node** (ubiquity).
3. Pages deploy via Actions vs `/docs` folder — **proposed: Actions**.
4. Plain JS vs TypeScript — **proposed: plain JS for MVP**, TS when games arrive.
5. Max players — **proposed: 12**.

## 12. Post-MVP roadmap (not now)

Rooms with short join codes → game framework (per-game state machine, host-as-gamemaster controls) → Codenames-style board + Jackbox-style "phone as controller" flows → session resume tokens, persistence, spectating, sound, avatars.
