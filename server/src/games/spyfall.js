// Spyfall: social deduction. One (or two) player(s) are the spy — they do NOT
// get the location card everyone else was dealt. Players take turns asking
// each other questions about the place (in the room chat); the spy must blend
// in. When someone is confident they have spotted the spy they call the vote:
// everyone picks a suspect. Catch the spy and they get one last chance to
// guess the location and steal the win; miss the vote (or run out of time)
// and the spy wins.
//
// Privacy: the location lives only in this session's memory. It is included
// in a player's view ONLY for crew members while the round runs, and for
// everyone once the round is over (reveal). The spy list is sent to no one
// until the round is over. The spy's location-guess pack (the public list of
// location names) is only sent to the caught spy — it never contains the
// actual location.
import { clampInt, shuffle, GameTimer, ReadyGate } from './shared.js';

export const meta = {
  id: 'spyfall',
  name: 'Spyfall',
  desc: 'Everyone knows the location except the spy. Ask questions in chat, then vote the spy out.',
  category: 'social',
  minPlayers: 3,
  maxPlayers: 12,
};

export const DEFAULT_SETTINGS = {
  roundMinutes: 8, // round timer; 0 = off (play until the vote resolves)
  spyCount: 1, // 1 or 2 spies
  askSeconds: 30, // seconds per questioner before the turn rotates; 0 = off
};

// Validate a partial settings patch (never trust the client).
export function clampSettings(patch, prev = DEFAULT_SETTINGS) {
  const out = {};
  if (!patch || typeof patch !== 'object') return out;
  if (patch.roundMinutes !== undefined) out.roundMinutes = clampInt(patch.roundMinutes, 0, 30, prev.roundMinutes);
  if (patch.spyCount !== undefined) {
    const n = Math.round(Number(patch.spyCount));
    out.spyCount = n === 1 || n === 2 ? n : prev.spyCount;
  }
  if (patch.askSeconds !== undefined) out.askSeconds = clampInt(patch.askSeconds, 0, 120, prev.askSeconds);
  return out;
}

