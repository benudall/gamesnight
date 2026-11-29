// In-memory room state: players, colors, chat history. One room per server (MVP).

export const PALETTE = [
  '#e63946', '#f77f00', '#ffd166', '#06d6a0', '#118ab2', '#3a86ff',
  '#9b5de5', '#f15bb5', '#8d6e63', '#64748b', '#00bbf9', '#2b9348',
];

export class Room {
  constructor({ maxPlayers = 12, chatHistoryLimit = 50 } = {}) {
    this.maxPlayers = maxPlayers;
    this.chatHistoryLimit = chatHistoryLimit;
    this.players = new Map(); // id -> { id, name, color, ws, clientId }
    // Identities of departed clients, keyed by their client-generated id: a
    // returning client is reattached to the SAME player (id + color) so votes
    // and future scores stay attributed to one person. Cleared per entry on
    // rejoin; capped so long sessions don't grow unbounded.
    this.departed = new Map(); // clientId -> { id, color }
    this.chat = [];           // last N chat entries: { id, name, text, ts }
    this.nextId = 1;
    this.colorCursor = 0;
  }

  get count() {
    return this.players.size;
  }

  isFull() {
    return this.players.size >= this.maxPlayers;
  }

  add(name, ws, clientId = null) {
    // A returning client keeps its previous identity (same player id) — the
    // new hello only refreshes the name. Skip the reattach when a LIVE player
    // already claims this clientId (e.g. the same browser opened twice): the
    // newcomer is then just another player.
    const prior = clientId && !this.claimsClientId(clientId) ? this.departed.get(clientId) : null;
    if (prior) {
      this.departed.delete(clientId);
      const used = new Set([...this.players.values()].map((p) => p.color));
      // Keep the old color unless someone took it in the meantime.
      const color = used.has(prior.color)
        ? (PALETTE.find((c) => !used.has(c)) ?? PALETTE[this.colorCursor++ % PALETTE.length])
        : prior.color;
      const player = { id: prior.id, name, color, ws, clientId };
      this.players.set(player.id, player);
      return player;
    }
    const id = 'p' + this.nextId++;
    // First unused palette color; fall back to round-robin if all 12 are taken.
    const used = new Set([...this.players.values()].map((p) => p.color));
    const color = PALETTE.find((c) => !used.has(c)) ?? PALETTE[this.colorCursor++ % PALETTE.length];
    const player = { id, name, color, ws, clientId };
    this.players.set(id, player);
    return player;
  }

  claimsClientId(clientId) {
    for (const p of this.players.values()) {
      if (p.clientId === clientId) return true;
    }
    return false;
  }

  remove(id) {
    const p = this.players.get(id);
    const had = this.players.delete(id);
    if (had && p?.clientId) {
      this.departed.set(p.clientId, { id: p.id, color: p.color });
      if (this.departed.size > 50) {
        this.departed.delete(this.departed.keys().next().value);
      }
    }
    return had;
  }

  publicPlayer(p) {
    return { id: p.id, name: p.name, color: p.color };
  }

  roster() {
    return [...this.players.values()].map((p) => this.publicPlayer(p));
  }

  addChat(entry) {
    this.chat.push(entry);
    if (this.chat.length > this.chatHistoryLimit) {
      this.chat.splice(0, this.chat.length - this.chatHistoryLimit);
    }
  }

  broadcast(obj, { except = null } = {}) {
    const data = JSON.stringify(obj);
    for (const p of this.players.values()) {
      if (p.ws !== except && p.ws.readyState === 1) p.ws.send(data);
    }
  }
}
