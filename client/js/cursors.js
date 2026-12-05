// Remote cursor rendering (interpolated) + throttled sending of own cursor.

const SVG_NS = 'http://www.w3.org/2000/svg';
const CURSOR_PATH = 'M2 1 L2 17 L6.4 13.2 L9 19.6 L12 18.4 L9.4 12.2 L15.2 11.2 Z';

export class CursorLayer {
  constructor(layerEl) {
    this.layer = layerEl;
    this.cursors = new Map(); // id -> { el, path, nameEl, x, y, tx, ty, self, moved }
    this.selfId = null;
    this.stopped = false;
    this.loop_();
  }

  stop() {
    this.stopped = true;
  }

  loop_() {
    if (this.stopped) return;
    const w = this.layer.clientWidth;
    const h = this.layer.clientHeight;
    for (const c of this.cursors.values()) {
      c.x += (c.tx - c.x) * 0.35;
      c.y += (c.ty - c.y) * 0.35;
      c.el.style.transform = `translate3d(${(c.x * w).toFixed(1)}px, ${(c.y * h).toFixed(1)}px, 0)`;
    }
    requestAnimationFrame(() => this.loop_());
  }

  ensure(id, name, color) {
    let c = this.cursors.get(id);
    if (c) {
      this.update(id, name, color);
      return c;
    }
    const el = document.createElement('div');
    el.className = 'cursor';
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('width', '20');
    svg.setAttribute('height', '22');
    svg.setAttribute('viewBox', '0 0 20 22');
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', CURSOR_PATH);
    path.setAttribute('stroke', '#fff');
    path.setAttribute('stroke-width', '1.4');
    path.setAttribute('stroke-linejoin', 'round');
    svg.appendChild(path);
    const tag = document.createElement('span');
    tag.className = 'cursor-name';
    el.append(svg, tag);
    this.layer.appendChild(el);
    c = { el, path, nameEl: tag, x: 0.5, y: 0.5, tx: 0.5, ty: 0.5 };
    this.cursors.set(id, c);
    this.update(id, name, color);
    return c;
  }

  update(id, name, color) {
    const c = this.cursors.get(id);
    if (!c) return;
    c.nameEl.textContent = name;
    c.nameEl.style.background = color;
    c.path.setAttribute('fill', color);
  }

  // Own cursor: rendered locally, tracks the pointer instantly (no lerp),
  // hidden until the first pointer move inside the board.
  setSelf(id, name, color) {
    this.selfId = id;
    const c = this.ensure(id, name, color);
    c.self = true;
    if (!c.moved) c.el.style.visibility = 'hidden';
    return c;
  }

  moveSelf(x, y) {
    const c = this.cursors.get(this.selfId);
    if (!c) return;
    c.tx = x;
    c.ty = y;
    c.x = x;
    c.y = y;
    if (!c.moved) {
      c.moved = true;
      c.el.style.visibility = 'visible';
    }
  }

  applyMoves(moves) {
    for (const m of moves) {
      const c = this.cursors.get(m.id);
      if (c) {
        c.tx = m.x;
        c.ty = m.y;
      }
    }
  }

  remove(id) {
    const c = this.cursors.get(id);
    if (c) {
      c.el.remove();
      this.cursors.delete(id);
    }
  }

  clear() {
    for (const c of this.cursors.values()) c.el.remove();
    this.cursors.clear();
    this.selfId = null;
  }
}

// Capture own pointer position on the board, send at most every 50ms when it moved.
// Also drives the local self cursor (every event, no throttle) when a layer is given.
// `isActive` (optional) gates the network send — cursor messages stop while the
// cursor layer is hidden (e.g. during games), so drawing traffic doesn't share
// the channel with useless cursor spam.
// `rectEl` (optional) returns the element cursor coordinates are normalized
// against — defaults to boardEl. Cursor-driven games (dodgeball) point it at
// their court so the stream lands in game coordinates.
export function attachCursorSender(boardEl, send, layer = null, isActive = null, rectEl = null) {
  let pending = null;
  let lastSent = 0;
  let lastX = -1;
  let lastY = -1;

  const normalize = (e) => {
    const rect = ((rectEl && rectEl()) || boardEl).getBoundingClientRect();
    return [
      Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width)),
      Math.min(1, Math.max(0, (e.clientY - rect.top) / rect.height)),
    ];
  };

  const step = () => {
    const now = performance.now();
    if (pending && isActive && !isActive()) {
      pending = null; // cursors hidden — drop without sending
    }
    if (pending && now - lastSent >= 50) {
      const [x, y] = normalize(pending);
      if (Math.abs(x - lastX) > 0.001 || Math.abs(y - lastY) > 0.001) {
        lastX = x;
        lastY = y;
        lastSent = now;
        send({ t: 'cursor', x, y });
      }
      pending = null;
    }
    requestAnimationFrame(step);
  };

  boardEl.addEventListener('pointermove', (e) => {
    pending = e;
    if (layer) {
      const [x, y] = normalize(e);
      layer.moveSelf(x, y);
    }
  });
  requestAnimationFrame(step);
}