// The location pack. Everyone (including the caught spy) knows these names —
// only WHICH one is in play is secret from the spy.
export const LOCATIONS = [
  { name: 'Airplane', roles: ['Captain', 'Flight Attendant', 'Air Marshal', 'Business Traveler', 'Nervous Flyer', 'Crying Baby', 'Air Traffic Controller', 'Stowaway'] },
  { name: 'Art Museum', roles: ['Curator', 'Docent', 'Art Restorer', 'Street Artist', 'Patron', 'Chaperone', 'Security Guard', 'Art Thief'] },
  { name: 'Bank', roles: ['Teller', 'Branch Manager', 'Armored Car Driver', 'Bank Robber', 'Customer', 'Auditor', 'ATM Technician', 'Janitor'] },
  { name: 'Beach', roles: ['Lifeguard', 'Volleyball Player', 'Ice Cream Vendor', 'Tourist', 'Surfer', 'Photographer', 'Sandcastle Builder', 'Beach Bar Waiter'] },
  { name: 'Casino', roles: ['Dealer', 'Pit Boss', 'High Roller', 'Bartender', 'Cocktail Server', 'Card Counter', 'Chip Runner', 'Janitor'] },
  { name: 'Cathedral', roles: ['Priest', 'Nun', 'Choir Master', 'Organist', 'Tourist', 'Acolyte', 'Beggar', 'Grave Digger'] },
  { name: 'Circus', roles: ['Ringmaster', 'Clown', 'Acrobat', 'Trapeze Artist', 'Animal Trainer', 'Ticket Seller', 'Fire Eater', 'Spectator'] },
  { name: 'Cruise Ship', roles: ['Captain', 'Cruise Director', 'Bartender', 'Wealthy Passenger', 'Seasick Passenger', 'Chef', 'Cabin Steward', 'Bingo Caller'] },
  { name: 'Hospital', roles: ['Surgeon', 'Nurse', 'Patient', 'Anesthesiologist', 'Paramedic', 'Pharmacist', 'Intern', 'Visitor'] },
  { name: 'Military Base', roles: ['General', 'Sergeant', 'Sniper', 'Medic', 'Drill Instructor', 'Radio Operator', 'Cook', 'Recruit'] },
  { name: 'Movie Studio', roles: ['Director', 'Actor', 'Cameraman', 'Stunt Double', 'Makeup Artist', 'Producer', 'Screenwriter', 'Grip'] },
  { name: 'Opera House', roles: ['Opera Singer', 'Conductor', 'Stagehand', 'Costume Designer', 'Orchestra Musician', 'Patron', 'Understudy', 'Stage Door Guard'] },
  { name: 'Pirate Ship', roles: ['Captain', 'First Mate', 'Cabin Boy', 'Gunner', 'Cook', 'Prisoner', 'Navigator', 'Lookout'] },
  { name: 'Police Station', roles: ['Detective', 'Rookie Cop', 'Forensics Technician', 'Suspect', 'Informant', 'Desk Sergeant', 'Evidence Clerk', 'Police Chief'] },
  { name: 'Restaurant', roles: ['Chef', 'Waiter', 'Food Critic', 'Customer', 'Dishwasher', 'Sommelier', 'Host', 'Health Inspector'] },
  { name: 'School', roles: ['Teacher', 'Student', 'Principal', 'Lunch Lady', 'Gym Coach', 'School Nurse', 'Hall Monitor', 'Substitute Teacher'] },
  { name: 'Space Station', roles: ['Commander', 'Flight Engineer', 'Mission Scientist', 'Flight Doctor', 'Space Tourist', 'Ground Control', 'Robot Technician', 'Botanist'] },
  { name: 'Spy School', roles: ['Instructor', 'Trainee', 'Gadget Engineer', 'Double Agent', 'Cryptographer', 'Combat Trainer', 'Disguise Coach', 'Alumni'] },
  { name: 'Stadium', roles: ['Athlete', 'Coach', 'Referee', 'Fan', 'Hot Dog Vendor', 'Mascot', 'Groundskeeper', 'Sports Journalist'] },
  { name: 'Subway', roles: ['Driver', 'Tourist', 'Street Musician', 'Pickpocket', 'Transit Cop', 'Cleaner', 'Commuter', 'Beggar'] },
  { name: 'Supermarket', roles: ['Cashier', 'Shopper', 'Butcher', 'Manager', 'Shelf Stocker', 'Sampler', 'Shoplifter', 'Bag Boy'] },
  { name: 'United Nations', roles: ['Secretary-General', 'Ambassador', 'Translator', 'Bodyguard', 'Journalist', 'Intern', 'Caterer', 'Security Guard'] },
];

const GUESS_SECONDS = 30; // the caught spy's last-chance timer

const normalize = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, '');

export function create(ctx) {
  return new Spyfall(ctx);
}

class Spyfall {
  constructor(ctx) {
    this.ctx = ctx;
    this.phase = 'settings'; // settings | play | vote | spyGuess | over
    this.settings = { ...DEFAULT_SETTINGS };
    this.readyGate = new ReadyGate();
    this.rng = typeof ctx.rng === 'function' ? ctx.rng : Math.random;
    this.order = []; // seated player ids (ask rotation + voting pool)
    this.seated = new Set();
    this.everSeated = new Set(); // ids that were seated — reconnects re-seat them
    this.spies = new Set(); // secret until the round is over
    this.location = null; // LOCATIONS entry; never leaked into spy views
    this.turnIdx = 0;
    this.turn = null; // current questioner (drives the roster badge)
    this.votes = new Map(); // voter id -> suspect id (vote phase)
    this.accused = null; // the caught spy during spyGuess
    this.result = null;
    this.log = []; // recent public events, oldest first
    this.names = new Map(); // id -> last known name (for log lines)
    this.roundTimer = new GameTimer();
    this.askTimer = new GameTimer();
    this.guessTimer = new GameTimer();
  }

