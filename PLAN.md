# GamesNight — Design Notes

Multiplayer party-games platform (Jackbox / Codenames inspired). Current architecture: **serverless peer-to-peer** — the room lives in the host player's browser tab; everything else is a static site on GitHub Pages.

> History: v0.1 ran a Node WebSocket server on the host's machine (star topology, invite code = host IP + port, Caddy/sslip.io for TLS). The P2P rewrite replaced all of it — no install, no port forwarding, no IP exposure. The server-era design is preserved in git history.

```
Player A (browser, GitHub Pages) ──┐
Player B (browser, GitHub Pages) ──┼── WebRTC data channels ──> Host browser tab
Player C (browser, GitHub Pages) ──┘        (signaling: public nostr relays)
                                   Host tab runs the room: roster, votes,
                                   validation, rate limits, game engine
```

---

## 1. Transport: Trystero (nostr strategy)

[Trystero](https://github.com/sey/Trystero) 0.27 (vendored, `client/js/vendor/`) turns a room name into a peer-to-peer WebRTC mesh: peers derive a shared key/topic from the room name, find each other through a signaling network (encrypted SDP only), then talk over `RTCDataChannel`.

**Transport:** the default is `relay` — all game traffic flows through a Firebase Realtime Database (RTDB) tree keyed by the room code (no WebRTC; immune to ICE/NAT failures and browser privacy settings that block WebRTC). The host tab remains the authority — the relay carries bytes only.  Relay mode quotas: RTDB bills data volume, not messages — Spark free tier is 10 GB/month download with 100 simultaneous connections; per-peer inboxes mean joiners never download each other's unicast traffic, cursors are throttled to 10 Hz and a games night costs a few tens of MB. The **host opens the room on every strategy**; a **joiner walks them in preference order** and settles on the first where a `welcome` arrives. As long as both sides share any one reachable network, they meet. A signaling network dying mid-session is harmless: it only ever carries the initial handshake.

- **Topology:** Trystero connects all room peers to each other (mesh at transport level), but the app imposes a **star**: joiners unicast every action to the host; the host validates, applies and broadcasts state back. Joiners learn the host as "the peer that sent my `welcome`" and ignore everything from other peers.
- **Room code:** 6 random Crockford-base32 chars (`XXX-XXX`, ~10⁹ combinations), generated with `crypto.getRandomValues`. It is the entire address — no IP, no port, nothing to configure. The old codec (9-byte IP+port token) is gone.
- **STUN** comes from defaults; no TURN is configured, so symmetric-NAT pairs (~10–20%, mostly mobile carriers) fail to connect — the joiner sees a clear error. Adding Cloudflare Calls TURN (free tier) is the future fix; Trystero takes it via `rtcConfig`.
- **Identity/reconnect:** each browser keeps a persistent `clientId` (localStorage). On reconnect the host reattaches the returning client to its old player id + color, so votes and scores stay attributed (same mechanism the old server used).

## 2. The host's browser is the server

`client/js/host/` is the old Node server logic, ported to run in a browser tab:

| Module | Role |
|---|---|
| `host.js` | `startHost()` — loads game data, creates the room, validates + rate-limits every message (same switch as the old server), pings peers every 5 s, evicts dead ones after 3 missed pings |
| `room.js` | players map, palette colors, chat history, clientId reattach, broadcast |
| `manager.js` | GameManager: lobby votes → game session, end/quit votes, per-player views |
| `games/*.js` | the 15 game engines — unchanged pure modules (only `boggle`/`articulate` now get word lists from `data.js` instead of `fs`) |
| `data.js` | lazy-fetches `client/data/dictionary.txt` (~370 kB gzipped) + draw words; host-only, awaited before the room opens |

The **host player is a player like any other**: their outbound "socket" is a loopback into the local message handler, so `main.js` is identical for host and joiners — the host UI just also gets the room-code chip and the Host button.

Failure semantics: joiners mirror the host's broadcasts into a `HostShadow` (shadow.js). When the host peer disappears, the lowest-id live player is elected (deterministic, self-healing with re-election on timeout) and promotes its shadow to a real HostCore **in the same Trystero room** — same code, no re-join. Roster, chat history, lobby votes and results votes survive; a running round is cancelled to the lobby (sessions hold private state — hole cards, secret words — that joiners never see, so sessions can't migrate). Everyone switches to the new host on its `adopted` announcement. If no room answers the code (everyone gone), joiners get the usual failure message. The host dropping a silent peer (3 missed pings) broadcasts `leave` like the old server did.

## 3. Protocol

Unchanged from the server era — JSON messages in `t`, one action per message:

- Client → host: `hello {name, clientId}`, `cursor {x,y}`, `chat {text}`, `rename`, `color`, `voteGame`, `voteEnd`, `voteQuit`, `gameAction`
- Host → clients: `welcome {you, players, chat}`, `join`, `leave`, `update`, `cursors`, `chat`, `system`, `pings`, `lobby`, `gameStart`, `game {state}`, `gameEvent`, `quitVotes`, `gameOver`, `ended`, `warn`, `error`

Server-side rules carried over verbatim: names sanitized (1–16 chars), chat ≤ 300 chars, rate limits (cursor 40/s, chat 5/10 s, renames 10/10 s, game actions 60/s), max 12 players, colors from a fixed 14-palette, private state (hole cards, secret words) only ever in per-player views.

The `pings` broadcast now comes from `room.ping()` over the data channel (host measures RTT to each peer; its own is 0).

## 4. Client

Vanilla ES modules, no build step. Screens: join (Join/Host toggle) → game (board + sidebar). The join screen validates the code shape locally; a wrong code fails after the 8 s hello timeout with a clear message. Reconnect/backoff logic lives in `net.js` (join mode): peer-left or 20 s of silence → teardown → re-`joinRoom` → re-`hello`, up to 6 attempts.

## 5. Testing

`npm test` (node --test) runs the ported suite against the host core through a **loopback harness** (`test/helpers.js`): fake peers with message inboxes drive the exact `handleRemote` path real peers take — joins, chat relaying + rate limits, cursor clamping, votes, identity reattachment, eviction, and every game session's rules. The vendored Trystero layer is the only untested seam (needs a real browser + network).

Manual e2e: two devices on different networks, host + join, cursors + chat + a full game round. (The repo's automated browser sandbox blocks WebRTC ICE gathering, so it can validate everything up to — but not including — the real handshake.)

## 6. Security & privacy

- Room code = capability token; share privately. Unlike the old IP-encoded code, it leaks **nothing** about the host's network.
- The host validates and rate-limits everything it relays — but peers connect directly, so a malicious peer could bypass the host and inject protocol messages to others (the old star-through-a-server topology didn't have this hole). Threat model: friends you invited; signing/host-authority (Trystero roles plugin) is the future hardening.
- Signaling (encrypted SDP) touches public nostr relays; game data does not.
- `textContent`-only rendering; no persistence beyond each browser's own localStorage.

## 7. Roadmap ideas

TURN fallback for symmetric NAT · optional PIN gate on codes · signed messages via the Trystero roles plugin · spectator mode · mid-game state migration (needs per-game serialize/deserialize).
