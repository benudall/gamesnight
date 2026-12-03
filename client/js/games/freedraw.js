// Free Draw client: one shared canvas. Points are normalized (0..1) so every
// screen renders the same art; brush sizes are widths at a 1000px reference
// canvas and scale with the real one. Pointer samples are batched (~90ms) to
// stay comfortably under the server's action rate limit while feeling instant.
//
// The server pushes strokes as `gameEvent` broadcasts (main.js forwards them
// to onEvent); full views only arrive on join/resync. Own strokes are drawn
// from the local pointer immediately and their server echo is only merged
// into the stroke mirror, so drawing never waits on the network.
//
// The canvas is ONE pixel layer, MS-Paint style: strokes paint their color,
// the eraser and white paint paper-white, and fills paint flat color over
// the pixels they flood — covering same-colored lines drawn earlier, with
// no memory of how any pixel got there. The flood spreads across contiguous
// pixels matching the seed pixel's color and stops at anything of a
// different color, so refilling a colored region recolors its matching
// outline while a different-colored boundary keeps its own.
//
// Replay is deterministic: redraw walks the strokes in draw order, drawing
// strokes and flooding fills against the layer as built so far. Undone
// strokes vanish from the layer but stay in the replay as ghosts, so fills
// seeded before the undo keep the shape they were painted with — the one
// place history matters.
import { el, pipsRow } from './shared.js';

const REF_WIDTH = 1000;
const CANVAS_BG = '#ffffff';
const MIN_DIST = 0.0025;    // skip micro-moves: fewer points, same look
const SIZE_MIN = 2;         // brush width range at the reference canvas
const SIZE_MAX = 48;
const FILL_MATCH = 32;      // max RGB distance for a pixel to count as the
                            // same color as the seed (tight: palette colors
                            // are 100+ apart, AA rounding is a few units)
// The room palette plus pure black; white sits at the end as the eraser
// (it paints over with the paper color).
const COLORS = [
  '#000000', '#e63946', '#f77f00', '#ffd166', '#06d6a0', '#118ab2',
  '#3a86ff', '#9b5de5', '#f15bb5', '#8d6e63', '#64748b', '#00bbf9', '#2b9348', '#ffffff',
];

export class FreeDrawUi {
  constructor({ root, api }) {
    this.root = root;
    this.api = api;
    this.strokes = [];   // mirror of the server's stroke list, in draw order
    this.byId = new Map();
    this.tool = { color: api.colorOf(api.me) || COLORS[0], size: 10, mode: 'brush' };
    this.live = null;    // stroke being drawn right now { id, …, pts }
    this.shape = null;   // shape drag in progress { mode, start, cur }
    this.previewBase = null; // canvas snapshot under the shape preview
    this.pointerId = null;
    this.seq = 0;
    this.buffer = [];    // live-stroke points waiting to be sent
    this.flushRaf = null;
    this.clearVotes = {};// playerId -> true, live clear-the-canvas vote
    this.playerCount = 0;
    this.canvas = null;
    this.g = null;      // THE pixel layer: strokes and fills both paint here
    this.ink = null;    // shadow copy of just the strokes' ink (alpha + color),
                        // used to rebuild antialiased edges over new fills
    this.ig = null;
    this.mask = null;   // scratch canvas for ghost overlays (see buildGhosts)
    this.mg = null;
    this.seqSeen = 0;   // highest undo/trim stamp seen (server undo counter)
    this.resizeObs = null;
    this.colorBtns = new Map();
  }

  destroy() {
    this.stopFlush();
    if (this.resizeObs) this.resizeObs.disconnect();
    this.root.textContent = '';
    this.strokes = [];
    this.byId.clear();
    this.live = null;
    this.shape = null;
    this.previewBase = null;
    this.clearVotes = {};
    this.playerCount = 0;
    this.canvas = null;
    this.g = null;
    this.ink = null;
    this.ig = null;
    this.mask = null;
    this.mg = null;
    this.seqSeen = 0;
    this.resizeObs = null;
  }

  render(state) {
    if (!this.canvas) this.buildShell();
    this.strokes = Array.isArray(state.strokes) ? state.strokes : [];
    this.byId = new Map(this.strokes.map((s) => [s.id, s]));
    if (state.undoes) this.seqSeen = Math.max(this.seqSeen, state.undoes);
    this.playerCount = state.playerCount || 0;
    this.clearVotes = state.clearVotes || {};
    this.updateClearUi();
    this.redraw();
  }

