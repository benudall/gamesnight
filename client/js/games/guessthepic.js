// Guess the pic client: skribbl-style drawing & guessing. One player draws a
// secret word on a live canvas; everyone else types guesses. Guesses, "close!"
// nudges, correct-guess banners and hint letters arrive as `gameEvent`
// broadcasts; full views only arrive on actions that change visible state
// (settings, word picked, correct guess, turn end) and on join/resync.
//
// The canvas engine is the Free Draw one (strokes painted locally the instant
// the pointer moves, server echo merged into a stroke mirror, flood fills and
// shapes replayed in draw order) — restricted to the artist while their turn
// runs. Every turn bumps `turnId`, which wipes the canvas for everyone.
import { el, selectControl, settingsScreen, standingsList, wordDisplay } from './shared.js';

const REF_WIDTH = 1000;
const CANVAS_BG = '#ffffff';
const MIN_DIST = 0.0025;
const SIZE_MIN = 2;
const SIZE_MAX = 48;
const FILL_MATCH = 32;
const FEED_MAX = 40;
// Same palette as Free Draw: player colors + black first, white (the eraser
// that paints paper-white) last.
const COLORS = [
  '#000000', '#e63946', '#f77f00', '#ffd166', '#06d6a0', '#118ab2',
  '#3a86ff', '#9b5de5', '#f15bb5', '#8d6e63', '#64748b', '#00bbf9', '#2b9348', '#ffffff',
];

export class GuessThePicUi {
  constructor({ root, api }) {
    this.root = root;
    this.api = api;
    this.state = null;
    this.pending = null;      // settings state parked while the user edits
    this._rendering = false;
    this._onBlur = () => {
      queueMicrotask(() => {
        if (this.pending && !this._rendering) this.render(this.pending);
      });
    };
    root.addEventListener('focusout', this._onBlur);
    this.timer = setInterval(() => this.tickTimer(), 500);

    this.strokes = [];  // mirror of the server's stroke list for this turn
    this.byId = new Map();
    this.tool = { color: api.colorOf(api.me) || COLORS[0], size: 10, mode: 'brush' };
    this.live = null;
    this.shape = null;
    this.previewBase = null;
    this.pointerId = null;
    this.seq = 0;
    this.buffer = [];
    this.flushRaf = null;
    this.canvasTurn = null; // turnId the canvas currently shows
    this.feed = [];         // guess-feed entries, newest last
    this.shell = null;      // the live-phase shell, built once per session
    this.canvas = null;
    this.g = null;
    this.ink = null;
    this.ig = null;
    this.mask = null;
    this.mg = null;
    this.seqSeen = 0;
    this.resizeObs = null;
    this.colorBtns = new Map();
  }

  destroy() {
    this.stopFlush();
    clearInterval(this.timer);
    if (this.resizeObs) this.resizeObs.disconnect();
    this.root.removeEventListener('focusout', this._onBlur);
    this.root.textContent = '';
    this.state = null;
    this.pending = null;
    this.strokes = [];
    this.byId.clear();
    this.live = null;
    this.shape = null;
    this.previewBase = null;
    this.feed = [];
    this.shell = null;
    this.canvas = null;
    this.g = null;
    this.ink = null;
    this.ig = null;
    this.mask = null;
    this.mg = null;
    this.seqSeen = 0;
    this.canvasTurn = null;
    this.resizeObs = null;
  }

  // ---------- render dispatch ----------

  render(state) {
    if (state.phase === 'settings') {
      this.renderSettings(state);
      return;
    }
    this.pending = null;
    if (state.phase === 'over') {
      this.renderOver(state);
      return;
    }
    // Live phases (choosing / drawing / turnEnd): the shell is built once and
    // updated in place so the canvas, feed and input never flicker.
    if (!this.shell) this.buildShell();
    this.update(state);
  }

  // ---------- settings phase ----------

  renderSettings(state) {
    // Park incoming states while the user is editing a control (same trick as
    // the table games) — a re-render would otherwise rebuild under them.
    const ae = document.activeElement;
    if (!this._rendering && ae && this.root.contains(ae) &&
        (ae.tagName === 'INPUT' || ae.tagName === 'SELECT')) {
      this.pending = state;
      return;
    }
    this.pending = null;
    this._rendering = true;
    try {
      this.state = state;
      this.root.textContent = '';
      const s = state.settings;
      const send = (key) => (value) => this.api.send('setSettings', { settings: { [key]: value } });
      const rows = [
        { label: 'Draw time', control: selectControl(
          [30, 40, 60, 80, 100, 120, 150, 180].map((v) => ({ v, label: `${v} seconds` })), s.drawTime, send('drawTime')) },
        { label: 'Rounds', control: selectControl(
          [1, 2, 3, 4, 5, 6, 7, 8].map((v) => ({ v, label: v === 1 ? '1 round' : `${v} rounds` })), s.rounds, send('rounds')) },
        { label: 'Words to pick from', control: selectControl(
          [1, 2, 3, 4, 5].map((v) => ({ v, label: String(v) })), s.choices, send('choices')) },
        { label: 'Hints shown', control: selectControl(
          [0, 1, 2, 3, 4, 5].map((v) => ({ v, label: v === 0 ? 'None' : v === 1 ? '1 letter' : `${v} letters` })), s.hints, send('hints')) },
      ];
      this.root.appendChild(settingsScreen({
        title: '🖼 Guess the pic — settings',
        subtitle: 'Take turns drawing a secret word while everyone guesses. Anyone can tweak; the game starts when everyone is ready.',
        rows,
        ready: {
          ids: Object.keys(state.ready || {}),
          players: state.players,
          amReady: !!state.ready[this.api.me],
          onToggle: () => this.api.send('ready'),
          lookups: this.lookups(),
        },
      }));
    } finally {
      this._rendering = false;
    }
  }

