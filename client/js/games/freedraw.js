// Free Draw client: one shared canvas. Everyone draws freely; the engine
// (canvas, toolbar, strokes, fills, replay) lives in drawcanvas.js. The
// server pushes strokes as `gameEvent` broadcasts (main.js forwards them
// to onEvent); full views only arrive on join/resync. Own strokes are drawn
// from the local pointer immediately and their server echo is only merged
// into the stroke mirror, so drawing never waits on the network.
//
// Free Draw adds the clear vote on top of the engine: clearing is unanimous
// — when every player has voted, the canvas wipes for all.
import { el, pipsRow } from './shared.js';
import { DrawCanvas } from './drawcanvas.js';

export class FreeDrawUi extends DrawCanvas {
  constructor({ root, api }) {
    super({ root, api });
    this.clearVotes = {};// playerId -> true, live clear-the-canvas vote
    this.playerCount = 0;
  }

  destroy() {
    super.destroy();
    this.clearVotes = {};
    this.playerCount = 0;
  }

  render(state) {
    if (!this.canvas) this.buildShell();
    this.syncStrokes(state);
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

    box.appendChild(this.buildCanvas());

    // Toolbar sits under the canvas: colors, then the shared tools with the
    // clear vote pushed into the last two grid cells — the button, then
    // pips + count stacked.
    this.buildToolbar();
    const clearVote = el('div', 'fd-clearvote');
    this.clearBtn = el('button', 'fd-tool fd-clear', '🗑 Clear');
    this.clearBtn.type = 'button';
    this.clearBtn.title = 'When everyone votes clear, the canvas wipes for everyone';
    this.clearBtn.addEventListener('click', () => this.api.send('clear'));
    this.clearPips = el('div', 'fd-clear-pips');
    this.clearCount = el('span', 'fd-clear-count');
    const clearStatus = el('div', 'fd-clear-status');
    clearStatus.append(this.clearPips, this.clearCount);
    clearVote.append(this.clearBtn, clearStatus);
    this.toolbarRow2.appendChild(clearVote);
    box.appendChild(this.toolbar);

    box.appendChild(el('p', 'fd-hint',
      'Pick a tool — brush, fill, line, square, circle or eyedropper — and draw together live · fills flood same-colored pixels, MS Paint style · the eyedropper copies a color off the canvas · Clear wipes the canvas once every player votes for it · every player\'s cursor shows on the canvas so you can see who is drawing where'));
    this.root.appendChild(box);

    this.initCanvasEngine();
    this.updateClearUi();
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
    this.clearCount.textContent = `${voted.length}/${total}\nvoted`;
  }

  // ---------- server events ----------

  onEvent(ev) {
    if (!ev || typeof ev !== 'object') return;
    if (this.onDrawEvent(ev)) return;
    switch (ev.type) {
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
      default:
        break;
    }
  }
}
