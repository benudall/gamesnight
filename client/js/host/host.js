// Host core: the room "server" running inside the host player's browser.
//
// Ported from the old Node server (server/src/index.js): same message
// protocol, validation, rate limits and GameManager wiring — but players are
// WebRTC peers instead of WebSocket connections. The host's own messages
// arrive through a loopback (its `send` closure IS the local onMessage
// callback), so the host UI code is identical to a joiner's.
//
// Trust note: with the old server, the host machine terminated every message;
// here every peer could in principle inject protocol messages directly. The
// host still validates and rate-limits everything it relays, but a malicious
// peer in the room could bypass it. Same trust level as sharing the room
// code — play with people you invited.

import { Room, PALETTE } from './room.js';
import { GameManager } from './manager.js';
import {
  sanitizeName,
  sanitizeChat,
  sanitizeClientId,
  clampCoord,
  TokenBucket,
  SlidingWindow,
} from './protocol.js';
import { loadAll } from './data.js';

// A peer whose pings fail this many consecutive ticks (5 s apart) is dropped.
const MAX_MISSED_PINGS = 3;

export async function startHost({ name, clientId, sendTo, onMessage, pingPeer, maxPlayers = 12, joinAsPlayer = true }) {
  await loadAll(); // dictionary + word packs must exist before games run
  return new HostCore({ name, clientId, sendTo, onMessage, pingPeer, maxPlayers, joinAsPlayer });
}

class HostCore {
  constructor({ name, clientId, sendTo, onMessage, pingPeer, maxPlayers = 12, joinAsPlayer = true }) {
    this.sendTo = sendTo;
    this.pingPeer = pingPeer;
    this.onMessage = onMessage; // local loopback: the host player's "socket"
    this.room = new Room({ maxPlayers });
    this.games = new GameManager({ room: this.room });
    this.byPeer = new Map(); // trystero peerId -> player

    // The host player itself (tests host without playing). Its outbound
    // "socket" is the loopback, so broadcasts (which call every player's
    // send) reach the host UI too — exactly like the old server echoing to
    // the host's WebSocket.
    this.self = null;
    if (joinAsPlayer) {
      this.self = this.room.add(name, (obj) => onMessage(obj), clientId);
      attachLimits(this.self);
      onMessage({ t: 'welcome', you: this.self.id, players: this.room.roster(), chat: this.room.chat });
      this.games.onPlayerJoined(this.self); // hands the host the lobby (or a running game)
    }
  }

  // ---------- peer lifecycle (wired up by net.js) ----------

  handleRemote(peerId, msg) {
    if (!msg || typeof msg !== 'object' || typeof msg.t !== 'string') return;
    let player = this.byPeer.get(peerId);
    if (!player) {
      if (msg.t !== 'hello') return; // nothing but hello before identity
      this.hello_(peerId, msg);
      return;
    }
    this.handle_(player, msg);
  }

  peerLeft(peerId) {
    const player = this.byPeer.get(peerId);
    if (!player) return;
    this.byPeer.delete(peerId);
    // A reattached player (reconnect with a fresh peerId) owns the room slot
    // now — only drop it if this peer is still the live owner.
    if (this.room.players.get(player.id) !== player) return;
    this.drop_(player);
  }

  // Local UI action: routed through the exact same path as remote messages.
  localHandle(msg) {
    this.handle_(this.self, msg);
  }

  // ---------- periodic ping / dead-peer sweep (called every 5 s by net.js) ----------

  async tick() {
    const pings = {};
    for (const p of this.room.players.values()) {
      if (p === this.self) {
        pings[p.id] = 0;
        continue;
      }
      try {
        pings[p.id] = Math.round(await this.pingPeer(p.peerId));
        p.missedPings = 0;
      } catch {
        p.missedPings = (p.missedPings || 0) + 1;
        if (p.missedPings >= MAX_MISSED_PINGS) {
          this.byPeer.delete(p.peerId);
          this.drop_(p);
          continue;
        }
        pings[p.id] = null;
      }
    }
    this.room.broadcast({ t: 'pings', pings });
  }

  // ---------- internals ----------