  // ---------- results ----------

  renderOver(state) {
    this._rendering = true;
    try {
      this.state = state;
      this.root.textContent = '';
      const result = state.result || { entries: [], winners: [] };
      const win = result.winners.includes(this.api.me);
      const names = result.winners.map((id) => this.api.nameOf(id) || '?').join(' & ');
      const box = el('div', 'guessthepic over');
      box.appendChild(el('h2', 'gp-title ' + (names ? 'win' : 'lose'), names ? `🏆 ${names}` : 'Game over!'));
      box.appendChild(el('p', 'gp-sub', win ? 'You guessed your way to the top!' : 'All pictures drawn — most points wins.'));
      box.appendChild(standingsList({
        entries: result.entries.map((e) => ({ ...e, chips: e.score })),
        winners: result.winners,
        lookups: this.lookups(),
        unit: 'pts',
      }));
      box.appendChild(el('p', 'gp-hint', 'Vote below on what happens next.'));
      this.root.appendChild(box);
    } finally {
      this._rendering = false;
    }
  }

  // ---------- live shell ----------

  buildShell() {
    // The settings screen (or a stale view) may still be in the root when
    // the first live state arrives — clear it before appending the shell.
    this.root.textContent = '';
    const box = el('div', 'guessthepic play');
    const head = el('div', 'gp-head');
    head.appendChild(el('h2', 'gp-title', '🖼 Guess the pic'));
    this.roundNode = el('span', 'gp-round');
    head.appendChild(this.roundNode);
    this.statusNode = el('span', 'gp-status');
    head.appendChild(this.statusNode);
    head.appendChild(this.timerNode());
    box.appendChild(head);

    const wrap = el('div', 'fd-canvaswrap');
    this.canvas = document.createElement('canvas');
    this.canvas.className = 'fd-canvas';
    this.canvas.addEventListener('pointerdown', (e) => this.onDown(e));
    this.canvas.addEventListener('pointermove', (e) => this.onMove(e));
    this.canvas.addEventListener('pointerup', (e) => this.onUp(e));
    this.canvas.addEventListener('pointercancel', (e) => this.onCancel(e));
    wrap.appendChild(this.canvas);
    box.appendChild(wrap);

    // Artist toolbar (hidden unless it is your turn to draw).
    this.toolbar = el('div', 'fd-toolbar');
    const row1 = el('div', 'fd-row fd-row-tools');
    const colors = el('div', 'fd-colors');
    for (const c of COLORS) {
      const b = el('button', 'fd-color');
      b.type = 'button';
      b.style.background = c;
      b.title = 'Draw in this color';
      b.setAttribute('aria-label', 'Color ' + c);
      b.addEventListener('click', () => this.setTool({ color: c }));
      this.colorBtns.set(c, b);
      colors.appendChild(b);
    }
    row1.appendChild(colors);

    this.customColor = null;
    const custom = el('button', 'fd-color fd-color-custom');
    custom.type = 'button';
    custom.title = 'Custom color';
    custom.setAttribute('aria-label', 'Custom color');
    custom.addEventListener('click', () => {
      if (this.customColor) this.setTool({ color: this.customColor });
      this.customPicker.click();
    });
    this.customPicker = el('input', 'fd-color-picker');
    this.customPicker.type = 'color';
    this.customPicker.value = '#e91e63';
    this.customPicker.setAttribute('aria-label', 'Pick a custom color');
    this.customPicker.addEventListener('input', () => {
      this.customColor = this.customPicker.value.toLowerCase();
      custom.style.background = this.customColor;
      this.setTool({ color: this.customColor });
    });
    this.customBtn = custom;
    colors.append(custom, this.customPicker);

    const row2 = el('div', 'fd-row fd-row-actions');
    this.sizeSlider = el('input', 'fd-size-slider');
    this.sizeSlider.type = 'range';
    this.sizeSlider.min = String(SIZE_MIN);
    this.sizeSlider.max = String(SIZE_MAX);
    this.sizeSlider.step = '1';
    this.sizeSlider.value = String(this.tool.size);
    this.sizeSlider.title = 'Brush thickness';
    this.sizeSlider.setAttribute('aria-label', 'Brush thickness');
    this.sizeSlider.addEventListener('input', () => this.setTool({ size: Number(this.sizeSlider.value) }));
    this.sizeVal = el('span', 'fd-size-val', `${this.tool.size}px`);
    const preview = el('span', 'fd-preview');
    this.previewDot = el('span', 'fd-preview-dot');
    preview.appendChild(this.previewDot);
    row2.append(preview, this.sizeSlider, this.sizeVal);

    const modes = el('div', 'fd-modes');
    this.modeBtns = new Map();
    for (const [mode, label, title] of [
      ['brush', '🖌', 'Brush: draw freehand'],
      ['fill', '🪣', 'Fill: flood every contiguous pixel of the tapped color'],
      ['line', '╱', 'Line: drag from one point to another'],
      ['square', '▭', 'Square: drag corner to corner'],
      ['circle', '◯', 'Circle: drag corner to corner'],
    ]) {
      const b = el('button', 'fd-tool', label);
      b.type = 'button';
      b.title = title;
      b.setAttribute('aria-label', mode + ' tool');
      b.addEventListener('click', () => this.setTool({ mode }));
      this.modeBtns.set(mode, b);
      modes.appendChild(b);
    }
    row2.appendChild(modes);

    const undoBtn = el('button', 'fd-tool', '↩ Undo');
    undoBtn.type = 'button';
    undoBtn.title = 'Remove your last stroke';
    undoBtn.addEventListener('click', () => this.api.send('undo'));
    row2.appendChild(undoBtn);

    this.toolbar.append(row1, row2);
    box.appendChild(this.toolbar);

    // Word display + word choices + guess input.
    const wordRow = el('div', 'gp-wordrow');
    this.choicesNode = el('div', 'gp-choices');
    wordRow.appendChild(this.choicesNode);
    this.wordNode = el('div', 'gp-word');
    wordRow.appendChild(this.wordNode);
    this.gainsNode = el('div', 'gp-gains');
    wordRow.appendChild(this.gainsNode);
    this.guessForm = el('form', 'gp-guessrow');
    this.guessInput = el('input', 'gp-guess-input');
    this.guessInput.type = 'text';
    this.guessInput.maxLength = '40';
    this.guessInput.autocomplete = 'off';
    this.guessInput.placeholder = 'Type your guess…';
    this.guessInput.setAttribute('aria-label', 'Your guess');
    const guessBtn = el('button', 'gp-guess-btn', 'Guess');
    guessBtn.type = 'submit';
    this.guessForm.append(this.guessInput, guessBtn);
    this.guessForm.addEventListener('submit', (e) => {
      e.preventDefault();
      const text = this.guessInput.value.trim();
      if (!text) return;
      this.api.send('guess', { text });
      this.guessInput.value = '';
      this.guessInput.focus();
    });
    wordRow.appendChild(this.guessForm);
    box.appendChild(wordRow);

    // Guess feed + score strip.
    this.feedNode = el('div', 'gp-feed');
    this.feedNode.setAttribute('aria-live', 'polite');
    box.appendChild(this.feedNode);
    this.scoresNode = el('div', 'gp-scores');
    box.appendChild(this.scoresNode);

    box.appendChild(el('p', 'gp-hint',
      'Guesses live here while the artist draws — first correct guess scores the most, later ones score less, and the artist earns the average of their guessers.'));

    this.root.appendChild(box);
    this.shell = box;

    this.g = this.canvas.getContext('2d', { willReadFrequently: true });
    this.ink = document.createElement('canvas');
    this.ig = this.ink.getContext('2d', { willReadFrequently: true });
    this.mask = document.createElement('canvas');
    this.mg = this.mask.getContext('2d', { willReadFrequently: true });
    this.resizeObs = new ResizeObserver(() => this.resize());
    this.resizeObs.observe(this.canvas);
    this.syncToolButtons();
    this.resize();
  }

