// Reusable building blocks for game UIs (client side). Rendering is strictly
// textContent/DOM APIs — remote strings never touch innerHTML.

// Tiny DOM helper: el('div', 'cls', 'text')
export function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}

// A–Z keyboard grid. usedCorrect/usedWrong: Sets for coloring; disabled turns
// every key off (e.g. not your turn). onPick(letter) fires on click.
export function letterGrid({ usedCorrect = new Set(), usedWrong = new Set(), disabled = false, onPick }) {
  const grid = el('div', 'letter-grid');
  grid.setAttribute('aria-label', 'Letter keyboard');
  for (let i = 0; i < 26; i++) {
    const letter = String.fromCharCode(65 + i);
    const btn = el('button', 'key', letter);
    btn.type = 'button';
    if (usedCorrect.has(letter)) btn.classList.add('hit');
    else if (usedWrong.has(letter)) btn.classList.add('miss');
    btn.disabled = disabled || usedCorrect.has(letter) || usedWrong.has(letter);
    btn.addEventListener('click', () => onPick(letter));
    grid.appendChild(btn);
  }
  return grid;
}

// Big word display: '_' → blank tiles, spaces → gaps.
export function wordDisplay(masked) {
  const wrap = el('div', 'word-display');
  for (const ch of masked) {
    if (ch === ' ') wrap.appendChild(el('span', 'word-gap'));
    else wrap.appendChild(el('span', ch === '_' ? 'tile blank' : 'tile', ch));
  }
  return wrap;
}

// Row of small colored dots, one per player id (votes, turn orders, ...).
export function pipsRow(ids, { colorOf, nameOf }) {
  const row = el('div', 'game-card-pips');
  for (const id of ids) {
    const pip = el('span', 'pip');
    pip.style.background = (colorOf && colorOf(id)) || '#5b6474';
    pip.title = (nameOf && nameOf(id)) || 'Player';
    row.appendChild(pip);
  }
  return row;
}

