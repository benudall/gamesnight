// Imposter - questions: social deduction. Everyone is dealt a secret word —
// the same for everyone except the imposter, who gets the pair's OTHER word
// (same word pack as Imposter - clues). Instead of giving clues, players take
// turns asking each other questions about their word: the asker picks any
// player to put on the spot — except whoever just asked THEM — and in typed
// mode the question and the answer are written on the game board for everyone.
// With typing off, the board only tracks whose turn it is and who is being
// asked — the table talks over their own voice chat. Anyone can call the vote
// at any time: catch the imposter and they get one last chance to guess the
// crew's word and steal the win — miss (or tie) and the imposter gets away.
//
// Privacy: identical to Imposter - clues. A player is sent ONLY their own
// word; with `imposterKnows: false` the imposter's live view carries no flag
// at all. The imposter's identity and both words are revealed only on the
// results screen.
import { clampInt, shuffle, sanitizeSecretWord, GameTimer, ReadyGate } from './shared.js';
import { PROMPTS, drawPair } from './imposter.js';

export const meta = {
  id: 'imposterq',
  name: 'Imposter - questions',
  desc: 'Everyone gets a secret word — the imposter gets a different one. Take turns questioning each other, then vote the imposter out.',
  category: 'social',
  minPlayers: 3,
  maxPlayers: 12,
};

export const DEFAULT_SETTINGS = {
  roundMinutes: 10, // whole round incl. discussion; 0 = off (play until the vote resolves)
  questionSeconds: 60, // per-question exchange (pick, ask, answer); 0 = off
  typedQa: true, // questions & answers typed on the board (vs spoken over voice chat)
  imposterKnows: true, // does the imposter know they're the imposter?
  difficulty: 'easy', // easy = curated pairs, medium = same category, hard = any two words
};

// Validate a partial settings patch (never trust the client).
export function clampSettings(patch, prev = DEFAULT_SETTINGS) {
  const out = {};
  if (!patch || typeof patch !== 'object') return out;
  if (patch.roundMinutes !== undefined) out.roundMinutes = clampInt(patch.roundMinutes, 0, 30, prev.roundMinutes);
  if (patch.questionSeconds !== undefined) out.questionSeconds = clampInt(patch.questionSeconds, 0, 180, prev.questionSeconds);
  if (patch.typedQa !== undefined) {
    out.typedQa = patch.typedQa === true || patch.typedQa === 'yes'
      ? true
      : patch.typedQa === false || patch.typedQa === 'no' ? false : prev.typedQa;
  }
  if (patch.imposterKnows !== undefined) {
    out.imposterKnows = patch.imposterKnows === true || patch.imposterKnows === 'yes'
      ? true
      : patch.imposterKnows === false || patch.imposterKnows === 'no' ? false : prev.imposterKnows;
  }
  if (patch.difficulty !== undefined) {
    out.difficulty = ['easy', 'medium', 'hard'].includes(patch.difficulty) ? patch.difficulty : prev.difficulty;
  }
  return out;
}