  // ---------- shell ----------

  buildShell() {
    const box = el('div', 'freedraw');
    const head = el('div', 'fd-head');
    head.appendChild(el('h2', 'fd-title', '🎨 Free Draw'));
    head.appendChild(el('span', 'fd-status', 'Everyone draws on the same canvas'));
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

    // Toolbar sits under the canvas.
    // Row 1: just the color swatches. Row 2: width preview + slider, then
    // undo / the clear vote pushed right.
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

    // Custom color: a rainbow swatch that opens the native color picker and
    // then behaves like any other swatch.
    this.customColor = null;
    const custom = el('button', 'fd-color fd-color-custom');
    custom.type = 'button';
    custom.title = 'Custom color';
    custom.setAttribute('aria-label', 'Custom color');
    custom.addEventListener('click', () => {
      // Re-clicking the custom swatch re-applies the last picked color
      // immediately, even if the picker dialog is then cancelled.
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

    // Tool mode group: one active tool, selectable between brush / fill /
    // line / square / circle.
    const modes = el('div', 'fd-modes');
    this.modeBtns = new Map();
    for (const [mode, label, title] of [
      ['brush', '🖌', 'Brush: draw freehand'],
      ['fill', '🪣', 'Fill: tap an area or a line to flood every contiguous pixel of that color — matching lines take the new color too'],
      ['line', '╱', 'Line: drag from one point to another'],
      ['square', '▭', 'Square: drag corner to corner'],
      ['circle', '◯', 'Circle: drag corner to corner, like the square — the shape fills the dragged box'],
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

    // Clear is a vote: when every player has voted, the canvas wipes for all.
    const clearVote = el('div', 'fd-clearvote');
    this.clearBtn = el('button', 'fd-tool fd-clear', '🗑 Clear');
    this.clearBtn.type = 'button';
    this.clearBtn.title = 'When everyone votes clear, the canvas wipes for everyone';
    this.clearBtn.addEventListener('click', () => this.api.send('clear'));
    this.clearPips = el('div', 'fd-clear-pips');
    this.clearCount = el('span', 'fd-clear-count');
    clearVote.append(this.clearBtn, this.clearPips, this.clearCount);
    row2.appendChild(clearVote);

    const bar = el('div', 'fd-toolbar');
    bar.append(row1, row2);
    box.appendChild(bar);

    box.appendChild(el('p', 'fd-hint',
      'Pick a tool — brush, fill, line, square or circle — and draw together live · fills flood same-colored pixels, MS Paint style · Clear wipes the canvas once every player votes for it · every player\'s cursor shows on the canvas so you can see who is drawing where'));
    this.root.appendChild(box);

    this.g = this.canvas.getContext('2d', { willReadFrequently: true });
    this.ink = document.createElement('canvas');
    this.ig = this.ink.getContext('2d', { willReadFrequently: true });
    this.mask = document.createElement('canvas');
    this.mg = this.mask.getContext('2d', { willReadFrequently: true });
    this.resizeObs = new ResizeObserver(() => this.resize());
    this.resizeObs.observe(this.canvas);
    this.syncToolButtons();
    this.updateClearUi();
    this.resize();
  }

  setTool(patch) {
    Object.assign(this.tool, patch);
    this.syncToolButtons();
  }

  // Clear-vote widget: button state, voter pips, live count.
  updateClearUi() {
    if (!this.clearBtn) return;
    const voted = Object.keys(this.clearVotes);
    const iVoted = voted.includes(this.api.me);
    this.clearBtn.textContent = iVoted ? '✓ Clear' : '🗑 Clear';
    this.clearBtn.classList.toggle('selected', iVoted);
    this.clearPips.textContent = '';
    this.clearPips.appendChild(pipsRow(voted, {
      colorOf: (id) => this.api.colorOf(id),
      nameOf: (id) => this.api.nameOf(id),
    }));
    const total = this.playerCount || voted.length || 1;
    this.clearCount.textContent = `${voted.length}/${total} voted`;
  }

  syncToolButtons() {
    for (const [c, b] of this.colorBtns) b.classList.toggle('selected', this.tool.color === c);
    this.customBtn.classList.toggle('selected', this.tool.color === this.customColor);
    const mode = this.tool.mode || 'brush';
    for (const [m, b] of this.modeBtns) b.classList.toggle('selected', m === mode);
    if (this.canvas) this.canvas.style.cursor = mode === 'brush' ? '' : 'crosshair';
    this.updateSizeUi();
  }

  // Brush slider value label + width preview dot (on paper, in the current
  // color). The preview sits left of the slider in the second toolbar row;
  // the white swatch gets an outline so it shows up on the white paper.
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

  // ---------- canvas plumbing ----------

  resize() {
    const rect = this.canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const dpr = window.devicePixelRatio || 1;
    const w = Math.round(rect.width * dpr);
    const h = Math.round(rect.height * dpr);
    if (this.canvas.width === w && this.canvas.height === h) return;
    this.canvas.width = w;
    this.canvas.height = h;
    this.ink.width = w;    // resizing clears the layers; redraw replays them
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
      // The ink shadow (strokes only — fills never touch it) is rebuilt from
      // scratch so undone/dropped/cleared strokes stop casting edges.
      ig.setTransform(1, 0, 0, 1, 0, 0);
      ig.globalCompositeOperation = 'source-over';
      ig.clearRect(0, 0, this.ink.width, this.ink.height);
    }
    // One pass in draw order: strokes paint their pixels, fills flood the
    // layer as built so far and paint their region over it.
    const scale = this.scale();
    for (const s of this.strokes) {
      if (s.fill) this.paintFill(s);
      else if (!s.ghost) {
        this.strokePath(g, s, scale);
        this.inkStroke(s);
      }
      // ghosts: invisible — they only come back inside buildGhosts
    }
  }

  // A stroke's paint color: erase and white strokes paint paper-white —
  // there is no transparency on the layer, the eraser paints white.
  paintColor(s) {
    return s.mode === 'erase' || s.color === CANVAS_BG ? CANVAS_BG : (s.color || COLORS[0]);
  }

  lineStyle(s, scale) {
    const g = this.g;
    g.strokeStyle = this.paintColor(s);
    g.lineWidth = Math.max(1, s.size * scale);
    g.lineCap = 'round';
    g.lineJoin = 'round';
  }

  // A stroke's geometry — a dot for a tap, a polyline otherwise — in its
  // own style, onto any context sized like the canvas.
  strokePath(g, s, scale) {
    g.strokeStyle = this.paintColor(s);
    g.lineWidth = Math.max(1, s.size * scale);
    g.lineCap = 'round';
    g.lineJoin = 'round';
    const X = (p) => p[0] * this.canvas.width;
    const Y = (p) => p[1] * this.canvas.height;
    if (s.pts.length === 1) {
      g.fillStyle = g.strokeStyle;
      g.beginPath();
      g.arc(X(s.pts[0]), Y(s.pts[0]), g.lineWidth / 2, 0, Math.PI * 2);
      g.fill();
      return;
    }
    g.beginPath();
    g.moveTo(X(s.pts[0]), Y(s.pts[0]));
    for (let i = 1; i < s.pts.length; i++) g.lineTo(X(s.pts[i]), Y(s.pts[i]));
    g.stroke();
  }

  drawStroke(g, s, scale) {
    if (s.fill) { this.paintFill(s); return; }
    this.strokePath(g, s, scale);
  }

  // ---------- the pixel layer + fills ----------

  // Dot-or-polyline geometry shared by the visible canvas, the ink shadow
  // and the ghost scratch.
  strokeGeom(c, pts, w, h) {
    const X = (p) => p[0] * w;
    const Y = (p) => p[1] * h;
    c.beginPath();
    if (pts.length === 1) {
      c.arc(X(pts[0]), Y(pts[0]), c.lineWidth / 2, 0, Math.PI * 2);
      c.fill();
    } else {
      c.moveTo(X(pts[0]), Y(pts[0]));
      for (let i = 1; i < pts.length; i++) c.lineTo(X(pts[i]), Y(pts[i]));
      c.stroke();
    }
  }

  // One segment (or a dot when from/to coincide), same shared geometry.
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

  // The ink shadow holds just the strokes' ink — color + antialiasing
  // coverage — so a fill can rebuild the edges it floods against as
  // "stroke ink over the new fill color" instead of leaving them blended
  // against whatever was there before. Erase and white strokes cut it;
  // fills never touch it.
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
    this.strokeGeom(ig, s.pts, this.ink.width, this.ink.height);
    ig.globalCompositeOperation = 'source-over';
  }

  // One segment (or dot) of ink — the shadow grows with live point batches.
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

  // Undone strokes that were still on the canvas when this fill was seeded
  // (their undo stamp is newer than the fill's) are invisible now but were
  // walls then — repaint their visible effect onto the scratch so the fill
  // keeps the shape it was painted with. Returns the scratch's pixel data,
  // or null when no ghost qualifies (the common case — the flood then reads
  // plain layer pixels).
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
      if (t === s) break; // a fill replays against everything before it
      if (t.fill || !t.ghost || !(t.undoneSeq > s.undoneSeq)) continue;
      any = true;
      mg.strokeStyle = mg.fillStyle = this.paintColor(t);
      mg.lineWidth = Math.max(1, t.size * scale);
      mg.lineCap = 'round';
      mg.lineJoin = 'round';
      this.strokeGeom(mg, t.pts, w, h);
    }
    if (!any) return null;
    return mg.getImageData(0, 0, w, h).data;
  }