// Keep only the characters a secret word may contain, uppercased, capped.
export function filterWordInput(value, max = 24) {
  return value.toUpperCase().replace(/[^A-Z '\-]/g, '').slice(0, max);
}

// ---------- cards (blackjack & poker) ----------

const SUIT_CHAR = { S: '♠', H: '♥', D: '♦', C: '♣' };

// One playing card from a code like '10H'; null/undefined renders the back.
export function cardEl(code) {
  if (!code) return el('div', 'tbl-card back');
  const rank = code.slice(0, -1);
  const suit = code.slice(-1);
  const c = el('div', 'tbl-card ' + (suit === 'H' || suit === 'D' ? 'red' : 'blk'));
  c.append(el('span', 'tbl-card-rank', rank), el('span', 'tbl-card-suit', SUIT_CHAR[suit] || '?'));
  return c;
}

// Round result badge, e.g. resultBadge('blackjack', 15, BJ_LABELS).
// map: outcome -> [cssClass, labelText]. NOTE: avoid a bare 'bj' class — it
// would also match the `.tbl` root container styles. (See blackjack.)
export function resultBadge(outcome, delta, map) {
  const [cls, label] = map[outcome] || ['', outcome];
  const d = delta > 0 ? ` +${delta}` : delta < 0 ? ` ${delta}` : '';
  return el('div', 'tbl-result ' + cls, label + d);
}

// ---------- settings screen (shared by the table games) ----------

// <select> that reports its new value on change.
export function selectControl(options, current, onChange) {
  const sel = el('select');
  for (const { v, label } of options) {
    const opt = el('option', null, label);
    opt.value = String(v);
    if (String(current) === String(v)) opt.selected = true;
    sel.appendChild(opt);
  }
  sel.addEventListener('change', () => onChange(sel.value));
  return sel;
}

// <input type=number> that reports its new value on change.
export function numberControl({ value, min, max, step, onChange }) {
  const input = el('input');
  input.type = 'number';
  if (min !== undefined) input.min = String(min);
  if (max !== undefined) input.max = String(max);
  if (step !== undefined) input.step = String(step);
  input.value = String(value);
  input.addEventListener('change', () => onChange(input.value));
  return input;
}

// The "configure the table, then everyone readies up" screen.
// rows: [{ label, control }]; notes: optional how-to-play lines rendered
// between the subtitle and the settings grid; ready: { ids, players, amReady, onToggle, lookups }.
export function settingsScreen({ title, subtitle, rows, ready, notes }) {
  const box = el('div', 'tbl settings');
  box.appendChild(el('h2', 'tbl-title', title));
  box.appendChild(el('p', 'tbl-sub', subtitle));
  if (notes?.length) {
    const wrap = el('div', 'tbl-notes');
    for (const note of notes) {
      if (typeof note === 'string') {
        wrap.appendChild(el('p', 'tbl-note', note));
        continue;
      }
      // { title, text } — title on its own line, then each sentence of the
      // description on its own line.
      const p = el('p', 'tbl-note');
      p.appendChild(el('span', 'tbl-note-title', note.title));
      for (const sentence of note.text.split(/(?<=[.!?])\s+/).filter(Boolean)) {
        p.appendChild(el('span', 'tbl-note-line', sentence));
      }
      wrap.appendChild(p);
    }
    box.appendChild(wrap);
  }
  const grid = el('div', 'tbl-settings-grid');
  for (const { label, control } of rows) {
    const r = el('div', 'tbl-setting');
    r.append(el('label', null, label), control);
    grid.appendChild(r);
  }
  box.appendChild(grid);

  const readyWrap = el('div', 'tbl-ready');
  const btn = el('button', 'tbl-ready-btn ' + (ready.amReady ? 'on' : 'off'),
    ready.amReady ? '✓ Ready — click to back out' : "I'm ready");
  btn.type = 'button';
  btn.addEventListener('click', ready.onToggle);
  readyWrap.appendChild(btn);
  readyWrap.appendChild(pipsRow(ready.ids, ready.lookups));
  readyWrap.appendChild(el('div', 'tbl-ready-status', `${ready.ids.length}/${ready.players} ready`));
  box.appendChild(readyWrap);
  return box;
}

// Final standings list (place medal, pip, name, score). `unit` labels the
// score (chips for the chip games, books for Go Fish).
export function standingsList({ entries, winners, lookups, unit = 'chips' }) {
  const list = el('ul', 'tbl-standings');
  for (const e of entries || []) {
    const li = el('li', (winners || []).includes(e.id) ? 'winner' : '');
    li.appendChild(el('span', 'tbl-place',
      e.place === 1 ? '🥇' : e.place === 2 ? '🥈' : e.place === 3 ? '🥉' : `${e.place}.`));
    const dot = el('span', 'pip');
    dot.style.background = lookups.colorOf(e.id) || '#5b6474';
    li.append(dot, el('span', 'tbl-name', lookups.nameOf(e.id) || '?'));
    li.appendChild(el('span', 'tbl-chips', `${e.chips} ${unit}`));
    list.appendChild(li);
  }
  return list;
}

// ---------- base class for table-game UIs ----------

// Handles the two things every table game needs: parking incoming states
// while the user is typing in a settings input (they'd be re-rendered away
// otherwise), and a self-updating header timer badge.
export class TableUi {
  // api: { me, nameOf(id), colorOf(id), send(action, data), showLobby() }
  constructor({ root, api }) {
    this.root = root;
    this.api = api;
    this.state = null;
    this.pending = null; // state parked while the user types in settings
    this._rendering = false;
    this._onBlur = () => {
      queueMicrotask(() => {
        if (this.pending && !this._rendering) this.render(this.pending);
      });
    };
    root.addEventListener('focusout', this._onBlur);
    this.timer = setInterval(() => this.tickTimer(), 500);
  }

  destroy() {
    clearInterval(this.timer);
    this.root.removeEventListener('focusout', this._onBlur);
    this.root.textContent = '';
    this.state = null;
    this.pending = null;
  }

  render(state) {
    const ae = document.activeElement;
    if (
      state.phase === 'settings' && !this._rendering && ae &&
      this.root.contains(ae) && (ae.tagName === 'INPUT' || ae.tagName === 'SELECT')
    ) {
      this.pending = state;
      return;
    }
    this.pending = null;
    this._rendering = true;
    try {
      this.state = state;
      this.root.textContent = '';
      this.root.appendChild(this.build(state));
    } finally {
      this._rendering = false;
    }
  }

  build(state) { // eslint-disable-line no-unused-vars
    throw new Error('game UI must implement build(state)');
  }

  lookups() {
    return { colorOf: (id) => this.api.colorOf(id), nameOf: (id) => this.api.nameOf(id) };
  }

  timerNode(state) {
    const node = el('span', 'tbl-timer');
    if (state.deadline) {
      const left = Math.max(0, Math.ceil((state.deadline - Date.now()) / 1000));
      node.textContent = `⏱ ${left}s`;
    }
    return node;
  }

  tickTimer() {
    const node = this.root.querySelector('.tbl-timer');
    if (!node || !this.state?.deadline) return;
    const left = Math.max(0, Math.ceil((this.state.deadline - Date.now()) / 1000));
    node.textContent = left > 0 ? `⏱ ${left}s` : '⏱ …';
  }
}