  timerNode() {
    const node = el('span', 'tbl-timer gp-timer');
    return node;
  }

  tickTimer() {
    const node = this.root.querySelector('.tbl-timer');
    if (!node || !this.state?.deadline) return;
    const left = Math.max(0, Math.ceil((this.state.deadline - Date.now()) / 1000));
    node.textContent = left > 0 ? `⏱ ${left}s` : '⏱ …';
  }

  lookups() {
    return { colorOf: (id) => this.api.colorOf(id), nameOf: (id) => this.api.nameOf(id) };
  }

  amDrawer(state = this.state) {
    return !!state && state.drawer === this.api.me;
  }

  // ---------- live update ----------

  update(state) {
    const prevTurn = this.canvasTurn;
    this.state = state;
    if (state.turnId !== prevTurn) {
      // New turn: wipe the canvas mirror, the feed and the undo stamps.
      this.canvasTurn = state.turnId;
      this.strokes = [];
      this.byId.clear();
      this.seqSeen = 0;
      this.seq = 0;
      this.feed = [];
      this.renderFeed();
    }
    this.strokes = Array.isArray(state.strokes) ? state.strokes : [];
    this.byId = new Map(this.strokes.map((s) => [s.id, s]));
    if (state.undoes) this.seqSeen = Math.max(this.seqSeen, state.undoes);

    // Header.
    const roundTxt = state.rounds > 0 ? `Round ${state.round}/${state.rounds}` : `Round ${state.round}`;
    this.roundNode.textContent = roundTxt;
    this.updateStatus(state);

    // Toolbar: only the artist, only while drawing.
    const showToolbar = state.phase === 'drawing' && this.amDrawer(state);
    this.toolbar.classList.toggle('hidden', !showToolbar);
    if (showToolbar) this.syncToolButtons();

    // Word choices (the artist picks one while everyone waits).
    this.choicesNode.textContent = '';
    if (state.phase === 'choosing' && this.amDrawer(state) && Array.isArray(state.choices)) {
      for (const word of state.choices) {
        const b = el('button', 'gp-choice', word);
        b.type = 'button';
        b.addEventListener('click', () => this.api.send('pickWord', { word }));
        this.choicesNode.appendChild(b);
      }
    }

    // Word display.
    this.wordNode.textContent = '';
    if (state.word) {
      this.wordNode.appendChild(wordDisplay(state.word));
    } else if (state.phase === 'drawing' || state.phase === 'turnEnd') {
      this.wordNode.appendChild(wordDisplay(state.masked || ''));
    }

    // Turn-end gains: who scored what this picture.
    this.gainsNode.textContent = '';
    if (state.phase === 'turnEnd' && state.gains) {
      const rows = Object.entries(state.gains)
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
      for (const [id, pts] of rows) {
        const li = el('li', 'gp-gain');
        const dot = el('span', 'pip');
        dot.style.background = this.api.colorOf(id) || '#5b6474';
        dot.title = this.api.nameOf(id) || 'Player';
        li.append(dot,
          el('span', 'gp-gain-name', id === this.api.me ? 'You' : (this.api.nameOf(id) || '?')),
          el('span', 'gp-gain-pts', `+${pts}`));
        this.gainsNode.appendChild(li);
      }
    }

    // Guess input: guessers while drawing, until they got the word.
    const canGuess = state.phase === 'drawing' && !this.amDrawer(state) && !state.word;
    this.guessForm.classList.toggle('hidden', !canGuess);
    if (canGuess) {
      this.guessInput.disabled = false;
      this.guessInput.placeholder = 'Type your guess…';
    }

    // Scores strip.
    this.renderScores(state);
    this.redraw();
  }

