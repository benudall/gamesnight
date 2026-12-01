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
// Flood fills run against an offscreen ink layer (alpha = stroke coverage,
// erase removes it), so a fill stops at the ink of ANY color — pale lines
// are walls too — instead of guessing walls from pixel colors. A fill paints
// a separate paper layer UNDER that ink — flat color, replacing whatever was
// there — and recomposites paper-then-ink onto the visible canvas, so
// re-filling a region applies the new color as-is instead of stacking on
// the previous fill.
import { el, pipsRow } from './shared.js';

const REF_WIDTH = 1000;
const CANVAS_BG = '#ffffff';
const FLUSH_MS = 90;
const MIN_DIST = 0.0025;    // skip micro-moves: fewer points, same look
const SIZE_MIN = 2;         // brush width range at the reference canvas
const SIZE_MAX = 48;
const FILL_WALL = 64;       // ink alpha >= this blocks a fill (~25% inked):
                            // any stroke is a wall, pale or not, while the
                            // low bar keeps thin antialiased strokes un-leaky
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
    this.tool = { color: api.colorOf(api.me) || COLORS[0], size: 10 };
    this.live = null;    // stroke being drawn right now { id, …, pts }
    this.pointerId = null;
    this.seq = 0;
    this.buffer = [];    // live-stroke points waiting to be sent
    this.flushTimer = null;
    this.clearVotes = {};// playerId -> true, live clear-the-canvas vote
    this.playerCount = 0;
    this.canvas = null;
    this.g = null;
    this.ink = null;    // offscreen colored-ink layer; its alpha doubles as
                        // the fill wall map (coverage, erase cuts it)
    this.ig = null;
    this.paper = null;  // offscreen layer under the ink, holding fills only
    this.pg = null;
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
    this.clearVotes = {};
    this.playerCount = 0;
    this.canvas = null;
    this.g = null;
    this.ink = null;
    this.ig = null;
    this.paper = null;
    this.pg = null;
    this.resizeObs = null;
  }

  render(state) {
    if (!this.canvas) this.buildShell();
    this.strokes = Array.isArray(state.strokes) ? state.strokes : [];
    this.byId = new Map(this.strokes.map((s) => [s.id, s]));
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
    this.canvas.addEventListener('pointercancel', (e) => this.onUp(e));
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

    // Flood fill: a toggle; while active, a tap floods the tapped area.
    this.fillBtn = el('button', 'fd-tool', '🪣 Fill');
    this.fillBtn.type = 'button';
    this.fillBtn.title = 'Flood-fill: tap an area to fill it with the selected color';
    this.fillBtn.setAttribute('aria-label', 'Flood fill tool');
    this.fillBtn.addEventListener('click', () => this.setTool({ fill: !this.tool.fill }));
    row2.appendChild(this.fillBtn);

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
      'Draw with mouse or finger — strokes are shared live · 🪣 Fill floods the area under a tap · Clear wipes the canvas once every player votes for it · enable "Show cursors in games" to see who is drawing where'));
    this.root.appendChild(box);

    this.g = this.canvas.getContext('2d', { willReadFrequently: true });
    this.ink = document.createElement('canvas');
    this.ig = this.ink.getContext('2d', { willReadFrequently: true });
    this.paper = document.createElement('canvas');
    this.pg = this.paper.getContext('2d', { willReadFrequently: true });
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
    this.fillBtn.classList.toggle('selected', !!this.tool.fill);
    if (this.canvas) this.canvas.style.cursor = this.tool.fill ? 'crosshair' : '';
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
    this.paper.width = w;
    this.paper.height = h;
    this.redraw();
  }

  scale() {
    return this.canvas.width / REF_WIDTH;
  }

  redraw() {
    const g = this.g;
    if (!g) return;
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.fillStyle = CANVAS_BG;
    g.fillRect(0, 0, this.canvas.width, this.canvas.height);
    const ig = this.ig, pg = this.pg;
    if (ig) {
      // Rebuild both layers from scratch — stale ink must not wall off
      // fills and stale fills must not survive an undo/drop/clear.
      ig.setTransform(1, 0, 0, 1, 0, 0);
      ig.globalCompositeOperation = 'source-over';
      ig.clearRect(0, 0, this.ink.width, this.ink.height);
      pg.setTransform(1, 0, 0, 1, 0, 0);
      pg.globalCompositeOperation = 'source-over';
      pg.clearRect(0, 0, this.paper.width, this.paper.height);
    }
    const scale = this.scale();
    for (const s of this.strokes) {
      if (s.fill) this.paintFill(s);
      else { this.strokePath(g, s, scale); this.inkStroke(s); }
    }
  }

  lineStyle(s, scale) {
    const g = this.g;
    g.strokeStyle = s.color || COLORS[0];
    g.lineWidth = Math.max(1, s.size * scale);
    g.lineCap = 'round';
    g.lineJoin = 'round';
  }

  // A stroke's geometry — a dot for a tap, a polyline otherwise — in its
  // own style, onto any context sized like the canvas.
  strokePath(g, s, scale) {
    g.strokeStyle = s.color || COLORS[0];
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

  // ---------- ink + paper layers ----------

  // The ink layer holds the strokes' colored ink; its alpha mirrors stroke
  // coverage and doubles as the fill wall map. Draw strokes paint opaque,
  // erase strokes and white (paper-colored) strokes cut away — they must
  // not wall off fills — and fills never touch it (they only repaint the
  // paper under it, so a filled region stays re-fillable with a new color).
  inkStyle(s, scale) {
    const ig = this.ig;
    const cut = s.mode === 'erase' || s.color === CANVAS_BG;
    ig.strokeStyle = ig.fillStyle = cut ? '#000' : (s.color || COLORS[0]);
    ig.lineWidth = Math.max(1, s.size * scale);
    ig.lineCap = 'round';
    ig.lineJoin = 'round';
    ig.globalCompositeOperation = cut ? 'destination-out' : 'source-over';
  }

  // White strokes erase ink but paint the paper white (they read as the
  // eraser); erase strokes cut both layers.
  paperStyle(s, scale) {
    const pg = this.pg;
    pg.globalCompositeOperation = s.mode === 'erase' ? 'destination-out' : 'source-over';
    pg.strokeStyle = pg.fillStyle = CANVAS_BG;
    pg.lineWidth = Math.max(1, s.size * scale);
    pg.lineCap = 'round';
    pg.lineJoin = 'round';
  }

  // Dot-or-polyline geometry shared by the ink and paper layers.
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

  // A whole stroke's ink — and its paper paint for white/erase strokes —
  // in draw order.
  inkStroke(s) {
    const ig = this.ig;
    if (!ig || s.fill) return;
    const scale = this.scale();
    this.inkStyle(s, scale);
    this.strokeGeom(ig, s.pts, this.ink.width, this.ink.height);
    ig.globalCompositeOperation = 'source-over';
    if (s.mode === 'erase' || s.color === CANVAS_BG) {
      const pg = this.pg;
      if (!pg) return;
      this.paperStyle(s, scale);
      this.strokeGeom(pg, s.pts, this.paper.width, this.paper.height);
      pg.globalCompositeOperation = 'source-over';
    }
  }

  // One segment (or dot) of ink — the layers grow with live point batches.
  inkSegment(s, from, to) {
    const ig = this.ig;
    if (!ig) return;
    const scale = this.scale();
    this.inkStyle(s, scale);
    this.segmentGeom(ig, from, to, this.ink.width, this.ink.height);
    ig.globalCompositeOperation = 'source-over';
    if (s.mode === 'erase' || s.color === CANVAS_BG) {
      const pg = this.pg;
      if (!pg) return;
      this.paperStyle(s, scale);
      this.segmentGeom(pg, from, to, this.paper.width, this.paper.height);
      pg.globalCompositeOperation = 'source-over';
    }
  }

  // Flood fill: scanline BFS over the ink layer's un-inked pixels (alpha
  // below FILL_WALL) from the stroke's seed. One region found once, painted
  // flat onto the paper layer, then that area recomposited onto the visible
  // canvas as paper-then-ink — the ink's antialiased rim blends into the
  // new color with no halos, and re-filling replaces the old color instead
  // of stacking on it. Fills respect stroke order on live updates and
  // redraws.
  paintFill(s) {
    const g = this.g, ig = this.ig, pg = this.pg;
    if (!g || !ig || !pg) return;
    const w = this.ink.width, h = this.ink.height;
    if (!w || !h) return;
    const [fr, fg, fb] = hexToRgb(s.color || COLORS[0]);
    const iimg = ig.getImageData(0, 0, w, h);
    const idata = iimg.data;
    const wall = (idx) => idata[idx * 4 + 3] >= FILL_WALL;
    const sx = Math.min(w - 1, Math.max(0, Math.round(s.pts[0][0] * w)));
    const sy = Math.min(h - 1, Math.max(0, Math.round(s.pts[0][1] * h)));
    if (wall(sy * w + sx)) return; // seed sits on ink — nothing to fill
    const seen = new Uint8Array(w * h);
    const region = new Uint32Array(w * h);
    let n = 0;
    const stack = [[sx, sy]];
    seen[sy * w + sx] = 1;
    region[n++] = sy * w + sx; // the seed itself — the span loop skips seen pixels
    while (stack.length) {
      let [x, y] = stack.pop();
      let idx = y * w + x;
      while (x > 0 && !seen[idx - 1] && !wall(idx - 1)) { x--; idx--; } // span start
      let up = false, down = false;
      while (x < w && !seen[idx] && !wall(idx)) {
        seen[idx] = 1;
        region[n++] = idx;
        if (y > 0) {
          if (!seen[idx - w] && !wall(idx - w)) { if (!up) { stack.push([x, y - 1]); up = true; } }
          else up = false;
        }
        if (y < h - 1) {
          if (!seen[idx + w] && !wall(idx + w)) { if (!down) { stack.push([x, y + 1]); down = true; } }
          else down = false;
        }
        x++; idx++;
      }
    }
    // Pull the boundary ramp into the fill: the 8-neighbourhood ring of the
    // region — wall core and the diagonal-only ramp pixels the 4-connected
    // scanline misses — gets paper painted under it too, so the recomposite
    // shows ink over the fill color across the whole antialiased edge
    // instead of ink over paper (halo) or paper (speckles).
    const n0 = n;
    for (let i = 0; i < n0; i++) {
      const idx = region[i];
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
          region[n++] = nIdx;
        }
      }
    }
    // The fill paints its color flat onto the paper layer — replacing,
    // not mixing with, whatever fill was there before. The ink above it is
    // re-composited over the new color, so strokes keep their antialiased
    // edges and a refill applies the selected color as-is.
    const pimg = pg.getImageData(0, 0, w, h);
    const pd = pimg.data;
    let x0 = w, y0 = h, x1 = -1, y1 = -1;
    for (let i = 0; i < n; i++) {
      const idx = region[i], j = idx * 4;
      pd[j] = fr;
      pd[j + 1] = fg;
      pd[j + 2] = fb;
      pd[j + 3] = 255;
      const x = idx % w, y = (idx / w) | 0;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
    }
    pg.putImageData(pimg, 0, 0);
    // Recomposite the touched area (+1px rim for the ink's antialiasing)
    // onto the visible canvas: paper, then ink over it.
    x0 = Math.max(0, x0 - 1);
    y0 = Math.max(0, y0 - 1);
    x1 = Math.min(w, x1 + 2);
    y1 = Math.min(h, y1 + 2);
    const bw = x1 - x0, bh = y1 - y0;
    g.save();
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.globalCompositeOperation = 'source-over';
    g.fillStyle = CANVAS_BG;
    g.fillRect(x0, y0, bw, bh);
    g.drawImage(this.paper, x0, y0, bw, bh, x0, y0, bw, bh);
    g.drawImage(this.ink, x0, y0, bw, bh, x0, y0, bw, bh);
    g.restore();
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
    if (this.live || !this.g) return;
    e.preventDefault();
    const pt = this.pointOf(e);
    if (!pt) return;
    this.seq += 1;
    if (this.tool.fill) {
      // A fill is instant: mirror it locally (the server echo is skipped via
      // byId) and send the seed marker; there is no drag to stream.
      const id = `${this.api.me}-${this.seq}`;
      const s = { id, pid: this.api.me, color: this.tool.color, fill: true, pts: [pt] };
      this.byId.set(id, s);
      this.strokes.push(s);
      this.paintFill(s);
      this.api.send('fill', { id, pt, color: s.color });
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
    this.inkSegment(this.live, null, pt);  // ink the dot right away — the
    // 'stroke' echo is skipped as a known id, so nothing else would add it
    // and a following fill must see this tap's ink as a wall
    // First point goes out immediately so taps appear for everyone.
    this.api.send('stroke', {
      id: this.live.id, color: this.live.color, size, points: [pt],
    });
    this.startFlush();
  }

  onMove(e) {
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
    if (!this.live || e.pointerId !== this.pointerId) return;
    this.flush();
    this.live = null;
    this.pointerId = null;
    this.stopFlush();
    try { this.canvas.releasePointerCapture(e.pointerId); } catch {}
  }

  startFlush() {
    this.stopFlush();
    this.flushTimer = setInterval(() => this.flush(), FLUSH_MS);
  }

  stopFlush() {
    if (this.flushTimer) clearInterval(this.flushTimer);
    this.flushTimer = null;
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
        if (s.pid !== this.api.me) this.drawStroke(this.g, s, this.scale());
        if (!s.fill) this.inkStroke(s); // everyone's ink layer grows with the ink
        break;
      }
      case 'points': {
        const s = this.byId.get(ev.id);
        if (!s || !Array.isArray(ev.pts) || !ev.pts.length) {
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
        // The ink layer grows with every point batch, own strokes included,
        // so a fill always sees the latest ink without waiting for a redraw.
        let q = prev;
        for (const p of ev.pts) {
          this.inkSegment(s, q, p);
          q = p;
        }
        break;
      }
      case 'undo': {
        if (!this.byId.has(ev.id)) return;
        this.byId.delete(ev.id);
        this.strokes = this.strokes.filter((x) => x.id !== ev.id);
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
        this.strokes = this.strokes.filter((x) => !ids.has(x.id));
        for (const id of ids) this.byId.delete(id);
        this.redraw();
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