  // ---------- session lifecycle ----------

  start() {
    this.ctx.sendViews(); // initial settings views
  }

  action(player, msg) {
    switch (msg.action) {
      case 'setSettings': return this.actionSettings(msg);
      case 'ready': return this.actionReady(player);
      case 'accuse': return this.actionAccuse(player);
      case 'vote': return this.actionVote(player, msg);
      case 'spyGuess': return this.actionSpyGuess(player, msg);
      case 'giveUp': return this.actionGiveUp(player);
      default: return false;
    }
  }

  // ---------- settings phase ----------

  actionSettings(msg) {
    if (this.phase !== 'settings') return false;
    const patch = msg.settings && typeof msg.settings === 'object' ? msg.settings : msg;
    Object.assign(this.settings, clampSettings(patch, this.settings));
    return true; // manager re-sends views to everyone
  }

  actionReady(player) {
    if (this.phase !== 'settings') return false;
    this.readyGate.toggle(player.id);
    if (this.readyGate.allReady(this.ctx.players().map((p) => p.id))) this.startGame();
    return true;
  }

  startGame() {
    const roster = this.ctx.players();
    if (roster.length < meta.minPlayers) return; // wait for more players
    this.order = roster.map((p) => p.id);
    this.seated = new Set(this.order);
    this.everSeated = new Set(this.order);
    for (const p of roster) this.names.set(p.id, p.name);
    this.location = LOCATIONS[Math.floor(this.rng() * LOCATIONS.length)];
    this.spies = new Set(shuffle([...this.order], this.rng).slice(0, this.settings.spyCount));
    this.votes.clear();
    this.accused = null;
    this.result = null;
    this.log = [];
    this.phase = 'play';
    this.addLog(`${this.settings.spyCount === 2 ? 'Two spies are' : 'A spy is'} among you — the location is set.`);
    if (this.settings.askSeconds > 0) this.seatTurn(0);
    else this.turn = null;
    this.armRoundTimer();
  }

  // ---------- ask rotation (question timer) ----------

  seatTurn(idx) {
    if (this.order.length === 0) {
      this.turn = null;
      return;
    }
    this.turnIdx = ((idx % this.order.length) + this.order.length) % this.order.length;
    this.turn = this.order[this.turnIdx];
    this.armAskTimer();
  }

  armAskTimer() {
    const id = this.turn;
    this.askTimer.arm(
      this.settings.askSeconds > 0 ? this.settings.askSeconds * 1000 : 0,
      () => this.phase === 'play' && this.turn === id,
      () => this.seatTurn(this.turnIdx + 1), // question time is up — next asker
    );
  }

  armRoundTimer() {
    const ms = Number.isFinite(this.ctx.roundSeconds) // tests inject short rounds
      ? this.ctx.roundSeconds * 1000
      : this.settings.roundMinutes * 60000;
    this.roundTimer.arm(
      ms,
      () => this.phase === 'play' || this.phase === 'vote',
      () => this.finish({ spyWon: true, spyCaught: false, reason: 'time' }),
    );
  }

  // ---------- play phase: calling the vote ----------

  actionAccuse(player) {
    if (this.phase !== 'play' || !this.seated.has(player.id)) return false;
    this.phase = 'vote';
    this.votes.clear();
    this.askTimer.clear();
    this.addLog(`${this.name(player.id)} called the vote — pick a suspect!`);
    return true;
  }

  // ---------- vote phase ----------

  actionVote(player, msg) {
    if (this.phase !== 'vote' || !this.seated.has(player.id)) return false;
    const suspect = msg.suspect;
    if (typeof suspect !== 'string' || !this.seated.has(suspect) || suspect === player.id) return false;
    this.votes.set(player.id, suspect);
    if (this.order.length > 0 && this.order.every((id) => this.votes.has(id))) this.resolveVote();
    return true;
  }

