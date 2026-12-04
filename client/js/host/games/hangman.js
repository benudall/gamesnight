// Hangman: one word master picks a secret word (private!), the other players
// take turns guessing letters. A correct guess lets you keep going; six wrong
// guesses and the master wins.
//
// Privacy: the secret word lives only in this session's memory. It is included
// in a player's view ONLY for the master while the round runs, and for
// everyone once the round is over (reveal). Never broadcast globally.
import { sanitizeSecretWord, pickRandom } from './shared.js';

export const meta = {
  id: 'hangman',
  name: 'Hangman',
  desc: 'One player picks a secret word; everyone else guesses it letter by letter.',
  category: 'word',
  minPlayers: 2,
  maxPlayers: 12,
};

const MAX_MISSES = 6;

// Session lifecycle contract (see games/manager.js):
//   create(ctx) -> session with start(), action(player, msg), view(playerId),
//                  playerJoined(player), playerLeft(id)
//   ctx: { players(), sendTo(id, obj), broadcast(obj), sendViews(), end(), abort(text) }
//   start() must deliver the initial per-player views itself (ctx.sendViews()).
//   action() returns false when the input was invalid/ignored (no view resend);
//   playerJoined/playerLeft mutate state and the manager re-sends views after,
//   unless the session ended itself (end/abort) mid-call.
export function create(ctx) {
  return new Hangman(ctx);
}

function maskWord(word, guessed) {
  let out = '';
  for (const ch of word) {
    if (/[A-Z]/.test(ch)) out += guessed.includes(ch) ? ch : '_';
    else out += ch;
  }
  return out;
}

class Hangman {
  constructor(ctx) {
    this.ctx = ctx;
    this.phase = 'setup'; // setup | guess | over
    this.masterId = null;
    this.word = null; // secret; never leaked into guesser views
    this.guessed = []; // letters in guess order (for display)
    this.misses = 0;
    this.order = []; // guesser ids in turn order
    this.turnIdx = 0;
    this.result = null;
  }

  start() {
    const ids = this.ctx.players().map((p) => p.id);
    this.masterId = pickRandom(ids);
    this.order = ids.filter((id) => id !== this.masterId);
    this.ctx.sendViews();
  }

  currentTurnId() {
    return this.order[this.turnIdx] ?? null;
  }

  action(player, msg) {
    if (this.phase === 'over') return false;
    switch (msg.action) {
      case 'setWord': return this.actionSetWord(player, msg);
      case 'guessLetter': return this.actionGuessLetter(player, msg);
      case 'guessWord': return this.actionGuessWord(player, msg);
      default: return false;
    }
  }

  actionSetWord(player, msg) {
    if (this.phase !== 'setup' || player.id !== this.masterId) return false;
    const word = sanitizeSecretWord(msg.word);
    if (!word) {
      this.ctx.sendTo(player.id, {
        t: 'warn',
        message: 'Words need 2–24 letters (spaces, hyphens and apostrophes are fine).',
      });
      return false;
    }
    this.word = word;
    this.phase = 'guess';
    this.ctx.broadcast({ t: 'system', text: 'The word is set — start guessing!' });
    return true;
  }

  actionGuessLetter(player, msg) {
    if (this.phase !== 'guess' || this.currentTurnId() !== player.id) return false;
    const letter = typeof msg.letter === 'string' ? msg.letter.trim().toUpperCase() : '';
    if (!/^[A-Z]$/.test(letter) || this.guessed.includes(letter)) return false;
    this.guessed.push(letter);
    if (this.word.includes(letter)) {
      if (this.allRevealed()) this.finish(true);
      // correct guess: same player continues
    } else {
      this.misses += 1;
      if (this.misses >= MAX_MISSES) this.finish(false);
      else this.nextTurn();
    }
    return true;
  }

  actionGuessWord(player, msg) {
    if (this.phase !== 'guess' || this.currentTurnId() !== player.id) return false;
    const guess = sanitizeSecretWord(msg.word);
    if (!guess) return false;
    if (guess === this.word) {
      this.finish(true);
      return true;
    }
    this.misses += 1;
    if (this.misses >= MAX_MISSES) this.finish(false);
    else this.nextTurn();
    return true;
  }

  allRevealed() {
    for (const ch of this.word) {
      if (/[A-Z]/.test(ch) && !this.guessed.includes(ch)) return false;
    }
    return true;
  }

  nextTurn() {
    if (this.order.length > 0) this.turnIdx = (this.turnIdx + 1) % this.order.length;
  }

  finish(win) {
    this.phase = 'over';
    this.result = { win, word: this.word, winners: win ? [...this.order] : [this.masterId] };
    this.ctx.sendViews(); // final per-player views (word revealed to all)
    this.ctx.end();
  }

  playerJoined(player) {
    if (this.phase === 'over') return;
    // Late joiners slot in at the end of the turn order (master keeps setting
    // the word if they joined during setup).
    if (player.id !== this.masterId && !this.order.includes(player.id)) {
      this.order.push(player.id);
    }
  }

  playerLeft(id) {
    if (this.phase === 'over') return;
    if (this.phase === 'setup' && id === this.masterId) {
      this.ctx.abort('Hangman cancelled — the word master left.');
      return;
    }
    const idx = this.order.indexOf(id);
    if (idx === -1) return;
    this.order.splice(idx, 1);
    if (this.order.length === 0) {
      this.ctx.abort('Hangman cancelled — no guessers left.');
      return;
    }
    if (idx < this.turnIdx) this.turnIdx -= 1;
    if (this.turnIdx >= this.order.length) this.turnIdx = 0;
  }

  // Per-player view. `id` is the receiving player: role, turn flags and the
  // secret word (only for the master / on reveal) are tailored per recipient.
  view(id) {
    const isMaster = id === this.masterId;
    const base = {
      game: meta.id,
      phase: this.phase,
      role: isMaster ? 'master' : 'guesser',
      master: this.masterId,
      turn: this.phase === 'guess' ? this.currentTurnId() : null,
      misses: this.misses,
      maxMisses: MAX_MISSES,
      guessed: [...this.guessed],
    };
    if (this.phase === 'setup') return base; // no word in anyone's view yet
    if (this.phase === 'guess') {
      const view = {
        ...base,
        masked: maskWord(this.word, this.guessed),
        isTurn: this.currentTurnId() === id,
      };
      if (isMaster) view.word = this.word; // master already knows it
      return view;
    }
    // over: reveal to everyone
    return { ...base, masked: maskWord(this.word, this.guessed), word: this.word, result: this.result };
  }
}
