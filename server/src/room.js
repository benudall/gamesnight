// In-memory room state: players, colors, chat history. One room per server (MVP).

export const PALETTE = [
  '#e63946', '#f77f00', '#ffd166', '#06d6a0', '#118ab2', '#3a86ff',
  '#9b5de5', '#f15bb5', '#8d6e63', '#64748b', '#00bbf9', '#2b9348',
];

export class Room {
  constructor({ maxPlayers = 12, chatHistoryLimit = 50 } = {}) {
    this.maxPlayers = maxPlayers;
    this.chatHistoryLimit = chatHistoryLimit;
    this.players = new Map(); // id -> { id, name, color, ws }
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

  add(name, ws) {
    const id = 'p' + this.nextId++;
    // First unused palette color; fall back to round-robin if all 12 are taken.
    const used = new Set([...this.players.values()].map((p) => p.color));
    const color = PALETTE.find((c) => !used.has(c)) ?? PALETTE[this.colorCursor++ % PALETTE.length];
    const player = { id, name, color, ws };
    this.players.set(id, player);
    return player;
  }

  remove(id) {
    return this.players.delete(id);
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
