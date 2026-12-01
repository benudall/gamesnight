// P2P transport (Trystero, nostr signaling): same event interface the old
// WebSocket wrapper had — connect, send, onMessage, onStatus with
// connecting | connected | reconnecting | failed | closed.
//
// Topology: app-level star. The player who starts the room is the host and
// owns all room state; joiners unicast actions to the host, the host
// broadcasts state back. At the transport level Trystero is a mesh — every
// peer in the room connects to every other — but joiners only ever talk to
// the peer that sent them `welcome` (the host).
//
// The room code is the whole address: both sides join the same Trystero room
// key and find each other through public nostr relays. No IP, no port, no
// server anywhere.

import './compat.js'; // must load before the vendor bundle (polyfills for older Firefox)
import { joinRoom } from './vendor/trystero-nostr-0.27.0.mjs';
import { newRoomCode, normalizeCode } from './invite.js';

const APP_ID = 'gamesnight';
const HELLO_TIMEOUT_MS = 8000;      // welcome must arrive within 8 s of joining
const LIVENESS_TIMEOUT_MS = 20_000; // silent host for 20 s → force rejoin
const MAX_REJOIN_ATTEMPTS = 6;
const PING_INTERVAL_MS = 5000;

export class Net {
  constructor({ onMessage, onStatus, onHosted }) {
    this.onMessage = onMessage;
    this.onStatus = onStatus;
    this.onHosted = onHosted; // host mode only: fired with the generated code
    this.mode = null;         // 'join' | 'host'
    this.room = null;
    this.action = null;
    this.core = null;         // HostCore (host mode)
    this.code = '';
    this.hostPeerId = null;   // join mode: peer that sent us `welcome`
    this.stopped = true;
    this.attempts = 0;
    this.timers = [];
    this.unsubs = [];
  }

  // ---------- public API ----------

  // Become the host: generate a code, open the room, boot the HostCore.
  async host({ name, clientId }) {
    await this.open_({ code: newRoomCode(), name, clientId, asHost: true });
    this.onHosted?.(this.code);
  }

  // Join an existing room by code.
  async join({ code, name, clientId }) {
    await this.open_({ code: normalizeCode(code), name, clientId, asHost: false });
  }

  send(obj) {
    if (this.stopped || !this.action) return;
    if (this.mode === 'host') {
      this.core?.localHandle(obj);
      return;
    }
    if (this.hostPeerId) {
      this.action.send(obj, { target: this.hostPeerId }).catch(() => {});
    }
  }

  close() {
    this.stopped = true;
    this.clearTimers_();
    this.teardownRoom_();
    this.status_('closed');
  }

  // ---------- setup ----------

  async open_({ code, name, clientId, asHost }) {
    this.hardClose_(); // silently drop any previous session
    this.mode = asHost ? 'host' : 'join';
    this.code = code;
    this.hostPeerId = null;
    this.stopped = false;
    this.attempts = 0;
    this.lastSeen = Date.now();
    this.status_('connecting');

    this.openRoom_(code);
    this.action.onMessage((data, ctx) => this.onData_(data, ctx.peerId));

    if (asHost) {
      // Host code is heavy (game engine + word lists) — load it only when
      // actually hosting so joiners never download it.
      const { startHost } = await import('./host/host.js');
      this.core = await startHost({
        name,
        clientId,
        sendTo: (peerId, obj) => {
          this.action?.send(obj, { target: peerId }).catch(() => {});
        },
        onMessage: (obj) => {
          this.lastSeen = Date.now();
          // The loopback must not deliver live references: the session mutates
          // its stroke arrays after emitting, and an aliased mirror would see
          // "future" state (duplicated points, broken incremental draws).
          // Remote peers get serialized copies from the transport — match that.
          this.onMessage(structuredClone(obj));
        },
        pingPeer: async (peerId) => this.room.ping(peerId),
      });
      this.timers.push(setInterval(() => this.core?.tick().catch(() => {}), PING_INTERVAL_MS));
      this.status_('connected');
      return;
    }

    this.name = name;
    this.clientId = clientId;
    this.timers.push(setInterval(() => this.checkLiveness_(), 5000));
    this.armHelloTimeout_('No room answered that code. Double-check it — and make sure the host still has the room open.');
  }

