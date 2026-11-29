// WebSocket wrapper: connect, hello, auto-reconnect with exponential backoff.
// Status events: connecting | connected | reconnecting | failed | closed

// The server broadcasts pings every few seconds, so an open socket that has
// been silent this long is half-dead: the peer is gone but no close event
// fired (Wi-Fi drop, sleep, NAT timeout). Force a reconnect instead of
// sitting on a stale screen that claims to be connected.
const LIVENESS_TIMEOUT_MS = 20_000;

export class Net {
  constructor({ onMessage, onStatus }) {
    this.onMessage = onMessage;
    this.onStatus = onStatus;
    this.ws = null;
    this.url = '';
    this.name = '';
    this.attempts = 0;
    this.stopped = true;
    this.timer = null;
    this.lastSeen = 0;
    setInterval(() => this.checkLiveness_(), 5000);
  }

  checkLiveness_() {
    if (this.stopped || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    if (Date.now() - this.lastSeen <= LIVENESS_TIMEOUT_MS) return;
    const ws = this.ws;
    this.ws = null;
    ws.onclose = null;
    ws.onmessage = null;
    ws.onerror = null;
    try {
      ws.close();
    } catch {}
    this.scheduleReconnect_();
  }

  connect(url, name, clientId = null) {
    this.close();
    this.url = url;
    this.name = name;
    this.clientId = clientId;
    this.attempts = 0;
    this.hadConnected = false;
    this.stopped = false;
    this.open_();
  }

  open_() {
    this.status_('connecting');
    let ws;
    try {
      ws = new WebSocket(this.url);
    } catch {
      this.scheduleReconnect_();
      return;
    }
    this.ws = ws;
    this.lastSeen = Date.now();
    ws.onopen = () => {
      this.attempts = 0;
      this.hadConnected = true;
      this.lastSeen = Date.now();
      this.status_('connected');
      this.send({ t: 'hello', name: this.name, clientId: this.clientId });
    };
    ws.onmessage = (e) => {
      this.lastSeen = Date.now();
      let msg;
      try {
        msg = JSON.parse(e.data);
      } catch {
        return;
      }
      this.onMessage(msg);
    };
    ws.onclose = () => {
      if (this.ws === ws) this.ws = null;
      if (!this.stopped) this.scheduleReconnect_();
    };
    ws.onerror = () => {}; // close event follows
  }

  scheduleReconnect_() {
    // Never connected (bad code / server down): give up fast so the user gets
    // a clear error instead of an endless "Reconnecting…". Mid-session drops
    // get more patience.
    const maxAttempts = this.hadConnected ? 6 : 3;
    if (this.attempts >= maxAttempts) {
      this.stopped = true;
      this.status_('failed');
      return;
    }
    const delay = Math.min(15000, 1000 * 2 ** this.attempts++);
    this.status_('reconnecting', delay);
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      if (!this.stopped) this.open_();
    }, delay);
  }

  send(obj) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(obj));
    }
  }

  close() {
    this.stopped = true;
    clearTimeout(this.timer);
    if (this.ws) {
      this.ws.onclose = null;
      this.ws.onmessage = null;
      try {
        this.ws.close();
      } catch {}
      this.ws = null;
    }
    this.status_('closed');
  }

  status_(state, delay) {
    this.onStatus(state, delay);
  }
}