// Questions & answers are free text (sentences, punctuation allowed) — unlike
// the one-word clue/guess fields. Control characters are stripped, whitespace
// collapsed, length capped. Returns null unless 2+ chars survive.
function sanitizeText(raw, max = 140) {
  if (typeof raw !== 'string') return null;
  const text = raw.replace(/[\u0000-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim().slice(0, max);
  return text.length >= 2 ? text : null;
}

const GUESS_SECONDS = 30; // the caught imposter's last-chance timer

const normalize = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, '');

export function create(ctx) {
  return new ImposterQ(ctx);
}

class ImposterQ {
  constructor(ctx) {
    this.ctx = ctx;
    this.phase = 'settings'; // settings | questions | vote | guess | over
    this.settings = { ...DEFAULT_SETTINGS };
    this.readyGate = new ReadyGate();
    this.rng = typeof ctx.rng === 'function' ? ctx.rng : Math.random;
    this.order = []; // seated player ids (voting pool)
    this.seated = new Set();
    this.everSeated = new Set(); // ids that were seated — reconnects re-seat them
    this.pair = null; // PROMPTS entry for this round
    this.crewWord = null; // the side of the pair the crew was dealt
    this.imposterWord = null; // the other side — the imposter's word
    this.imposter = null; // player id; secret until the round is over
    this.words = new Map(); // id -> assigned word (crew word for all but the imposter)
    this.askOrder = []; // shuffled ids — the rotation of who asks next
    this.askTurnIdx = -1; // index into askOrder of the current asker
    this.askTurn = null; // whose turn it is to ask a question
    this.answering = null; // typed mode: who owes the current answer
    this.lastQ = null; // { asker, target } — the most recent question (blocks the bounce-back)
    this.qa = []; // public history: { asker, target, question, answer } (text only in typed mode)
    this.callVotes = new Set(); // ids calling for the imposter vote (majority starts it)
    this.votes = new Map(); // voter id -> suspect id (vote phase)
    this.accused = null; // the caught imposter during guess
    this.result = null;
    this.log = []; // recent public events, oldest first
    this.names = new Map(); // id -> last known name (for log lines)
    this.roundTimer = new GameTimer();
    this.turnTimer = new GameTimer();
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
      case 'ask': return this.actionAsk(player, msg);
      case 'answer': return this.actionAnswer(player, msg);
      case 'done': return this.actionDone(player);
      case 'accuse': return this.actionAccuse(player);
      case 'vote': return this.actionVote(player, msg);
      case 'guess': return this.actionGuess(player, msg);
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
    this.pair = drawPair(this.rng, this.settings.difficulty);
    // Which side of the pair the crew gets is randomized — otherwise regulars
    // learn that the first word is always the crew's.
    const flip = Math.floor(this.rng() * 2) === 1;
    this.crewWord = flip ? this.pair.b : this.pair.a;
    this.imposterWord = flip ? this.pair.a : this.pair.b;
    this.imposter = shuffle([...this.order], this.rng)[0];
    this.words = new Map();
    for (const id of this.order) this.words.set(id, id === this.imposter ? this.imposterWord : this.crewWord);
    this.askOrder = shuffle([...this.order], this.rng);
    this.askTurnIdx = -1;
    this.askTurn = null;
    this.answering = null;
    this.lastQ = null;
    this.qa = [];
    this.callVotes.clear();
    this.votes.clear();
    this.accused = null;
    this.result = null;
    this.log = [];
    this.phase = 'questions';
    this.addLog('Everyone has a word — one of you has a different one. Question each other and find the imposter!');
    this.advanceTurn();
    this.armRoundTimer();
  }

  // ---------- timers ----------

  // Per-question exchange timer: covers picking a target, the question and
  // (typed mode) the answer. Letting it run out moves the turn on — the
  // exchange is simply lost, no second slot.
  armTurnTimer() {
    const id = this.askTurn;
    this.turnTimer.arm(
      this.settings.questionSeconds > 0 ? this.settings.questionSeconds * 1000 : 0,
      () => this.phase === 'questions' && this.askTurn === id,
      () => {
        if (this.answering) {
          this.addLog(`${this.name(this.answering)} never answered — the turn moves on.`);
        } else {
          this.addLog(`${this.name(id)} ran out of time — the turn moves on.`);
        }
        this.advanceTurn();
        this.ctx.sendViews();
      },
    );
  }

  armRoundTimer() {
    const ms = Number.isFinite(this.ctx.roundSeconds) // tests inject short rounds
      ? this.ctx.roundSeconds * 1000
      : this.settings.roundMinutes * 60000;
    this.roundTimer.arm(
      ms,
      () => ['questions', 'vote'].includes(this.phase),
      () => this.finish({ imposterWon: true, imposterCaught: false, reason: 'time' }),
    );
  }

  // ---------- question turns ----------

  // The asker may question any seated player except themselves and whoever
  // JUST asked them — no bouncing a question straight back.
  forbiddenTargetFor(id) {
    return this.lastQ && this.lastQ.target === id ? this.lastQ.asker : null;
  }

  validTargets(id) {
    const forbidden = this.forbiddenTargetFor(id);
    return [...this.seated].filter((pid) => pid !== id && pid !== forbidden);
  }

  actionAsk(player, msg) {
    if (this.phase !== 'questions' || player.id !== this.askTurn || !this.seated.has(player.id)) return false;
    const target = msg.target;
    if (typeof target !== 'string' || !this.validTargets(player.id).includes(target)) return false;
    if (this.answering) return false; // the previous exchange must finish first
    const question = this.settings.typedQa ? sanitizeText(msg.question) : null;
    if (this.settings.typedQa && !question) return false; // typed mode requires a question
    this.qa.push({ asker: player.id, target, question, answer: null });
    this.answering = target;
    this.lastQ = { asker: player.id, target };
    this.addLog(this.settings.typedQa
      ? `${this.name(player.id)} asked ${this.name(target)}: “${question}”`
      : `${this.name(player.id)} is asking ${this.name(target)} — speak up!`);
    return true;
  }

  actionAnswer(player, msg) {
    if (this.phase !== 'questions' || !this.settings.typedQa || player.id !== this.answering) return false;
    const answer = sanitizeText(msg.answer);
    if (!answer) return false;
    const entry = this.qa[this.qa.length - 1];
    if (!entry || entry.target !== player.id || entry.answer !== null) return false;
    entry.answer = answer;
    this.addLog(`${this.name(player.id)} answered: “${answer}”`);
    this.advanceTurn();
    return true;
  }

  // Untyped mode: the asker confirms the spoken exchange is over and the turn
  // moves on. (In typed mode the answer itself advances the turn.)
  actionDone(player) {
    if (this.phase !== 'questions' || player.id !== this.askTurn || this.settings.typedQa) return false;
    if (!this.answering) return false; // ask someone first
    this.advanceTurn();
    return true;
  }

  advanceTurn() {
    this.answering = null;
    // Next seated player in the rotation — everyone keeps their slot in the
    // cycle even after a missed or skipped turn.
    for (let i = 1; i <= this.askOrder.length; i++) {
      const idx = (this.askTurnIdx + i) % this.askOrder.length;
      const id = this.askOrder[idx];
      if (this.seated.has(id)) {
        this.askTurnIdx = idx;
        this.askTurn = id;
        this.armTurnTimer();
        return;
      }
    }
    this.ctx.abort('Imposter cancelled — nobody left to ask.'); // unreachable in practice
  }

  // ---------- play: calling the vote (itself a vote) ----------

  // A lone player can't force the imposter vote: a majority of the seated
  // table must call for it. Calling again takes the call back. Questions
  // keep rotating while the call is pending.
  callNeeded() {
    return Math.floor(this.seated.size / 2) + 1;
  }

  startVote() {
    this.callVotes.clear();
    this.phase = 'vote';
    this.votes.clear();
    this.turnTimer.clear();
    this.addLog('The table called the vote — pick the imposter!');
  }

  actionAccuse(player) {
    if (this.phase !== 'questions' || !this.seated.has(player.id)) return false;
    if (this.callVotes.has(player.id)) this.callVotes.delete(player.id);
    else this.callVotes.add(player.id);
    if (this.callVotes.size >= this.callNeeded()) {
      this.startVote();
      return true;
    }
    this.addLog(`${this.name(player.id)} called for the vote (${this.callVotes.size}/${this.callNeeded()}).`);
    return true;
  }

  // ---------- vote phase ----------

  actionVote(player, msg) {
    if (this.phase !== 'vote' || !this.seated.has(player.id)) return false;
    const suspect = msg.suspect;
    if (typeof suspect !== 'string' || !this.seated.has(suspect) || suspect === player.id) return false;
    this.votes.set(player.id, suspect);
    if (this.order.length > 0 && this.order.every((pid) => this.votes.has(pid))) this.resolveVote();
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
      this.addLog('The vote split — the imposter slips away.');
      return this.finish({ imposterWon: true, imposterCaught: false, reason: 'split' });
    }
    if (top !== this.imposter) {
      this.addLog(`The group accused ${this.name(top)} — not the imposter.`);
      return this.finish({ imposterWon: true, imposterCaught: false, reason: 'wrong' });
    }
    // Caught! One last chance to guess the crew's word.
    this.accused = top;
    this.phase = 'guess';
    this.roundTimer.clear(); // the round is decided — the imposter gets a fixed window
    this.addLog(`${this.name(top)} is the imposter — one guess at the crew word to steal the win!`);
    const secs = Number.isFinite(this.ctx.guessSeconds) ? this.ctx.guessSeconds : GUESS_SECONDS; // tests
    this.guessTimer.arm(
      secs * 1000,
      () => this.phase === 'guess',
      () => {
        this.addLog('The imposter ran out of time.');
        this.finish({ imposterWon: false, imposterCaught: true, reason: 'caught-wrong' });
      },
    );
  }

  // ---------- guess phase ----------

  actionGuess(player, msg) {
    if (this.phase !== 'guess' || player.id !== this.accused) return false;
    const guess = sanitizeSecretWord(msg.word);
    if (!guess) return false;
    if (normalize(guess) === normalize(this.crewWord)) {
      this.finish({ imposterWon: true, imposterCaught: true, reason: 'caught-right', guess });
    } else {
      this.finish({ imposterWon: false, imposterCaught: true, reason: 'caught-wrong', guess: guess.slice(0, 40) });
    }
    return true;
  }

  actionGiveUp(player) {
    if (this.phase !== 'guess' || player.id !== this.accused) return false;
    this.finish({ imposterWon: false, imposterCaught: true, reason: 'caught-wrong' });
    return true;
  }

  // ---------- end ----------

  finish({ imposterWon, imposterCaught, reason, guess = null }) {
    if (this.phase === 'over') return;
    this.roundTimer.clear();
    this.turnTimer.clear();
    this.guessTimer.clear();
    this.callVotes.clear();
    const winners = imposterWon ? [this.imposter] : this.order.filter((id) => id !== this.imposter);
    this.result = {
      imposterWon,
      imposterCaught,
      reason,
      guess,
      crewWord: this.crewWord,
      imposterWord: this.imposterWord,
      category: this.pair.cat,
      imposter: this.imposter,
      typed: this.settings.typedQa,
      qa: this.qa.map((e) => ({
        asker: e.asker,
        target: e.target,
        askerName: this.names.get(e.asker) ?? null,
        targetName: this.names.get(e.target) ?? null,
        question: e.question,
        answer: e.answer,
      })),
      winners,
    };
    this.phase = 'over';
    if (reason === 'time') this.addLog('Time ran out — the imposter gets away.');
    else if (reason === 'fled' && !imposterWon) this.addLog('The imposter fled — the crew wins by default.');
    else if (reason === 'split') this.addLog('The vote split — the imposter slips away.');
    else if (reason === 'wrong') this.addLog(`The group accused ${this.name(this.accused ?? '')} — not the imposter.`);
    else if (imposterWon) this.addLog(`${this.name(this.imposter)} was caught but guessed the crew word (${this.crewWord}) — imposter wins!`);
    else if (guess) this.addLog(`${this.name(this.imposter)} guessed "${guess}" — wrong. The crew word was ${this.crewWord}.`);
    else this.addLog(`The imposter was caught. The crew word was ${this.crewWord}.`);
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
    // A reconnecting seated player gets their seat (and word) back; brand-new
    // joiners spectate until the next round.
    if (this.everSeated.has(player.id) && !this.seated.has(player.id)) {
      this.order.push(player.id);
      this.seated.add(player.id);
      this.addLog(`${player.name} is back.`);
    }
  }

  playerLeft(id) {
    if (this.phase === 'over') return;
    if (this.ctx.players().length === 0) {
      return this.ctx.abort('Imposter cancelled — everyone left.');
    }
    if (this.phase === 'settings') {
      this.readyGate.drop(id);
      return;
    }
    const idx = this.order.indexOf(id);
    if (idx !== -1) {
      this.order.splice(idx, 1);
      this.seated.delete(id);
    }
    this.callVotes.delete(id);
    for (const [voter, target] of [...this.votes]) {
      if (voter === id || target === id) this.votes.delete(voter);
    }
    // The imposter leaving ends the round — the crew wins by default.
    if (id === this.imposter) {
      return this.finish({ imposterWon: false, imposterCaught: false, reason: 'fled' });
    }
    // With one seat gone the majority may already be reached.
    if (this.phase === 'questions' && this.callVotes.size >= this.callNeeded()) this.startVote();
    // The current asker leaving passes the turn; the player owing an answer
    // leaving hands the word back to the same asker (they ask someone else).
    if (this.phase === 'questions') {
      if (id === this.answering) {
        this.answering = null;
        this.armTurnTimer(); // fresh window for the same asker
      } else if (id === this.askTurn) {
        this.advanceTurn();
      }
    }
    if (this.phase === 'vote' && this.order.length > 0 && this.order.every((pid) => this.votes.has(pid))) {
      return this.resolveVote();
    }
    if (this.order.length < meta.minPlayers) {
      return this.ctx.abort('Imposter cancelled — too few players left.');
    }
  }

  // ---------- views ----------

  // Per-player view. A player is sent ONLY their own word; the imposter flag
  // is sent only when `imposterKnows` is on (otherwise the imposter's view is
  // shaped exactly like a crew view). The imposter's identity is sent to no
  // one until the round is over. Spectators (mid-round joiners) get no word.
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
      role: !isSeated
        ? 'spectator'
        : this.settings.imposterKnows && id === this.imposter ? 'imposter' : 'crew',
      word: isSeated ? this.words.get(id) ?? null : null,
    };
    // The category sits above the word on the role card (easy/medium only —
    // in hard mode the two words' categories can differ, so it would hint).
    if (isSeated && this.settings.difficulty !== 'hard') out.category = this.pair.cat;
    // The Q&A history is public — it stays on the board through vote & guess.
    out.qa = this.qa.map((e) => ({
      asker: e.asker,
      target: e.target,
      askerName: this.names.get(e.asker) ?? null,
      targetName: this.names.get(e.target) ?? null,
      question: e.question,
      answer: e.answer,
    }));
    if (this.phase === 'questions') {
      out.turn = this.askTurn; // drives the roster turn badge
      out.isMyTurn = this.askTurn === id;
      out.answering = this.answering; // typed mode: who owes the answer
      if (out.isMyTurn) out.targets = this.validTargets(id); // who I'm allowed to ask
      out.called = [...this.callVotes]; // who has called for the vote so far
      out.deadline = this.turnTimer.deadline || undefined;
    } else {
      out.deadline = this.roundTimer.deadline || undefined;
      if (this.phase === 'vote') {
        out.voted = [...this.votes.keys()];
        out.myVote = this.votes.get(id) ?? null;
      }
      if (this.phase === 'guess') {
        out.accused = this.accused;
        out.deadline = this.guessTimer.deadline || undefined; // the guess window is the clock now
      }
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
