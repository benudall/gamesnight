// Relay transport: game messages flow through a Supabase Realtime channel
// keyed by the room code — NO WebRTC, no ICE, no TURN. Works in every
// browser on every network (hardened Firefox, corporate Wi-Fi), because the
// only network requirement is one HTTPS websocket to the relay.
//
// Topology: app-level star. The player who starts the room is the host and
// owns all room state; joiners unicast actions to the host, the host
// broadcasts state back. The host tab is still the authority — the relay
// just carries bytes.
//
// Addressing: every player has a per-tab clientId (sessionStorage — two
// tabs of one browser must never share an address; reloads keep it so
// reconnect-reattach works). Broadcasts carry { from, to, msg }: to == null
// means everyone; the host unicasts to individual joiners by id.
//
// Membership: Supabase presence. The 'sync' event fires on subscribe (with
// the CURRENT members — peers that joined before you do NOT produce 'join'
// events) and on every membership change; the peer set is rebuilt from
// presenceState() and diffed, which gives ~20 ms host-leave detection.
//
// Host hand-off: when the host peer disappears, the lowest-id live player is
// elected and promotes its shadow copy of the room state (see shadow.js) to
// a real HostCore. Everyone else switches their host to the adopter on its
// `adopted` message.
//
// The room code is the whole address: both sides derive the same channel
// name from it. No IP, no port, no server anywhere else.

import './compat.js'; // polyfills for older browsers (must load before the vendor bundle)
import { newRoomCode, normalizeCode } from './invite.js';
import { pickHost } from './shadow.js';
import { SUPABASE_URL, SUPABASE_KEY } from './config.js';

// Diagnostics — browser console only (keeps node:test TAP output clean).
// Bump when transport internals change: a stale cached module shows the old
// number in the console.
const TRANSPORT_VERSION = 9; // relay-only transport, per-tab clientId, presence-sync membership
const logInfo = (...args) => { if (globalThis.window) console.info('[gamesnight]', ...args); };

const RELAY_CHANNEL = (code) => `gn:${code}`;
const READY_TIMEOUT_MS = 6000;      // relay subscription must confirm within 6 s (+4 s grace)
const HELLO_TIMEOUT_MS = 8000;      // welcome must arrive within 8 s
const LIVENESS_TIMEOUT_MS = 20_000; // silent host for 20 s → force rejoin
const MAX_REJOIN_ATTEMPTS = 6;
const PING_INTERVAL_MS = 5000;

export class Net {
  constructor({ onMessage, onStatus, onHosted, shadow }) {
    this.onMessage = onMessage;
    this.onStatus = onStatus;
    this.onHosted = onHosted; // host mode only: fired with the generated code
    this.shadow = shadow;     // join mode: the room-state mirror used for hand-off
    this.mode = null;         // 'join' | 'host'
    this.core = null;         // HostCore (host mode)
    this.code = '';
    this.hostPeerId = null;   // join mode: peer that sent us `welcome` / `adopted`
    this.livePeers = new Set(); // peers currently seen on the channel
    this.stopped = true;
    this.attempts = 0;
    this.timers = [];
    this.election = null;     // { failed: Set<playerId>, timer? } while electing
    this.relayClient = null;
    this.relayChannel = null;
    this.myPeerId = null;     // our address on the channel (== clientId)
    this.pendingPings = new Map();
    this.relayLastCursor = 0; // relay quota: cursor stream throttled to 10 Hz
  }

  // ---------- public API ----------

  // Become the host: generate a code, open the channel, boot the HostCore.
  async host({ name, clientId }) {
    await this.open_({ code: newRoomCode(), name, clientId, asHost: true });
    this.onHosted?.(this.code);
  }

  // Join an existing room by code.
  async join({ code, name, clientId }) {
    await this.open_({ code: normalizeCode(code), name, clientId, asHost: false });
  }

  send(obj) {
    if (this.stopped) return;
    if (this.mode === 'host') {
      this.core?.localHandle(obj);
      return;
    }
    if (!this.hostPeerId) return;
    // Quota: cursor streaming is the bulk of relay traffic — 10 Hz is plenty.
    if (obj.t === 'cursor') {
      const now = Date.now();
      if (now - this.relayLastCursor < 100) return;
      this.relayLastCursor = now;
    }
    this.relaySend({ to: this.hostPeerId, msg: obj });
  }