  updateStatus(state) {
    const name = this.api.nameOf(state.drawer) || 'Someone';
    let text = '';
    if (state.phase === 'choosing') {
      text = this.amDrawer(state) ? 'Pick a word to draw!' : `${name} is choosing a word…`;
    } else if (state.phase === 'drawing') {
      if (this.amDrawer(state)) text = 'Draw the word — no letters, no numbers!';
      else if (state.word) text = '🎉 You got it! Watch the others guess.';
      else text = 'Guess the word!';
    } else if (state.phase === 'turnEnd') {
      text = 'The word is revealed — next artist up soon…';
    }
    this.statusNode.textContent = text;
    this.statusNode.className = 'gp-status' +
      (this.amDrawer(state) && state.phase === 'drawing' ? ' drawing' : '');
  }

  renderScores(state) {
    this.scoresNode.textContent = '';
    const entries = Object.entries(state.scores || {})
      .map(([id, score]) => ({ id, score }))
      .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
    const guessed = new Set(state.guessedIds || []);
    for (const e of entries) {
      const row = el('span', 'gp-score' + (e.id === this.api.me ? ' me' : ''));
      const dot = el('span', 'pip');
      dot.style.background = this.api.colorOf(e.id) || '#5b6474';
      dot.title = this.api.nameOf(e.id) || 'Player';
      row.appendChild(dot);
      row.appendChild(el('span', 'gp-score-name', e.id === this.api.me ? 'You' : (this.api.nameOf(e.id) || '?')));
      if (e.id === state.drawer) row.appendChild(el('span', 'gp-badge', '✏ drawing'));
      if (guessed.has(e.id) && state.phase === 'drawing') row.appendChild(el('span', 'gp-badge got', '✓'));
      row.appendChild(el('span', 'gp-score-pts', String(e.score)));
      this.scoresNode.appendChild(row);
    }
  }

  // ---------- guess feed ----------

  renderFeed() {
    this.feedNode.textContent = '';
    for (const f of this.feed) this.feedNode.appendChild(this.feedRow(f));
  }

  feedRow(f) {
    const row = el('div', 'gp-feed-row' + (f.cls ? ' ' + f.cls : ''));
    const dot = el('span', 'pip');
    dot.style.background = this.api.colorOf(f.id) || '#5b6474';
    row.appendChild(dot);
    row.appendChild(el('span', 'gp-feed-name', this.api.nameOf(f.id) || f.name || '?'));
    if (f.text !== undefined) row.appendChild(el('span', 'gp-feed-text', f.text));
    if (f.label) row.appendChild(el('span', 'gp-feed-label', f.label));
    return row;
  }

  pushFeed(entry) {
    this.feed.push(entry);
    if (this.feed.length > FEED_MAX) this.feed.splice(0, this.feed.length - FEED_MAX);
    this.feedNode.appendChild(this.feedRow(entry));
    while (this.feedNode.children.length > FEED_MAX) this.feedNode.firstChild.remove();
    this.feedNode.scrollTop = this.feedNode.scrollHeight;
  }

  // ---------- canvas plumbing (Free Draw engine) ----------

  setTool(patch) {
    Object.assign(this.tool, patch);
    this.syncToolButtons();
  }