  resolveVote() {
    const tally = new Map();
    for (const target of this.votes.values()) tally.set(target, (tally.get(target) || 0) + 1);
    let top = null;
    let topN = 0;
    let tie = false;
    for (const [id, n] of tally) {
      if (n > topN) {
        top = id;
        topN = n;
        tie = false;
      } else if (n === topN) tie = true;
    }
    this.addLog(`The votes: ${[...this.votes].map(([voter, t]) => `${this.name(voter)} → ${this.name(t)}`).join(', ')}.`);
    if (!top || tie) {
      this.addLog('The vote split — the spy slips away.');
      return this.finish({ spyWon: true, spyCaught: false, reason: 'split' });
    }
    if (!this.spies.has(top)) {
      this.addLog(`The group accused ${this.name(top)} — not the spy. The spy slips away.`);
      return this.finish({ spyWon: true, spyCaught: false, reason: 'wrong' });
    }
    // Caught! One last chance to guess the location.
    this.accused = top;
    this.phase = 'spyGuess';
    this.roundTimer.clear(); // the round is decided — the spy gets a fixed window
    this.addLog(`${this.name(top)} is the spy — one guess at the location to steal the win!`);
    const secs = Number.isFinite(this.ctx.guessSeconds) ? this.ctx.guessSeconds : GUESS_SECONDS; // tests
    this.guessTimer.arm(
      secs * 1000,
      () => this.phase === 'spyGuess',
      () => {
        this.addLog('The spy ran out of time.');
        this.finish({ spyWon: false, spyCaught: true, reason: 'caught-wrong' });
      },
    );
  }

  // ---------- spyGuess phase ----------

  actionSpyGuess(player, msg) {
    if (this.phase !== 'spyGuess' || player.id !== this.accused) return false;
    const guess = typeof msg.location === 'string' ? msg.location.trim() : '';
    if (!guess) return false;
    if (normalize(guess) === normalize(this.location.name)) {
      this.finish({ spyWon: true, spyCaught: true, reason: 'caught-right', spyGuess: this.location.name });
    } else {
      this.finish({ spyWon: false, spyCaught: true, reason: 'caught-wrong', spyGuess: guess.slice(0, 40) });
    }
    return true;
  }

  actionGiveUp(player) {
    if (this.phase !== 'spyGuess' || player.id !== this.accused) return false;
    this.finish({ spyWon: false, spyCaught: true, reason: 'caught-wrong' });
    return true;
  }

  // ---------- end ----------

  finish({ spyWon, spyCaught, reason, spyGuess = null }) {
    if (this.phase === 'over') return;
    this.roundTimer.clear();
    this.askTimer.clear();
    this.guessTimer.clear();
    this.turn = null;
    const winners = spyWon ? [...this.spies] : this.order.filter((id) => !this.spies.has(id));
    this.result = {
      spyWon,
      spyCaught,
      reason,
      spyGuess,
      location: this.location.name,
      roles: [...this.location.roles],
      spies: [...this.spies],
      winners,
    };
    this.phase = 'over';
    if (reason === 'time') this.addLog('Time ran out — the spy slips away.');
    else if (reason === 'fled' && !spyWon) this.addLog('The spy fled — the crew wins by default.');
    else if (spyWon) this.addLog(`The spy was caught but guessed the location (${this.location.name}) — spy wins!`);
    else if (spyGuess) this.addLog(`The spy guessed "${spyGuess}" — wrong. The location was ${this.location.name}.`);
    else this.addLog(`The spy was caught. The location was ${this.location.name}.`);
    this.ctx.sendViews(); // final views first (reveal)…
    this.ctx.end(); // …then the results screen takes over
  }

  // ---------- joiners & leavers ----------

