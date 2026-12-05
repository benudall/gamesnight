// Dobble client UI. The host owns the deck, every pile and every rule — the
// client renders cards (emoji grids) and sends claims: { symbol, target? }.
// Which cards are clickable depends on the mode: your own card (well/tower),
// an opponent's card (gift/potato) or a table card (catch).
import { el, selectControl, settingsScreen, standingsList, TableUi } from './shared.js';
import { celebrate } from '../celebrate.js';
import { cardSeed, symVars, symPos, glyphFitFromMetrics } from './dobble-layout.js';

// ---------- glyph fitting ----------

// Each emoji's ink box is measured once on a canvas; the per-symbol fit
// (font-size fraction + ink-center correction) comes from the pure math in
// dobble-layout.js glyphFitFromMetrics. Emoji fonts draw oversized,
// vertically asymmetric glyphs, so this is what keeps the ink centered in
// its box and on the card. Falls back to CSS defaults without metrics.
const GLYPH_TF = 0.85;
let glyphFit = null; // symbol id -> { fx, dx, dy }

function measureGlyphFit(symbols) {
  if (glyphFit || typeof document === 'undefined') return;
  try {
    const ctx = document.createElement('canvas').getContext('2d');
    if (!ctx) return;
    const R = 100;
    ctx.font = `${R}px sans-serif`; // emoji codepoints resolve to the platform emoji font
    const fit = {};
    for (let id = 0; id < symbols.length; id++) {
      fit[id] = glyphFitFromMetrics(ctx.measureText(symbols[id]), R, GLYPH_TF);
    }
    glyphFit = fit;
  } catch {
    glyphFit = null; // fall back to CSS defaults
  }
}

const MODE_NAMES = {
  well: '🌊 The Well',
  tower: '🏰 The Towering Inferno',
  potato: '🥔 Hot Potato',
  gift: '🎁 The Poisoned Gift',
  catch: '🧲 Gotta Catch Them All',
};

const MODE_RULES = {
  well: 'Tap a symbol your card shares with the center card — your card goes on the pile. First empty hand wins.',
  tower: 'Tap a symbol your card shares with the center card to win it onto your pile. Most cards when the deck runs out wins.',
  potato: 'Tap a symbol your card shares with another player\'s card to hand your whole pile over. Last player holding cards loses the round.',
  gift: 'Spot a match between ANOTHER player\'s card and the center card — the gift lands on their pile. Fewest cards wins.',
  catch: 'Tap a symbol a table card shares with the reference card to grab it — the reference card itself is never taken and returns to the deck each round. Most cards wins.',
};

// ---------- card layout ----------

// Rendering uses the pure layout math in dobble-layout.js: position 0 in the
// center, 1–7 evenly around, tilt and size derived from the card's stable
// seed so the layout follows the card between hand, table and pile.

export class DobbleUi extends TableUi {
  build(state) {
    switch (state.phase) {
      case 'settings': return this.buildSettings(state);
      case 'over': return this.buildOver(state);
      default: return this.buildTable(state);
    }
  }

  // ---------- settings phase ----------

  buildSettings(state) {
    const s = state.settings;
    const send = (key) => (value) => this.api.send('setSettings', { settings: { [key]: value } });
    const rows = [
      { label: 'Mode', control: selectControl(
        Object.entries(MODE_NAMES).map(([v, label]) => ({ v, label })),
        s.mode, send('mode')) },
      { label: 'Hot Potato rounds', control: selectControl(
        [1, 3, 5, 7].map((v) => ({ v, label: String(v) })),
        s.potatoRounds, send('potatoRounds')) },
    ];
    return settingsScreen({
      title: '🎯 Dobble — table settings',
      subtitle: 'Pick a mode, tweak the table. The deal starts once everyone is ready.',
      notes: ['well', 'tower', 'potato', 'gift', 'catch'].map((m) => ({ title: MODE_NAMES[m], text: MODE_RULES[m] })),
      rows,
      ready: {
        ids: Object.keys(state.ready || {}),
        players: state.players,
        amReady: !!state.ready[this.api.me],
        onToggle: () => this.api.send('ready'),
        lookups: this.lookups(),
      },
    });
  }

  // ---------- play ----------