  syncToolButtons() {
    for (const [c, b] of this.colorBtns) b.classList.toggle('selected', this.tool.color === c);
    this.customBtn.classList.toggle('selected', this.tool.color === this.customColor);
    const mode = this.tool.mode || 'brush';
    for (const [m, b] of this.modeBtns) b.classList.toggle('selected', m === mode);
    if (this.canvas) this.canvas.style.cursor = mode === 'brush' ? '' : 'crosshair';
    this.updateSizeUi();
  }

  updateSizeUi() {
    if (!this.sizeSlider) return;
    this.sizeSlider.value = String(this.tool.size);
    this.sizeVal.textContent = `${this.tool.size}px`;
    const d = Math.max(SIZE_MIN, Math.min(SIZE_MAX, this.tool.size));
    this.previewDot.style.width = `${Math.round(d)}px`;
    this.previewDot.style.height = `${Math.round(d)}px`;
    this.previewDot.classList.toggle('outlined', this.tool.color === CANVAS_BG);
    this.previewDot.style.background = this.tool.color;
  }

  resize() {
    const rect = this.canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const dpr = window.devicePixelRatio || 1;
    const w = Math.round(rect.width * dpr);
    const h = Math.round(rect.height * dpr);
    if (this.canvas.width === w && this.canvas.height === h) return;
    this.canvas.width = w;
    this.canvas.height = h;
    this.ink.width = w;
    this.ink.height = h;
    this.mask.width = w;
    this.mask.height = h;
    this.redraw();
  }

  scale() {
    return this.canvas.width / REF_WIDTH;
  }

  redraw() {
    const g = this.g;
    if (!g) return;
    const ig = this.ig;
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.globalCompositeOperation = 'source-over';
    g.fillStyle = CANVAS_BG;
    g.fillRect(0, 0, this.canvas.width, this.canvas.height);
    if (ig) {
      ig.setTransform(1, 0, 0, 1, 0, 0);
      ig.globalCompositeOperation = 'source-over';
      ig.clearRect(0, 0, this.ink.width, this.ink.height);
    }
    const scale = this.scale();
    for (const s of this.strokes) {
      if (s.fill) this.paintFill(s);
      else if (!s.ghost) {
        this.strokeGeom(g, s.pts, this.canvas.width, this.canvas.height, this.paintColor(s), s.size * scale);
        this.inkStroke(s);
      }
    }
  }

  paintColor(s) {
    return s.mode === 'erase' || s.color === CANVAS_BG ? CANVAS_BG : (s.color || COLORS[0]);
  }

  // Dot-or-polyline geometry in a given style, onto any context.
  strokeGeom(c, pts, w, h, color, lineWidth) {
    c.strokeStyle = color;
    c.fillStyle = color;
    c.lineWidth = Math.max(1, lineWidth);
    c.lineCap = 'round';
    c.lineJoin = 'round';
    const X = (p) => p[0] * w;
    const Y = (p) => p[1] * h;
    if (pts.length === 1) {
      c.beginPath();
      c.arc(X(pts[0]), Y(pts[0]), c.lineWidth / 2, 0, Math.PI * 2);
      c.fill();
      return;
    }
    c.beginPath();
    c.moveTo(X(pts[0]), Y(pts[0]));
    for (let i = 1; i < pts.length; i++) c.lineTo(X(pts[i]), Y(pts[i]));
    c.stroke();
  }

  // One segment (or a dot when from/to coincide), current style.
  segmentGeom(c, from, to, w, h) {
    const X = (p) => p[0] * w;
    const Y = (p) => p[1] * h;
    c.beginPath();
    if (from && (from[0] !== to[0] || from[1] !== to[1])) {
      c.moveTo(X(from), Y(from));
      c.lineTo(X(to), Y(to));
      c.stroke();
    } else {
      c.arc(X(to), Y(to), c.lineWidth / 2, 0, Math.PI * 2);
      c.fill();
    }
  }

  inkStroke(s) {
    const ig = this.ig;
    if (!ig || s.fill) return;
    const scale = this.scale();
    const cut = s.mode === 'erase' || s.color === CANVAS_BG;
    ig.strokeStyle = ig.fillStyle = cut ? '#000' : this.paintColor(s);
    ig.lineWidth = Math.max(1, s.size * scale);
    ig.lineCap = 'round';
    ig.lineJoin = 'round';
    ig.globalCompositeOperation = cut ? 'destination-out' : 'source-over';
    this.strokeGeom(ig, s.pts, this.ink.width, this.ink.height, ig.strokeStyle, ig.lineWidth);
    ig.globalCompositeOperation = 'source-over';
  }

  inkSegment(s, from, to) {
    const ig = this.ig;
    if (!ig || s.fill) return;
    const scale = this.scale();
    const cut = s.mode === 'erase' || s.color === CANVAS_BG;
    ig.strokeStyle = ig.fillStyle = cut ? '#000' : this.paintColor(s);
    ig.lineWidth = Math.max(1, s.size * scale);
    ig.lineCap = 'round';
    ig.lineJoin = 'round';
    ig.globalCompositeOperation = cut ? 'destination-out' : 'source-over';
    this.segmentGeom(ig, from, to, this.ink.width, this.ink.height);
    ig.globalCompositeOperation = 'source-over';
  }