  playerJoined(player) {
    this.names.set(player.id, player.name);
    if (this.phase === 'settings') {
      this.readyGate.drop(player.id); // newcomers must ready up themselves
      return;
    }
    if (this.phase === 'over') return;
    // A reconnecting seated player gets their seat back; brand-new joiners
    // spectate until the next round.
    if (this.everSeated.has(player.id) && !this.seated.has(player.id)) {
      this.order.push(player.id);
      this.seated.add(player.id);
      this.addLog(`${player.name} is back.`);
    }
  }

  playerLeft(id) {
    if (this.phase === 'over') return;
    if (this.ctx.players().length === 0) {
      return this.ctx.abort('Spyfall cancelled — everyone left.');
    }
    if (this.phase === 'settings') {
      this.readyGate.drop(id);
      return;
    }
    const idx = this.order.indexOf(id);
    if (idx !== -1) {
      this.order.splice(idx, 1);
      this.seated.delete(id);
      if (idx < this.turnIdx) this.turnIdx -= 1;
    }
    for (const [voter, target] of [...this.votes]) {
      if (voter === id || target === id) this.votes.delete(voter);
    }
    if (this.phase === 'vote') {
      // The leaver's ballot is gone — the remaining votes may already decide it.
      if (this.order.length > 0 && this.order.every((pid) => this.votes.has(pid))) return this.resolveVote();
    }
    if (this.phase === 'spyGuess' && id === this.accused) {
      return this.finish({ spyWon: false, spyCaught: true, reason: 'fled' });
    }
    // Every spy gone (the last spy left) → the crew wins outright.
    if (![...this.spies].some((pid) => this.seated.has(pid))) {
      return this.finish({ spyWon: false, spyCaught: false, reason: 'fled' });
    }
    if (this.order.length < 3) {
      return this.ctx.abort('Spyfall cancelled — too few players left.');
    }
    if (this.turn === id) {
      this.turn = null;
      if (this.phase === 'play') this.seatTurn(idx); // next player after the leaver's slot
      this.ctx.sendViews();
    }
  }

  // ---------- views ----------

  // Per-player view. The location is sent ONLY to seated crew members; the
  // spy list is sent to no one until the round is over. Spectators (mid-round
  // joiners) see nothing at all.
  view(id) {
    const base = {
      game: meta.id,
      phase: this.phase,
      settings: { ...this.settings },
    };
    if (this.phase === 'settings') {
      return { ...base, ready: this.readyGate.toObject(), players: this.ctx.players().length };
    }
    const rosterIds = this.ctx.players().map((p) => p.id);
    const common = {
      ...base,
      players: this.order.map((pid) => ({ id: pid, name: this.names.get(pid) ?? null })),
      spectators: rosterIds.filter((pid) => !this.seated.has(pid)).map((pid) => ({ id: pid })),
      log: this.log.slice(-10),
    };
    if (this.phase === 'over') {
      return { ...common, result: this.result };
    }

    const isSeated = this.seated.has(id);
    const out = {
      ...common,
      role: !isSeated ? 'spectator' : this.spies.has(id) ? 'spy' : 'crew',
      turn: this.phase === 'play' ? this.turn : null,
      isTurn: this.phase === 'play' && this.turn === id,
      deadline: this.roundTimer.deadline || undefined,
    };
    if (out.role === 'crew') {
      out.location = this.location.name;
      out.roles = [...this.location.roles];
    }
    if (this.phase === 'vote') {
      out.voted = [...this.votes.keys()];
      out.myVote = this.votes.get(id) ?? null;
    }
    if (this.phase === 'spyGuess') {
      out.deadline = this.guessTimer.deadline || undefined; // the guess window is the clock now
      out.accused = this.accused;
      if (id === this.accused) out.pack = LOCATIONS.map((l) => l.name);
    }
    return out;
  }

  addLog(text) {
    this.log.push(text);
    if (this.log.length > 40) this.log.shift();
  }

  name(id) {
    return this.names.get(id) || 'Someone';
  }
}