  buildTable(state) {
    const box = el('div', 'tbl table dobble');
    const head = el('div', 'tbl-head');
    head.appendChild(el('h2', 'tbl-title', '🎯 Dobble'));
    head.appendChild(el('span', 'tbl-round', MODE_NAMES[state.mode] || ''));
    if (state.round && (state.mode === 'potato' || state.mode === 'catch')) {
      head.appendChild(el('span', 'tbl-round', `Round ${state.round}${state.mode === 'potato' ? `/${state.roundsTotal}` : ''}`));
    }
    if (state.mode === 'well') head.appendChild(el('span', 'tbl-round', `${state.deck} in the well`));
    box.appendChild(head);

    box.appendChild(el('p', 'tbl-rules', MODE_RULES[state.mode] || ''));
    if (state.lastEvent) box.appendChild(el('p', 'dbl-event', state.lastEvent));

    // The lock is a duration snapshot taken when the server sent this view —
    // re-rendering the same state must not re-arm it (that would lock the
    // player forever until unrelated traffic delivers a fresh view). Track
    // the local expiry per state object instead.
    if (this._lockState !== state) {
      this._lockState = state;
      this._lockFreeAt = state.lockedMs > 0 ? Date.now() + state.lockedMs : 0;
    }
    const locked = this._lockFreeAt > Date.now();
    if (locked) {
      const leftMs = this._lockFreeAt - Date.now();
      box.appendChild(el('p', 'dbl-event warn', `Wrong spot — ease off for ${Math.max(1, Math.ceil(leftMs / 1000))}s`));
      clearTimeout(this._lockT);
      this._lockT = setTimeout(() => {
        if (this.state === state) this.render(state);
      }, leftMs + 40);
    }

    const symbols = state.symbols || [];
    const me = this.api.me;
    const mine = (state.players || []).find((p) => p.id === me);
    const others = (state.players || []).filter((p) => p.id !== me);
    const felt = el('div', 'dbl-table');

    if (state.mode === 'well' || state.mode === 'tower') {
      // Towering Inferno: the deck count takes the place of the center-card
      // label — the pile you're racing is the deck, so that's the number to watch.
      felt.appendChild(this.centerBlock(state, symbols,
        state.mode === 'tower' ? `${state.deck} in the deck` : 'Center card'));
      felt.appendChild(this.opponentsRow(others, symbols, state.mode === 'well'));
      if (mine?.top) {
        const wrap = el('div', 'dbl-seat me');
        wrap.appendChild(el('div', 'dbl-center-label', 'Your card'));
        wrap.appendChild(this.cardEl(mine.top, symbols, {
          pick: true, locked, onPick: (sym) => this.api.send('claim', { symbol: sym }),
        }));
        wrap.appendChild(el('div', 'dbl-badge',
          `${mine.cards} card${mine.cards === 1 ? '' : 's'}${state.mode === 'well' ? ' left' : ''}`));
        felt.appendChild(wrap);
      }
    } else if (state.mode === 'gift') {
      felt.appendChild(this.centerBlock(state, symbols, `${state.deck} in the deck`));
      const row = el('div', 'dbl-row');
      for (const p of others) {
        const wrap = el('div', 'dbl-seat');
        wrap.appendChild(this.seatHead(p));
        if (p.top) {
          wrap.appendChild(this.cardEl(p.top, symbols, {
            pick: true, locked, onPick: (sym) => this.api.send('claim', { symbol: sym, target: p.id }),
          }));
        }
        wrap.appendChild(el('div', 'dbl-badge', `${p.cards} cards`));
        row.appendChild(wrap);
      }
      felt.appendChild(row);
      if (mine?.top) {
        const wrap = el('div', 'dbl-seat me');
        wrap.appendChild(el('div', 'dbl-center-label', 'Your card'));
        wrap.appendChild(this.cardEl(mine.top, symbols));
        wrap.appendChild(el('div', 'dbl-badge', `${mine.cards} cards`));
        felt.appendChild(wrap);
      }
    } else if (state.mode === 'catch') {
      felt.appendChild(this.centerBlock(state, symbols, `${state.deck} in the deck`));
      const row = el('div', 'dbl-row');
      (state.periph || []).forEach((card, idx) => {
        const wrap = el('div', 'dbl-seat');
        wrap.appendChild(this.cardEl(card, symbols, {
          pick: true, locked, onPick: (sym) => this.api.send('claim', { symbol: sym, target: idx }),
        }));
        row.appendChild(wrap);
      });
      felt.appendChild(row);
      felt.appendChild(this.scoreRow(state));
    } else if (state.mode === 'potato') {
      // One full-width band per player: hands grow downward only, so claims
      // moving piles around never reflow the table sideways.
      const col = el('div', 'dbl-potato');
      for (const p of state.players || []) {
        const wrap = el('div', 'dbl-seat' + (p.id === me ? ' me' : ''));
        wrap.appendChild(this.seatHead(p));
        const handRow = el('div', 'dbl-hand');
        for (const card of p.hand || []) {
          handRow.appendChild(p.id === me
            ? this.cardEl(card, symbols)
            : this.cardEl(card, symbols, {
              pick: true, locked, onPick: (sym) => this.api.send('claim', { symbol: sym, target: p.id }),
            }));
        }
        wrap.appendChild(handRow);
        wrap.appendChild(el('div', 'dbl-badge', `${p.cards} cards · ${p.losses} lost`));
        col.appendChild(wrap);
      }
      felt.appendChild(col);
    }

    if (state.spectators?.length) {
      felt.appendChild(el('p', 'dbl-badge',
        `${state.spectators.length} player${state.spectators.length === 1 ? '' : 's'} joining next game`));
    }
    box.appendChild(felt);
    return box;
  }