  // Undone strokes that were walls when this fill was seeded — see freedraw.
  buildGhosts(s) {
    const mg = this.mg;
    if (!mg) return null;
    const w = this.mask.width, h = this.mask.height;
    if (!w || !h) return null;
    let any = false;
    mg.setTransform(1, 0, 0, 1, 0, 0);
    mg.globalCompositeOperation = 'source-over';
    mg.clearRect(0, 0, w, h);
    const scale = this.scale();
    for (const t of this.strokes) {
      if (t === s) break;
      if (t.fill || !t.ghost || !(t.undoneSeq > s.undoneSeq)) continue;
      any = true;
      mg.strokeStyle = mg.fillStyle = this.paintColor(t);
      mg.lineWidth = Math.max(1, t.size * scale);
      mg.lineCap = 'round';
      mg.lineJoin = 'round';
      this.strokeGeom(mg, t.pts, w, h, mg.strokeStyle, mg.lineWidth);
    }
    if (!any) return null;
    return mg.getImageData(0, 0, w, h).data;
  }

  paintFill(s) {
    const g = this.g;
    if (!g) return;
    const w = this.canvas.width, h = this.canvas.height;
    if (!w || !h) return;
    const [fr, fg, fb] = hexToRgb(s.color || COLORS[0]);
    const sx = Math.min(w - 1, Math.max(0, Math.round(s.pts[0][0] * w)));
    const sy = Math.min(h - 1, Math.max(0, Math.round(s.pts[0][1] * h)));
    const img = g.getImageData(0, 0, w, h);
    const inkD = this.ig ? this.ig.getImageData(0, 0, w, h).data : null;
    const gh = this.buildGhosts(s);
    const fl = this.flood(img.data, gh, sx, sy);
    const d = img.data;
    const paint = (j) => { d[j] = fr; d[j + 1] = fg; d[j + 2] = fb; d[j + 3] = 255; };
    for (let i = 0; i < fl.n; i++) paint(fl.region[i] * 4);
    if (inkD) {
      const { seen } = fl;
      for (let i = 0; i < fl.n; i++) {
        const idx = fl.region[i];
        const x = idx % w, y = (idx / w) | 0;
        for (let dy = -1; dy <= 1; dy++) {
          const ny = y + dy;
          if (ny < 0 || ny >= h) continue;
          for (let dx = -1; dx <= 1; dx++) {
            if (!dx && !dy) continue;
            const nx = x + dx;
            if (nx < 0 || nx >= w) continue;
            const nIdx = ny * w + nx;
            if (seen[nIdx]) continue;
            seen[nIdx] = 1;
            const j = nIdx * 4;
            const a = inkD[j + 3];
            if (!a) continue;
            const f = a / 255, inv = 1 - f;
            d[j] = inkD[j] * f + fr * inv;
            d[j + 1] = inkD[j + 1] * f + fg * inv;
            d[j + 2] = inkD[j + 2] * f + fb * inv;
            d[j + 3] = 255;
          }
        }
      }
    }
    g.putImageData(img, 0, 0);
  }

  flood(d, gh, sx, sy) {
    const w = this.canvas.width, h = this.canvas.height;
    const seedIdx = sy * w + sx;
    const j0 = seedIdx * 4;
    let r0 = d[j0], g0 = d[j0 + 1], b0 = d[j0 + 2];
    if (gh) {
      const a = gh[j0 + 3];
      if (a) {
        const f = a / 255, inv = 1 - f;
        r0 = gh[j0] * f + r0 * inv;
        g0 = gh[j0 + 1] * f + g0 * inv;
        b0 = gh[j0 + 2] * f + b0 * inv;
      }
    }
    const open = (idx) => {
      const j = idx * 4;
      let r = d[j], g = d[j + 1], b = d[j + 2];
      if (gh) {
        const a = gh[j + 3];
        if (a) {
          const f = a / 255, inv = 1 - f;
          r = gh[j] * f + r * inv;
          g = gh[j + 1] * f + g * inv;
          b = gh[j + 2] * f + b * inv;
        }
      }
      return (r > r0 ? r - r0 : r0 - r) + (g > g0 ? g - g0 : g0 - g) +
        (b > b0 ? b - b0 : b0 - b) <= FILL_MATCH;
    };
    const seen = new Uint8Array(w * h);
    const region = new Uint32Array(w * h);
    let n = 0;
    const stack = [[sx, sy]];
    seen[seedIdx] = 1;
    region[n++] = seedIdx;
    while (stack.length) {
      let [x, y] = stack.pop();
      let idx = y * w + x;
      while (x > 0 && !seen[idx - 1] && open(idx - 1)) { x--; idx--; }
      let up = false, down = false;
      while (x < w && !seen[idx] && open(idx)) {
        seen[idx] = 1;
        region[n++] = idx;
        if (y > 0) {
          if (!seen[idx - w] && open(idx - w)) { if (!up) { stack.push([x, y - 1]); up = true; } }
          else up = false;
        }
        if (y < h - 1) {
          if (!seen[idx + w] && open(idx + w)) { if (!down) { stack.push([x, y + 1]); down = true; } }
          else down = false;
        }
        x++; idx++;
      }
    }
    return { seen, region, n };
  }