  // Flood fill: scanline BFS from the stroke's seed across same-colored
  // pixels of the layer (see flood), then the region paints flat onto the
  // layer — covering everything under it, strokes included. The pixels the
  // fill reached become the fill color, exactly like MS Paint; anything of
  // a different color walls the flood off and keeps its own. The wall's
  // antialiased fringe gets rebuilt as "stroke ink over the new fill color"
  // (see the ring pass below), so the edge blends into the fill instead of
  // keeping a halo of the old background. Fills respect stroke order on
  // live updates and redraws.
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
    const gh = this.buildGhosts(s); // undone walls, for fills seeded before their undo
    const fl = this.flood(img.data, gh, sx, sy);
    const d = img.data;
    const paint = (j) => { d[j] = fr; d[j + 1] = fg; d[j + 2] = fb; d[j + 3] = 255; };
    for (let i = 0; i < fl.n; i++) paint(fl.region[i] * 4);
    // Rebuild the wall's antialiased fringe around the region: any pixel
    // hugging the fill that carries stroke ink gets repainted as that ink
    // blended over the NEW fill color — the edge reads as the stroke drawn
    // on top of the fill, with no halo of the old background.
    if (inkD) {
      const { seen } = fl;
      const w4 = w * 4;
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
            if (!a) continue; // bare paper pocket — nothing to blend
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

  // Scanline flood, MS-Paint style: the fill spreads across contiguous
  // pixels matching the seed pixel's color on the layer — pure pixels, no
  // memory of what drew them — and stops at anything of a different color.
  // Ghost ink (buildGhosts) blends back over the layer where an undone
  // wall stood, so fills seeded before an undo keep their shape. Returns
  // { seen, region, n }.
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
    region[n++] = seedIdx; // the seed itself — the span loop skips seen pixels
    while (stack.length) {
      let [x, y] = stack.pop();
      let idx = y * w + x;
      while (x > 0 && !seen[idx - 1] && open(idx - 1)) { x--; idx--; } // span start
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

  // One segment (or a dot when from/to coincide) in a stroke's style.
  drawSegment(s, from, to) {
    const g = this.g;
    if (!g) return;
    this.lineStyle(s, this.scale());
    const X = (p) => p[0] * this.canvas.width;
    const Y = (p) => p[1] * this.canvas.height;
    if (from && (from[0] !== to[0] || from[1] !== to[1])) {
      g.beginPath();
      g.moveTo(X(from), Y(from));
      g.lineTo(X(to), Y(to));
      g.stroke();
    } else {
      g.fillStyle = g.strokeStyle;
      g.beginPath();
      g.arc(X(to), Y(to), g.lineWidth / 2, 0, Math.PI * 2);
      g.fill();
    }
  }

  // ---------- pointer input ----------

  pointOf(e) {
    const rect = this.canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return null;
    const x = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
    const y = Math.min(1, Math.max(0, (e.clientY - rect.top) / rect.height));
    return [Math.round(x * 1000) / 1000, Math.round(y * 1000) / 1000];
  }

  onDown(e) {
    if (this.live || this.shape || !this.g) return;
    e.preventDefault();
    const pt = this.pointOf(e);
    if (!pt) return;
    this.seq += 1;
    const mode = this.tool.mode || 'brush';
    if (mode === 'fill') {
      // A fill is instant: mirror it locally (the server echo is skipped via
      // byId), flood the layer, and send the seed marker; there is no drag
      // to stream. The undo stamp is the latest one seen, matching what the
      // server will store.
      const id = `${this.api.me}-${this.seq}`;
      const s = { id, pid: this.api.me, color: this.tool.color, fill: true, pts: [pt], undoneSeq: this.seqSeen };
      this.byId.set(id, s);
      this.strokes.push(s);
      this.paintFill(s);
      this.api.send('fill', { id, pt, color: s.color });
      return;
    }
    if (mode !== 'brush') {
      // Shapes preview locally during the drag and commit as one stroke on
      // release — they are ordinary point strokes server-side.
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
    this.drawSegment(this.live, null, pt); // a tap is a dot
    this.inkSegment(this.live, null, pt);  // the shadow gets the dot too — the
    // 'stroke' echo is skipped as a known id, so nothing else would add it
    // and a following fill must see this tap's ink in its edge rebuild
    // First point goes out immediately so taps appear for everyone.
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
      this.strokePath(this.g, {
        color: this.tool.color, size: this.tool.size,
        pts: this.shapePoints(this.shape.mode, this.shape.start, pt),
      }, this.scale());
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

  // A cancelled drag (browser gesture took over) discards the shape.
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

  // Shape geometry in normalized stroke points — server-side these are
  // ordinary strokes, so sharing, undo, ghosts and fills all apply as-is.
  shapePoints(mode, a, b) {
    const q = (p) => [Math.round(p[0] * 1000) / 1000, Math.round(p[1] * 1000) / 1000];
    if (mode === 'line') return [q(a), q(b)];
    if (mode === 'square') return [q(a), q([b[0], a[1]]), q(b), q([a[0], b[1]]), q(a)];
    // Ellipse inscribed in the drag box, corner to corner like the square.
    // Generated in device pixels first — normalized coords would stretch it
    // by the canvas aspect and always render an oval.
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
    if (!this.g) return;
    let pts = this.shapePoints(mode, a, b);
    if (Math.hypot(b[0] - a[0], b[1] - a[1]) < 0.004) pts = [pts[0]]; // a tap is a dot
    this.seq += 1;
    const id = `${this.api.me}-${this.seq}`;
    const s = { id, pid: this.api.me, color: this.tool.color, size: this.tool.size, pts };
    this.byId.set(id, s);
    this.strokes.push(s);
    this.strokePath(this.g, s, this.scale());
    this.inkStroke(s); // the shadow grows with the shape right away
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
      case 'stroke': {
        const s = ev.stroke;
        if (!s || typeof s.id !== 'string' || this.byId.has(s.id)) return;
        this.byId.set(s.id, s);
        this.strokes.push(s);
        this.drawStroke(this.g, s, this.scale()); // remote strokes and fills paint as they arrive
        if (!s.fill) this.inkStroke(s); // the shadow grows with every stroke
        break;
      }
      case 'points': {
        const s = this.byId.get(ev.id);
        if (!s || s.ghost || !Array.isArray(ev.pts) || !ev.pts.length) {
          // Stroke unknown here (missed event, or it aged off the canvas
          // mid-draw) — ask for a fresh full view instead of guessing.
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
        // The ink shadow grows with every point batch, own strokes included,
        // so a fill always rebuilds edges against the latest ink.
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
          // Fills vanish: the replay repaints the canvas without them.
          this.byId.delete(ev.id);
          this.strokes = this.strokes.filter((x) => x.id !== ev.id);
        } else {
          // Walls become ghosts: invisible, but fills seeded before the
          // undo keep the shape they were painted with (see buildGhosts).
          s.ghost = true;
          s.undoneSeq = ev.seq || 0;
        }
        this.redraw();
        break;
      }
      case 'clear': {
        this.strokes = [];
        this.byId.clear();
        this.clearVotes = {};
        this.updateClearUi();
        this.redraw();
        break;
      }
      case 'clearVotes': {
        this.clearVotes = ev.votes || {};
        this.updateClearUi();
        break;
      }
      case 'drop': {
        const ids = new Set(Array.isArray(ev.ids) ? ev.ids : []);
        if (!ids.size) return;
        if (ev.seq) this.seqSeen = Math.max(this.seqSeen, ev.seq);
        // Trimmed walls ghost out like undone ones: invisible, still bounding
        // fills drawn before the trim.
        for (const x of this.strokes) {
          if (ids.has(x.id)) { x.ghost = true; x.undoneSeq = ev.seq || 0; }
        }
        this.redraw();
        break;
      }
      case 'gdrop': {
        // Ancient ghosts leave the replay pool entirely; nothing visible
        // changes, only future replays stop counting them.
        const gone = new Set(Array.isArray(ev.ids) ? ev.ids : []);
        if (!gone.size) return;
        this.strokes = this.strokes.filter((x) => !gone.has(x.id));
        for (const id of gone) this.byId.delete(id);
        break;
      }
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