  // Create the Trystero room and wire its events (also used when rejoining).
  openRoom_(code) {
    this.room = joinRoom({ appId: APP_ID }, code);
    this.action = this.room.makeAction('m');
    this.unsubs = [
      this.room.onPeerJoin(({ peerId }) => this.onPeerJoin_(peerId)),
      this.room.onPeerLeave(({ peerId }) => this.onPeerLeave_(peerId)),
      this.room.onError(() => this.onRelayError_()),
    ];
  }

  // ---------- incoming data ----------

  onData_(data, peerId) {
    if (this.mode === 'host') {
      this.core?.handleRemote(peerId, data);
      return;
    }
    if (!data || typeof data !== 'object') return;
    if (data.t === 'welcome' && !this.hostPeerId) {
      // First `welcome` wins: its sender is the host for the rest of the
      // session; everything from other peers is ignored from now on.
      this.hostPeerId = peerId;
      this.attempts = 0;
      this.disarmHelloTimeout_();
      this.status_('connected');
    }
    if (peerId !== this.hostPeerId) return; // only host traffic reaches the app
    this.lastSeen = Date.now();
    this.onMessage(data);
  }

  onPeerJoin_(peerId) {
    if (this.mode !== 'join' || this.stopped) return;
    // Mesh transport: this may be the host or another joiner. Hello goes to
    // everyone; only the host answers it.
    this.action?.send({ t: 'hello', name: this.name, clientId: this.clientId }, { target: peerId }).catch(() => {});
  }

  onPeerLeave_(peerId) {
    if (this.mode === 'host') {
      this.core?.peerLeft(peerId);
      return;
    }
    if (this.stopped) return;
    if (peerId === this.hostPeerId) {
      this.hostPeerId = null;
      this.scheduleRejoin_('Lost the host. If the room is still open, rejoin with the code.');
    }
  }

  onRelayError_() {
    if (this.mode === 'join' && !this.hostPeerId) {
      this.scheduleRejoin_('Signaling relays are unreachable. Check your connection and try again.');
    }
    // Connected sessions ride the data channels; a relay blip mid-session
    // doesn't matter, and the liveness watchdog catches real drops.
  }

  // ---------- join-mode resilience ----------

  checkLiveness_() {
    if (this.stopped || this.mode !== 'join' || !this.hostPeerId) return;
    if (Date.now() - this.lastSeen <= LIVENESS_TIMEOUT_MS) return;
    this.hostPeerId = null;
    this.scheduleRejoin_('Connection stalled — reconnecting…');
  }

  scheduleRejoin_(failMessage) {
    if (this.stopped) return;
    this.attempts++;
    if (this.attempts > MAX_REJOIN_ATTEMPTS) {
      this.fail_(failMessage);
      return;
    }
    const delay = Math.min(15000, 1000 * 2 ** (this.attempts - 1));
    this.status_('reconnecting', delay);
    this.clearTimers_();
    this.timers.push(setTimeout(() => {
      if (!this.stopped) this.rejoin_(failMessage);
    }, delay));
  }

  async rejoin_(failMessage) {
    if (this.stopped || this.mode !== 'join') return;
    this.teardownRoom_();
    this.openRoom_(this.code);
    this.action.onMessage((data, ctx) => this.onData_(data, ctx.peerId));
    this.lastSeen = Date.now();
    this.armHelloTimeout_(failMessage);
  }

  armHelloTimeout_(failMessage) {
    this.timers.push(setTimeout(() => {
      if (!this.stopped && !this.hostPeerId) this.fail_(failMessage);
    }, HELLO_TIMEOUT_MS));
  }

  disarmHelloTimeout_() {
    this.timers = this.timers.filter((t) => {
      clearTimeout(t);
      return false;
    });
    if (this.mode === 'join') this.timers.push(setInterval(() => this.checkLiveness_(), 5000));
  }

  // ---------- teardown & status ----------

  fail_(message) {
    this.stopped = true;
    this.clearTimers_();
    this.teardownRoom_();
    this.status_('failed', 0, message);
  }

  hardClose_() {
    this.stopped = true;
    this.clearTimers_();
    this.teardownRoom_();
  }

  clearTimers_() {
    for (const t of this.timers) {
      clearInterval(t);
      clearTimeout(t);
    }
    this.timers = [];
  }

  teardownRoom_() {
    for (const u of this.unsubs) {
      try {
        u();
      } catch {}
    }
    this.unsubs = [];
    const room = this.room;
    this.room = null;
    this.action = null;
    this.core = null;
    if (room) room.leave().catch(() => {});
  }

  status_(state, delay, message) {
    this.onStatus(state, delay, message);
  }
}