  close() {
    this.stopped = true;
    this.clearTimers_();
    this.teardownAll_();
    this.status_('closed');
  }

  // ---------- setup ----------

  async open_({ code, name, clientId, asHost }) {
    this.hardClose_(); // silently drop any previous session
    this.mode = asHost ? 'host' : 'join';
    this.code = code;
    this.name = name;
    this.clientId = clientId;
    this.myPeerId = clientId;
    this.hostPeerId = null;
    this.livePeers = new Set();
    this.election = null;
    this.stopped = false;
    this.attempts = 0;
    this.lastSeen = Date.now();
    this.status_('connecting');
    logInfo(`transport v${TRANSPORT_VERSION} (relay)`);

    try {
      await this.openRelay_(code);
    } catch {
      this.fail_('Could not reach the relay network — check your connection and try again.');
      return;
    }
    if (asHost) {
      await this.startCore_({ name, clientId });
    } else {
      this.sendHelloRelay_();
      this.armLiveness_();
      this.armHelloTimeout_('No room answered that code. Double-check it — and make sure the host still has the room open.');
    }
  }

  // ---------- relay channel ----------

  async openRelay_(code) {
    const mod = await import('./vendor/supabase-js-2.119.0.mjs');
    this.relayClient = mod.createClient(SUPABASE_URL, SUPABASE_KEY);
    const channel = this.relayClient.channel(RELAY_CHANNEL(code), {
      config: { broadcast: { self: false }, presence: { key: this.myPeerId } },
    });
    this.relayChannel = channel;
    channel.on('broadcast', { event: 'm' }, ({ payload }) => {
      this.onData_(payload.msg, payload.from, payload.to ?? null);
    });
    channel.on('presence', { event: 'sync' }, () => this.onPresenceSync_(channel));
    const subscribed = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('relay subscribe timeout')), READY_TIMEOUT_MS + 4000);
      channel.subscribe((status) => {
        if (status === 'SUBSCRIBED') {
          clearTimeout(timer);
          resolve();
        } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
          clearTimeout(timer);
          reject(new Error('relay ' + status));
        }
      });
    });
    await subscribed;
    channel.track({ peer_id: this.myPeerId });
  }

  // Rebuild livePeers from the presence state and diff against the previous
  // set: disappearing peers left; a departed host triggers the election.
  onPresenceSync_(channel) {
    const state = channel.presenceState();
    const ids = new Set();
    for (const key of Object.keys(state)) {
      for (const p of state[key] ?? []) {
        const pid = p.peer_id ?? p.payload?.peer_id;
        if (pid && pid !== this.myPeerId) ids.add(pid);
      }
    }
    for (const pid of [...this.livePeers]) {
      if (ids.has(pid)) continue;
      this.livePeers.delete(pid);
      if (this.mode === 'host') {
        this.core?.peerLeft(pid);
      } else if (pid === this.hostPeerId) {
        this.hostPeerId = null;
        this.beginElection_(pid);
      }
    }
    for (const pid of ids) {
      this.livePeers.add(pid);
      // The vanished host's presence came back — their relay connection
      // rebuilt (network blip, brief sleep). Their core may well still be
      // alive; probing (probeHost_) lets it prove that before we depose it.
      if (this.election && pid === this.election.hostPeerId && !this.hostPeerId) {
        this.probeHost_();
      }
    }
  }

  relaySend({ to, msg }) {
    try {
      this.relayChannel?.send({ type: 'broadcast', event: 'm', payload: { from: this.myPeerId, to: to ?? null, msg } }).catch?.(() => {});
    } catch {}
  }

  sendHelloRelay_(attempt = 0) {
    if (this.stopped || this.mode !== 'join' || this.hostPeerId) return;
    if (attempt > 12) return;
    this.relaySend({ msg: { t: 'hello', name: this.name, clientId: this.clientId } });
    this.timers.push(setTimeout(() => this.sendHelloRelay_(attempt + 1), 500));
  }

  relayPing_(peerId) {
    return new Promise((resolve, reject) => {
      const ts = Date.now() + ':' + Math.random().toString(36).slice(2, 6);
      const start = Date.now();
      const timer = setTimeout(() => {
        this.pendingPings.delete(ts);
        reject(new Error('ping timeout'));
      }, 3000);
      // The key must stay unique (a tick pings every peer in the same
      // millisecond) but is NOT a number — measure elapsed time from the
      // stored start, never by parsing the key.
      this.pendingPings.set(ts, { start, resolve });
      this.relaySend({ to: peerId, msg: { t: '__ping', ts } });
    });
  }

  // ---------- incoming data ----------

  onData_(data, from, to = null) {
    // Relay-level ping/pong (host RTT measurement over the channel).
    if (data && data.t === '__ping') {
      this.relaySend({ to: from, msg: { t: '__pong', ts: data.ts } });
      return;
    }
    if (data && data.t === '__pong') {
      const entry = this.pendingPings?.get(data.ts);
      if (entry) {
        this.pendingPings.delete(data.ts);
        entry.resolve(Date.now() - entry.start);
      }
      return;
    }
    if (this.mode === 'host') {
      this.core?.handleRemote(from, data);
      return;
    }
    if (!data || typeof data !== 'object') return;
    if (to && to !== this.myPeerId) return; // addressed to another joiner
    if (data.t === 'adopted') {
      // Hand-off: the sender is the new host. Only meaningful while we're
      // electing (a stray one from a random peer is ignored).
      if (this.election && this.livePeers.has(from)) {
        this.endElection_(from);
      }
      return;
    }
    if (data.t === 'welcome' && !this.hostPeerId) {
      // First `welcome` wins: its sender is the host for the rest of the
      // session; everything from other peers is ignored from now on. During
      // an election this is the departed host answering our probe — the
      // deposition is off.
      this.hostPeerId = from;
      this.attempts = 0;
      this.election = null;
      this.clearTimers_();
      this.status_('connected');
      this.armLiveness_();
    }
    if (from !== this.hostPeerId) return; // only host traffic reaches the app
    this.lastSeen = Date.now();
    this.onMessage(data);
  }

  // ---------- host core ----------

  async startCore_({ name, clientId, adopt = null }) {
    // Host code is heavy (game engine + word lists) — load it only when
    // actually hosting so joiners never download it.
    const { startHost } = await import('./host/host.js');
    // The core dispatches its own `welcome` synchronously during construction
    // — before the assignment below lands. Buffer those loopback messages
    // (and any sends the UI makes while handling them, e.g. asking for a
    // saved color back) until the core exists, then replay them in order;
    // dropping them silently swallowed the host's color restore.
    const buffered = [];
    this.core = await startHost({
      name,
      clientId,
      adopt,
      sendTo: (peerId, obj) => this.relaySend({ to: peerId, msg: obj }),
      onMessage: (obj) => {
        if (!this.core) {
          buffered.push(obj);
          return;
        }
        this.lastSeen = Date.now();
        // The loopback must not deliver live references: the session mutates
        // its stroke arrays after emitting, and an aliased mirror would see
        // "future" state (duplicated points, broken incremental draws).
        // Remote peers get serialized copies from the transport — match that.
        this.onMessage(structuredClone(obj));
      },
      pingPeer: (peerId) => this.relayPing_(peerId),
    });
    this.lastSeen = Date.now();
    for (const obj of buffered) this.onMessage(structuredClone(obj));
    this.timers.push(setInterval(() => this.core?.tick().catch(() => {}), PING_INTERVAL_MS));
    this.status_('connected');
  }

  // ---------- host hand-off (election + adoption) ----------

  beginElection_(hostPeerId) {
    this.clearTimers_();
    this.election = { failed: new Set(), hostPeerId: hostPeerId ?? null, timer: null, probes: 0 };
    this.status_('reconnecting');
    this.timers.push(setTimeout(() => this.attemptElection_(), 1200));
  }

  attemptElection_() {
    if (this.stopped || this.mode !== 'join' || !this.election || this.hostPeerId) return;
    // Relay presence cannot tell a dead host core from a rebuilt connection
    // (network blip, brief sleep): both drop the presence entry and may bring
    // it right back. Before deposing the host, hello their address a bounded
    // number of times — a live core answers with a welcome (plus a full state
    // refresh, see host.js refresh_), a dead one stays silent.
    if (this.election.hostPeerId && this.livePeers.has(this.election.hostPeerId) && this.election.probes < 3) {
      this.probeHost_();
      return;
    }
    const snap = this.shadow?.snapshot();
    if (!snap || !snap.oldHostId) {
      this.scheduleRejoin_('Lost the host. If the room is still open, rejoin with the code.');
      return;
    }
    const target = pickHost(snap.players, snap.selfId, snap.oldHostId, this.livePeers, this.election.failed);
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
      }, 500);
      this.timers.push(this.election.timer);
      return;
    }
    // Someone else should adopt — give them their window, then re-elect
    // without them (their departure will usually trigger this sooner).
    this.election.timer = setTimeout(() => {
      if (this.hostPeerId || this.stopped || this.mode !== 'join' || !this.election) return;
      this.election.failed.add(target.id);
      this.attemptElection_();
    }, 6000);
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

  // Ask the departed host's address whether their core is still alive (see
  // attemptElection_). A live core re-attaches us in place: its welcome sets
  // hostPeerId and dissolves the election. Bounded — a dead core must not
  // block recovery, so after three silent probes the election proceeds.
  probeHost_() {
    if (this.stopped || this.mode !== 'join' || !this.election || this.hostPeerId) return;
    this.clearTimers_(); // one probe timer at a time (replaces any pending attemptElection_)
    this.election.probes++;
    this.relaySend({ msg: { t: 'hello', name: this.name, clientId: this.clientId } });
    this.election.timer = setTimeout(() => {
      if (!this.election || this.hostPeerId || this.stopped || this.mode !== 'join') return;
      this.attemptElection_();
    }, 1500);
    this.timers.push(this.election.timer);
  }

  // Promote our shadow snapshot to a real host core in the same room.
  async adopt_(snap) {
    if (this.stopped || this.mode !== 'join') return;
    this.election = null;
    // Announce first (single ordered channel): everyone switches their host
    // to us before the new core's state broadcasts arrive.
    this.relaySend({ msg: { t: 'adopted' } });
    this.mode = 'host';
    try {
      await this.startCore_({ name: this.name, clientId: this.clientId, adopt: snap });
    } catch (err) {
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
    this.teardownAll_();
    try {
      await this.openRelay_(this.code);
    } catch {
      this.fail_(failMessage);
      return;
    }
    this.lastSeen = Date.now();
    this.sendHelloRelay_();
    this.armLiveness_();
    this.armHelloTimeout_(failMessage);
  }

  armHelloTimeout_(failMessage) {
    this.timers.push(setTimeout(() => {
      if (!this.stopped && !this.hostPeerId) this.fail_(failMessage);
    }, HELLO_TIMEOUT_MS));
  }

  armLiveness_() {
    if (this.mode !== 'join') return;
    this.timers.push(setInterval(() => this.checkLiveness_(), 5000));
  }

  // ---------- teardown & status ----------

  fail_(message) {
    this.stopped = true;
    this.clearTimers_();
    this.teardownAll_();
    this.status_('failed', 0, message);
  }

  hardClose_() {
    this.stopped = true;
    this.clearTimers_();
    this.teardownAll_();
  }

  clearTimers_() {
    for (const t of this.timers) {
      clearInterval(t);
      clearTimeout(t);
    }
    this.timers = [];
  }

  teardownAll_() {
    const ch = this.relayChannel;
    const cl = this.relayClient;
    this.relayChannel = null;
    this.relayClient = null;
    this.core = null;
    if (!cl) return;
    // supabase RealtimeChannel has no leave() — the old call threw and was
    // swallowed here, so the channel stayed subscribed and its presence entry
    // stayed live forever. Ghost members never triggered host hand-off
    // elections, kept delivering broadcasts to closed sessions (duplicate
    // messages) and made the host swallow a returning client's hello as a
    // duplicate — leave + rejoin then stranded the player on "Connecting…".
    if (ch) {
      try { ch.untrack?.(); } catch {}
      try { cl.removeChannel(ch)?.catch?.(() => {}); } catch {}
    }
    try { cl.realtime?.disconnect?.(); } catch {}
  }

  status_(state, delay, message) {
    this.onStatus(state, delay, message);
  }
}