  drawSegment(s, from, to) {
    const g = this.g;
    if (!g) return;
    const scale = this.scale();
    this.strokeGeom(g, [to], this.canvas.width, this.canvas.height, this.paintColor(s), s.size * scale);
    if (from && (from[0] !== to[0] || from[1] !== to[1])) {
      g.beginPath();
      g.moveTo(from[0] * this.canvas.width, from[1] * this.canvas.height);
      g.lineTo(to[0] * this.canvas.width, to[1] * this.canvas.height);
      g.stroke();
    }
  }

  // ---------- pointer input (artist only) ----------

  canDraw() {
    return !!this.state && this.state.phase === 'drawing' && this.amDrawer() && !!this.g;
  }

  pointOf(e) {
    const rect = this.canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return null;
    const x = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
    const y = Math.min(1, Math.max(0, (e.clientY - rect.top) / rect.height));
    return [Math.round(x * 1000) / 1000, Math.round(y * 1000) / 1000];
  }

  onDown(e) {
    if (this.live || this.shape || !this.canDraw()) return;
    e.preventDefault();
    const pt = this.pointOf(e);
    if (!pt) return;
    this.seq += 1;
    const mode = this.tool.mode || 'brush';
    if (mode === 'fill') {
      const id = `${this.api.me}-${this.seq}`;
      const s = { id, pid: this.api.me, color: this.tool.color, fill: true, pts: [pt], undoneSeq: this.seqSeen };
      this.byId.set(id, s);
      this.strokes.push(s);
      this.paintFill(s);
      this.api.send('fill', { id, pt, color: s.color });
      return;
    }
    if (mode !== 'brush') {
      this.shape = { mode, start: pt, cur: null };
      this.pointerId = e.pointerId;
      this.previewBase = this.g.getImageData(0, 0, this.canvas.width, this.canvas.height);
      try { this.canvas.setPointerCapture(e.pointerId); } catch {}
      return;
    }
    const size = this.tool.size;
    this.live = {
      id: `${this.api.me}-${this.seq}`,
      pid: this.api.me,
      color: this.tool.color,
      size,
      pts: [pt],
    };
    this.pointerId = e.pointerId;
    this.buffer = [];
    try { this.canvas.setPointerCapture(e.pointerId); } catch {}
    this.drawSegment(this.live, null, pt);
    this.inkSegment(this.live, null, pt);
    this.api.send('stroke', {
      id: this.live.id, color: this.live.color, size, points: [pt],
    });
    this.startFlush();
  }

  onMove(e) {
    if (this.shape) {
      if (e.pointerId !== this.pointerId) return;
      const pt = this.pointOf(e);
      if (!pt) return;
      this.shape.cur = pt;
      this.g.putImageData(this.previewBase, 0, 0);
      this.strokeGeom(this.g, this.shapePoints(this.shape.mode, this.shape.start, pt),
        this.canvas.width, this.canvas.height, this.tool.color, this.tool.size * this.scale());
      return;
    }
    if (!this.live || e.pointerId !== this.pointerId) return;
    const pt = this.pointOf(e);
    if (!pt) return;
    const pts = this.live.pts;
    const last = pts[pts.length - 1];
    if (Math.hypot(pt[0] - last[0], pt[1] - last[1]) < MIN_DIST) return;
    pts.push(pt);
    this.buffer.push(pt);
    this.drawSegment(this.live, last, pt);
  }

  onUp(e) {
    if (this.shape) {
      if (e.pointerId !== this.pointerId) return;
      const { mode, start, cur } = this.shape;
      this.endShape();
      this.commitShape(mode, start, cur || start);
      return;
    }
    if (!this.live || e.pointerId !== this.pointerId) return;
    this.flush();
    this.live = null;
    this.pointerId = null;
    this.stopFlush();
    try { this.canvas.releasePointerCapture(e.pointerId); } catch {}
  }

  onCancel(e) {
    if (!this.shape || e.pointerId !== this.pointerId) return;
    this.endShape();
  }

  endShape() {
    const pid = this.pointerId;
    if (this.previewBase) this.g.putImageData(this.previewBase, 0, 0);
    this.previewBase = null;
    this.shape = null;
    this.pointerId = null;
    try { this.canvas.releasePointerCapture(pid); } catch {}
  }

  shapePoints(mode, a, b) {
    const q = (p) => [Math.round(p[0] * 1000) / 1000, Math.round(p[1] * 1000) / 1000];
    if (mode === 'line') return [q(a), q(b)];
    if (mode === 'square') return [q(a), q([b[0], a[1]]), q(b), q([a[0], b[1]]), q(a)];
    const w = this.canvas.width, h = this.canvas.height;
    const cx = ((a[0] + b[0]) / 2) * w, cy = ((a[1] + b[1]) / 2) * h;
    const rx = (Math.abs(b[0] - a[0]) / 2) * w, ry = (Math.abs(b[1] - a[1]) / 2) * h;
    const pts = [];
    for (let i = 0; i <= 28; i++) {
      const t = (i / 28) * 2 * Math.PI;
      pts.push(q([(cx + rx * Math.cos(t)) / w, (cy + ry * Math.sin(t)) / h]));
    }
    return pts;
  }