  centerBlock(state, symbols, label = 'Center card') {
    const wrap = el('div', 'dbl-seat');
    wrap.appendChild(el('div', 'dbl-center-label', label));
    if (state.center) wrap.appendChild(this.cardEl(state.center, symbols));
    return wrap;
  }

  opponentsRow(others, symbols, countsLeft = false) {
    const row = el('div', 'dbl-row');
    for (const p of others) {
      const wrap = el('div', 'dbl-seat');
      wrap.appendChild(this.seatHead(p));
      if (p.top) wrap.appendChild(this.cardEl(p.top, symbols, { small: true }));
      wrap.appendChild(el('div', 'dbl-badge',
        `${p.cards} card${p.cards === 1 ? '' : 's'}${countsLeft ? ' left' : ''}`));
      row.appendChild(wrap);
    }
    return row;
  }

  scoreRow(state) {
    const row = el('div', 'dbl-row');
    for (const p of state.players || []) {
      const wrap = el('div', 'dbl-seat');
      wrap.appendChild(this.seatHead(p));
      wrap.appendChild(el('div', 'dbl-badge', `${p.cards} grabbed`));
      row.appendChild(wrap);
    }
    return row;
  }

  seatHead(p) {
    const who = el('div', 'dbl-who');
    const dot = el('span', 'pip');
    dot.style.background = this.api.colorOf(p.id) || '#5b6474';
    who.append(dot, el('span', null, this.api.nameOf(p.id) || '?'));
    return who;
  }

  // A card: symbol 0 in the center, 1–7 around it, each tilted and sized by
  // the card's stable seed. `pick` makes the symbols claim buttons.
  cardEl(card, symbols, { pick = false, locked = false, small = false, onPick } = {}) {
    measureGlyphFit(symbols);
    const seed = cardSeed(card);
    const box = el('div', 'dbl-card' + (small ? ' small' : '') + (pick ? ' pick' : '') + (locked ? ' locked' : ''));
    card.forEach((sym, k) => {
      const node = pick
        ? el('button', 'dbl-sym', symbols[sym] ?? '·')
        : el('span', 'dbl-static', symbols[sym] ?? '·');
      if (pick) {
        node.type = 'button';
        if (locked) node.disabled = true;
        else node.addEventListener('click', () => onPick(sym));
      }
      const [x, y] = symPos(k);
      const { tilt, sz } = symVars(seed, k);
      const fit = glyphFit?.[sym] ?? { fx: 0.78, dx: 0, dy: 0 };
      node.style.left = `${x}%`;
      node.style.top = `${y}%`;
      node.style.setProperty('--tilt', `${tilt}deg`);
      node.style.setProperty('--sz', String(sz));
      node.style.setProperty('--fx', fit.fx.toFixed(4));
      // Ink-center correction in cqw (fraction of the box × box size).
      node.style.setProperty('--dx', (fit.dx * sz).toFixed(3));
      node.style.setProperty('--dy', (fit.dy * sz).toFixed(3));
      box.appendChild(node);
    });
    return box;
  }

  // ---------- over ----------

  buildOver(state) {
    const box = el('div', 'tbl over');
    const lookups = this.lookups();
    celebrate(state.winners, this.api.me, 'dobble');
    const winnerNames = (state.winners || []).map((id) => lookups.nameOf(id)).filter(Boolean);
    let title;
    if (!state.winners?.length) title = '💀 Nobody spotted a single match';
    else if (state.winners.includes(this.api.me)) title = '🏆 You win!';
    else title = `🏆 ${winnerNames.join(' & ')} win${state.winners.length > 1 ? '' : 's'}!`;
    box.appendChild(el('h2', 'tbl-title ' + (state.winners?.length ? 'win' : 'lose'), title));
    box.appendChild(standingsList({ entries: state.standings, winners: state.winners, lookups, unit: state.unit || 'cards' }));
    box.appendChild(el('p', 'hm-hint', 'Vote below on what happens next.'));
    return box;
  }

  destroy() {
    clearTimeout(this._lockT);
    this._lockState = null;
    this._lockFreeAt = 0;
    super.destroy();
  }
}
