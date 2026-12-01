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
// Host hand-off: when the host peer disappears, the joiners don't give up —
// the lowest-id live player is elected and promotes its shadow copy of the
// room state (see shadow.js) to a real HostCore in the SAME Trystero room.
// Everyone else switches their host to the adopter on its `adopted` message.
//
// The room code is the whole address: both sides join the same Trystero room
// key and find each other through public nostr relays. No IP, no port, no
// server anywhere.

import './compat.js'; // must load before the vendor bundle (polyfills for older Firefox)
import { joinRoom } from './vendor/trystero-nostr-0.27.0.mjs';
import { newRoomCode, normalizeCode } from './invite.js';
import { pickHost } from './shadow.js';

const APP_ID = 'gamesnight';
const HELLO_TIMEOUT_MS = 8000;      // welcome must arrive within 8 s of joining
const LIVENESS_TIMEOUT_MS = 20_000; // silent host for 20 s → force rejoin
const MAX_REJOIN_ATTEMPTS = 6;
const PING_INTERVAL_MS = 5000;
const ELECTION_SETTLE_MS = 1200;    // let the mesh notice the host's departure
const ELECTION_ADOPT_GUARD_MS = 500; // stand down if someone adopted first
const ELECTION_ATTEMPT_TIMEOUT_MS = 6000;
const ADOPTED_TIMEOUT_MS = 8000;    // elected peer must announce in time

export class Net {
  constructor({ onMessage, onStatus, onHosted, shadow }) {
    this.onMessage = onMessage;
    this.onStatus = onStatus;
    this.onHosted = onHosted; // host mode only: fired with the generated code
    this.shadow = shadow;     // join mode: the room-state mirror used for hand-off
    this.mode = null;         // 'join' | 'host'
    this.room = null;
    this.action = null;
    this.core = null;         // HostCore (host mode)
    this.code = '';
    this.hostPeerId = null;   // join mode: peer that sent us `welcome` / `adopted`
    this.livePeers = new Set(); // join mode: peers currently seen at transport level
    this.stopped = true;
    this.attempts = 0;
    this.timers = [];
    this.joinedUnsub = null;
    this.leftUnsub = null;
    this.msgUnsub = null;
    this.errorUnsub = null;
    this.election = null;     // { failed: Set<playerId>, guardTimer? } while electing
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
    this.livePeers = new Set();
    this.election = null;
    this.stopped = false;
    this.attempts = 0;
    this.lastSeen = Date.now();
    this.status_('connecting');

    this.openRoom_(code);

    if (asHost) {
      await this.startCore_({ name, clientId });
      return;
    }

    this.name = name;
    this.clientId = clientId;
    this.timers.push(setInterval(() => this.checkLiveness_(), 5000));
    this.armHelloTimeout_('No room answered that code. Double-check it — and make sure the host still has the room open.');
  }