  hello_(peerId, msg) {
    const name = sanitizeName(msg.name);
    if (!name) {
      this.sendTo(peerId, { t: 'error', message: 'Invalid name.' });
      return;
    }
    if (this.room.isFull()) {
      this.sendTo(peerId, { t: 'error', message: 'Room is full.' });
      return;
    }
    const player = this.room.add(name, (obj) => this.sendTo(peerId, obj), sanitizeClientId(msg.clientId));
    player.peerId = peerId;
    this.byPeer.set(peerId, player);
    attachLimits(player);
    this.sendTo(peerId, { t: 'welcome', you: player.id, players: this.room.roster(), chat: this.room.chat });
    this.sendTo(peerId, { t: 'pings', pings: { [player.id]: 0 } });
    this.room.broadcast({ t: 'join', player: this.room.publicPlayer(player) }, { except: player });
    this.room.broadcast({ t: 'system', text: `${player.name} joined` }, { except: player });
    this.games.onPlayerJoined(player); // lobby state, or slot into a running game
  }

  // The message switch — a faithful port of the old server's per-connection
  // handler. Everything is validated and rate-limited here; clients are never
  // trusted.
  handle_(player, msg) {
    switch (msg.t) {
      case 'hello':
        return; // duplicate hello from an already-joined peer
      case 'cursor': {
        const x = clampCoord(msg.x);
        const y = clampCoord(msg.y);
        if (x === null || y === null) return;
        if (!player.cursorBucket.tryTake(Date.now())) return;
        this.room.broadcast({ t: 'cursors', moves: [{ id: player.id, x, y }] }, { except: player });
        return;
      }
      case 'chat': {
        const text = sanitizeChat(msg.text);
        if (!text) return;
        if (!player.chatWindow.tryTake(Date.now())) {
          player.send({ t: 'warn', message: 'Slow down a little.' });
          return;
        }
        const entry = { id: player.id, name: player.name, text, ts: Date.now() };
        this.room.addChat(entry);
        this.room.broadcast({ t: 'chat', ...entry });
        return;
      }
      case 'rename': {
        if (!player.profileWindow.tryTake(Date.now())) return;
        const name = sanitizeName(msg.name);
        if (!name || name === player.name) return;
        player.name = name;
        this.room.broadcast({ t: 'update', player: this.room.publicPlayer(player) });
        return;
      }
      case 'color': {
        if (!player.profileWindow.tryTake(Date.now())) return;
        const color = msg.color;
        if (typeof color !== 'string' || !PALETTE.includes(color)) return;
        const taken = [...this.room.players.values()].some((p) => p !== player && p.color === color);
        if (taken) {
          player.send({ t: 'warn', message: 'That color is already taken.' });
          return;
        }
        player.color = color;
        this.room.broadcast({ t: 'update', player: this.room.publicPlayer(player) });
        return;
      }
      case 'voteGame': {
        if (!player.profileWindow.tryTake(Date.now())) return;
        this.games.vote(player, msg.gameId);
        return;
      }
      case 'voteEnd': {
        if (!player.profileWindow.tryTake(Date.now())) return;
        this.games.voteEnd(player, msg.choice);
        return;
      }
      case 'voteQuit': {
        if (!player.profileWindow.tryTake(Date.now())) return;
        this.games.voteQuit(player);
        return;
      }
      case 'gameAction': {
        if (!player.gameBucket.tryTake(Date.now())) return;
        this.games.action(player, msg);
        return;
      }
      default:
        return; // unknown types ignored
    }
  }

  drop_(player) {
    const had = this.room.remove(player.id);
    if (!had) return;
    this.room.broadcast({ t: 'leave', id: player.id });
    this.room.broadcast({ t: 'system', text: `${player.name} left` });
    this.games.onPlayerLeft(player);
  }
}

function attachLimits(player) {
  player.cursorBucket = new TokenBucket(40, 40, Date.now());
  player.chatWindow = new SlidingWindow(5, 10_000);
  player.profileWindow = new SlidingWindow(10, 10_000); // renames + color changes
  player.gameBucket = new TokenBucket(60, 60, Date.now()); // in-game actions (stroke batches stream at up to ~60/s while drawing)
}