  commitShape(mode, a, b) {
    if (!this.canDraw()) return;
    let pts = this.shapePoints(mode, a, b);
    if (Math.hypot(b[0] - a[0], b[1] - a[1]) < 0.004) pts = [pts[0]];
    this.seq += 1;
    const id = `${this.api.me}-${this.seq}`;
    const s = { id, pid: this.api.me, color: this.tool.color, size: this.tool.size, pts };
    this.byId.set(id, s);
    this.strokes.push(s);
    this.strokeGeom(this.g, s.pts, this.canvas.width, this.canvas.height, this.paintColor(s), s.size * this.scale());
    this.inkStroke(s);
    this.api.send('stroke', { id, color: s.color, size: s.size, points: pts });
  }

  startFlush() {
    // rAF-paced: one flush per animation frame (~60 Hz) while a stroke is
    // live, so remote viewers see near-continuous lines. rAF also stops
    // ticking when the tab is hidden — buffered points flush on pointerup
    // regardless.
    if (this.flushRaf) return;
    const loop = () => {
      this.flush();
      this.flushRaf = requestAnimationFrame(loop);
    };
    this.flushRaf = requestAnimationFrame(loop);
  }

  stopFlush() {
    if (this.flushRaf) cancelAnimationFrame(this.flushRaf);
    this.flushRaf = null;
  }

  flush() {
    if (!this.live || !this.buffer.length) return;
    const pts = this.buffer;
    this.buffer = [];
    this.api.send('stroke', { id: this.live.id, points: pts });
  }

  // ---------- server events ----------

  onEvent(ev) {
    if (!ev || typeof ev !== 'object') return;
    switch (ev.type) {
      // canvas (Free Draw protocol)
      case 'stroke': {
        const s = ev.stroke;
        if (!s || typeof s.id !== 'string' || this.byId.has(s.id)) return;
        this.byId.set(s.id, s);
        this.strokes.push(s);
        if (s.fill) this.paintFill(s);
        else {
          this.strokeGeom(this.g, s.pts, this.canvas.width, this.canvas.height,
            this.paintColor(s), s.size * this.scale());
          this.inkStroke(s);
        }
        break;
      }
      case 'points': {
        const s = this.byId.get(ev.id);
        if (!s || s.ghost || !Array.isArray(ev.pts) || !ev.pts.length) {
          if (!s) this.api.send('resync');
          return;
        }
        const prev = s.pts[s.pts.length - 1] || null;
        s.pts.push(...ev.pts);
        if (s.pid !== this.api.me) {
          let from = prev;
          for (const p of ev.pts) {
            this.drawSegment(s, from, p);
            from = p;
          }
        }
        let q = prev;
        for (const p of ev.pts) {
          this.inkSegment(s, q, p);
          q = p;
        }
        break;
      }
      case 'undo': {
        if (ev.seq) this.seqSeen = Math.max(this.seqSeen, ev.seq);
        const s = this.byId.get(ev.id);
        if (!s) return;
        if (s.fill) {
          this.byId.delete(ev.id);
          this.strokes = this.strokes.filter((x) => x.id !== ev.id);
        } else {
          s.ghost = true;
          s.undoneSeq = ev.seq || 0;
        }
        this.redraw();
        break;
      }
      case 'drop': {
        const ids = new Set(Array.isArray(ev.ids) ? ev.ids : []);
        if (!ids.size) return;
        if (ev.seq) this.seqSeen = Math.max(this.seqSeen, ev.seq);
        for (const x of this.strokes) {
          if (ids.has(x.id)) { x.ghost = true; x.undoneSeq = ev.seq || 0; }
        }
        this.redraw();
        break;
      }
      case 'gdrop': {
        const gone = new Set(Array.isArray(ev.ids) ? ev.ids : []);
        if (!gone.size) return;
        this.strokes = this.strokes.filter((x) => !gone.has(x.id));
        for (const id of gone) this.byId.delete(id);
        break;
      }
      // guessing
      case 'guessed':
        this.pushFeed({ id: ev.id, name: ev.name, text: ev.text });
        break;
      case 'close':
        this.pushFeed({ id: ev.id, name: ev.name, label: 'is close!', cls: 'close' });
        break;
      case 'correct':
        this.pushFeed({ id: ev.id, name: ev.name, label: `guessed the word! +${ev.pts}`, cls: 'correct' });
        if (this.state) {
          this.state.guessedIds = [...(this.state.guessedIds || []), ev.id];
          if (ev.id === this.api.me) this.state.word = undefined; // the view refresh brings the real word
          this.renderScores(this.state);
        }
        break;
      case 'hint':
        if (this.state && !this.amDrawer() && !this.state.word) {
          this.state.masked = ev.masked;
          this.wordNode.textContent = '';
          this.wordNode.appendChild(wordDisplay(ev.masked || ''));
        }
        break;
      default:
        break;
    }
  }
}

// '#rrggbb' -> [r, g, b]
function hexToRgb(hex) {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}