  // Boot (or take over) the host core on the current room.
  async startCore_({ name, clientId, adopt = null }) {
    // Host code is heavy (game engine + word lists) — load it only when
    // actually hosting so joiners never download it.
    const { startHost } = await import('./host/host.js');
    this.core = await startHost({
      name,
      clientId,
      adopt,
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
  }

  // Create the Trystero room and wire its events (also used when rejoining).
  openRoom_(code) {
    this.room = joinRoom({ appId: APP_ID }, code);
    this.action = this.room.makeAction('m');
    this.wireJoinHandlers_();
    this.errorUnsub = this.room.onError(() => this.onRelayError_());
  }

  wireJoinHandlers_() {
    this.unwireRoomHandlers_();
    this.joinedUnsub = this.room.onPeerJoin(({ peerId }) => this.onPeerJoin_(peerId));
    this.leftUnsub = this.room.onPeerLeave(({ peerId }) => this.onPeerLeave_(peerId));
    this.msgUnsub = this.action.onMessage((data, ctx) => this.onData_(data, ctx.peerId));
  }

  // Join-mode handlers → host-mode handlers (adoption swaps these in place;
  // the Trystero room object and its mesh connections are kept).
  wireHostHandlers_() {
    this.unwireRoomHandlers_();
    // Host mode doesn't need join/leave mesh events for its own wiring: the
    // core learns peers through hellos and leaves (peerLeft needs them though).
    this.joinedUnsub = this.room.onPeerJoin(() => {});
    this.leftUnsub = this.room.onPeerLeave(({ peerId }) => this.core?.peerLeft(peerId));
    this.msgUnsub = this.action.onMessage((data, ctx) => this.onData_(data, ctx.peerId));
  }

  unwireRoomHandlers_() {
    for (const u of [this.joinedUnsub, this.leftUnsub, this.msgUnsub]) {
      try {
        u?.();
      } catch {}
    }
    this.joinedUnsub = this.leftUnsub = this.msgUnsub = null;
  }

  // ---------- incoming data ----------

  onData_(data, peerId) {
    if (this.mode === 'host') {
      this.core?.handleRemote(peerId, data);
      return;
    }
    if (!data || typeof data !== 'object') return;
    if (data.t === 'adopted') {
      // Hand-off: the sender is the new host. Only meaningful while we're
      // electing (a stray one from a random peer is ignored).
      if (this.election && this.livePeers.has(peerId)) {
        this.endElection_(peerId);
      }
      return;
    }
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
    this.livePeers.add(peerId);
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
    this.livePeers.delete(peerId);
    if (this.stopped) return;
    if (peerId === this.hostPeerId) {
      this.hostPeerId = null;
      this.beginElection_();
    }
  }

  onRelayError_() {
    if (this.mode === 'join' && !this.hostPeerId && !this.election) {
      this.scheduleRejoin_('Signaling relays are unreachable. Check your connection and try again.');
    }
    // Connected sessions ride the data channels; a relay blip mid-session
    // doesn't matter, and the liveness watchdog catches real drops.
  }

  // ---------- host hand-off (election + adoption) ----------

  beginElection_() {
    this.clearTimers_();
    this.election = { failed: new Set(), timer: null };
    this.status_('reconnecting');
    this.timers.push(setTimeout(() => this.attemptElection_(), ELECTION_SETTLE_MS));
  }

  attemptElection_() {
    if (this.stopped || this.mode !== 'join' || !this.election || this.hostPeerId) return;
    const snap = this.shadow?.snapshot();
    if (!snap || !snap.oldHostId) {
      // No shadow to hand off (shouldn't happen after a welcome) — fall back.
      this.scheduleRejoin_('Lost the host. If the room is still open, rejoin with the code.');
      return;
    }
    const target = pickHost(snap.players, snap.selfId, snap.hostId, this.livePeers, this.election.failed);
    if (!target) {
      this.scheduleRejoin_('Lost the host. If the room is still open, rejoin with the code.');
      return;
    }
    if (target.id === snap.selfId) {
      // We're the successor. Small guard window: if someone adopted anyway
      // (divergent shadows), stand down instead of splitting the room.
      this.election.timer = setTimeout(() => {
        if (this.hostPeerId || this.stopped || this.mode !== 'join') return;
        this.adopt_(snap);
      }, ELECTION_ADOPT_GUARD_MS);
      this.timers.push(this.election.timer);
      return;
    }
    // Someone else should adopt — give them their window, then re-elect
    // without them (their departure will usually trigger this sooner).
    this.election.timer = setTimeout(() => {
      if (this.hostPeerId || this.stopped || this.mode !== 'join' || !this.election) return;
      this.election.failed.add(target.id);
      this.attemptElection_();
    }, ELECTION_ATTEMPT_TIMEOUT_MS);
    this.timers.push(this.election.timer);
  }

  endElection_(newHostPeerId) {
    this.clearTimers_();
    this.election = null;
    this.attempts = 0;
    this.hostPeerId = newHostPeerId;
    this.status_('connected');
    if (this.mode === 'join') this.armLiveness_();
  }

  // Promote our shadow snapshot to a real host core in the same room.
  async adopt_(snap) {
    if (this.stopped || this.mode !== 'join') return;
    this.election = null;
    // Announce first (single ordered channel): everyone switches their host
    // to us before the new core's state broadcasts arrive.
    this.action?.send({ t: 'adopted' }).catch(() => {});
    this.wireHostHandlers_();
    this.mode = 'host';
    try {
      await this.startCore_({ name: this.name, clientId: this.clientId, adopt: snap });
    } catch (err) {
      // Adoption failed (e.g. game data couldn't load) — nothing else to try.
      this.fail_('Could not take over the room: ' + (err?.message || 'unknown error'));
    }
  }

  // ---------- join-mode resilience ----------

  checkLiveness_() {
    if (this.stopped || this.mode !== 'join' || !this.hostPeerId || this.election) return;
    if (Date.now() - this.lastSeen <= LIVENESS_TIMEOUT_MS) return;
    this.hostPeerId = null;
    this.scheduleRejoin_('Connection stalled — reconnecting…');
  }

  scheduleRejoin_(failMessage) {
    if (this.stopped) return;
    this.election = null;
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
    this.armLiveness_();
  }

  armLiveness_() {
    if (this.mode !== 'join') return;
    this.timers.push(setInterval(() => this.checkLiveness_(), 5000));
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
    this.unwireRoomHandlers_();
    try {
      this.errorUnsub?.();
    } catch {}
    this.errorUnsub = null;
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
