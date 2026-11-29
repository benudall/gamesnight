// Blackjack client UI. Renders the per-player view sent by the server — the
// server owns the shoe, the totals and every rule; the client only draws.
import { el, pipsRow } from './shared.js';

const SUIT_CHAR = { S: '♠', H: '♥', D: '♦', C: '♣' };

function cardValue(code) {
  if (code[0] === 'A') return 11;
  if (code[0] === '1' || code[0] === 'J' || code[0] === 'Q' || code[0] === 'K') return 10;
  return Number(code[0]);
}

export class BlackjackUi {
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
    // Settings inputs are re-rendered away on every broadcast; while the user
    // is focused in one, park incoming states and apply them on blur.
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
    const box = el('div', 'bj settings');
    box.appendChild(el('h2', 'bj-title', '🃏 Blackjack — table settings'));
    box.appendChild(el('p', 'bj-sub', 'Anyone can tweak the table. The first deal starts once everyone is ready.'));

    const grid = el('div', 'bj-settings-grid');
    const row = (labelText, control) => {
      const r = el('div', 'bj-setting');
      r.append(el('label', null, labelText), control);
      grid.appendChild(r);
    };
    const select = (options, current, key) => {
      const sel = el('select');
      for (const { v, label } of options) {
        const opt = el('option', null, label);
        opt.value = String(v);
        if (String(current) === String(v)) opt.selected = true;
        sel.appendChild(opt);
      }
      sel.addEventListener('change', () =>
        this.api.send('setSettings', { settings: { [key]: sel.value } }));
      return sel;
    };

    const chips = el('input');
    chips.type = 'number';
    chips.min = '10';
    chips.max = '100000';
    chips.step = '10';
    chips.value = String(s.startingChips);
    chips.addEventListener('change', () =>
      this.api.send('setSettings', { settings: { startingChips: chips.value } }));
    row('Starting chips per player', chips);
    row('Minimum bet', select([
      { v: 1, label: '1' }, { v: 2, label: '2' }, { v: 5, label: '5' },
      { v: 10, label: '10' }, { v: 25, label: '25' }, { v: 50, label: '50' }, { v: 100, label: '100' },
    ], s.minBet, 'minBet'));
    row('Table max', select([
      { v: 0, label: 'No limit' }, { v: 50, label: '50' }, { v: 100, label: '100' },
      { v: 250, label: '250' }, { v: 500, label: '500' }, { v: 1000, label: '1000' }, { v: 5000, label: '5000' },
    ], s.maxBet, 'maxBet'));
    row('Decks in the shoe', select([
      { v: 1, label: '1' }, { v: 2, label: '2' }, { v: 4, label: '4' },
      { v: 6, label: '6' }, { v: 8, label: '8' },
    ], s.decks, 'decks'));
    row('Dealer on soft 17', select([
      { v: 'false', label: 'Stands (S17)' }, { v: 'true', label: 'Hits (H17)' },
    ], s.dealerHitsSoft17, 'dealerHitsSoft17'));
    row('Blackjack pays', select([
      { v: '3:2', label: '3 : 2' }, { v: '6:5', label: '6 : 5' },
    ], s.blackjackPays, 'blackjackPays'));
    row('Rounds', select([
      { v: 5, label: '5' }, { v: 10, label: '10' }, { v: 15, label: '15' },
      { v: 20, label: '20' }, { v: 25, label: '25' }, { v: 50, label: '50' },
    ], s.rounds, 'rounds'));
    row('Turn timer', select([
      { v: 0, label: 'Off' }, { v: 15, label: '15 seconds' },
      { v: 30, label: '30 seconds' }, { v: 60, label: '60 seconds' },
    ], s.turnSeconds, 'turnSeconds'));
    box.appendChild(grid);

    const readyWrap = el('div', 'bj-ready');
    const readyIds = Object.keys(state.ready || {});
    const amReady = !!state.ready[this.api.me];
    const btn = el('button', 'bj-ready-btn ' + (amReady ? 'on' : 'off'),
      amReady ? '✓ Ready — click to back out' : "I'm ready");
    btn.type = 'button';
    btn.addEventListener('click', () => this.api.send('ready'));
    readyWrap.appendChild(btn);
    const lookups = { colorOf: (id) => this.api.colorOf(id), nameOf: (id) => this.api.nameOf(id) };
    readyWrap.appendChild(pipsRow(readyIds, lookups));
    readyWrap.appendChild(el('div', 'bj-ready-status',
      `${readyIds.length}/${state.players} ready`));
    box.appendChild(readyWrap);
    return box;
  }

  // ---------- table (bet / play / dealer / roundEnd) ----------

  mySeat(state) {
    return state.seats.find((s) => s.id === this.api.me) ?? null;
  }

  buildTable(state) {
    const box = el('div', 'bj table');
    const head = el('div', 'bj-head');
    head.appendChild(el('h2', 'bj-title', '🃏 Blackjack'));
    const finalRound = state.round >= state.totalRounds;
    head.appendChild(el('span', 'bj-round',
      `Round ${state.round}/${state.totalRounds}${finalRound ? ' (final)' : ''}`));
    head.appendChild(this.timerNode(state));
    box.appendChild(head);

    const felt = el('div', 'bj-felt');
    felt.appendChild(el('div', 'bj-rules',
      `Min bet ${state.settings.minBet}` +
      (state.settings.maxBet > 0 ? ` · Table max ${state.settings.maxBet}` : ' · No table max') +
      ` · Blackjack pays ${state.settings.blackjackPays} · ${state.settings.decks} deck${state.settings.decks > 1 ? 's' : ''}` +
      (state.settings.dealerHitsSoft17 ? ' · Dealer hits soft 17' : '')));
    felt.appendChild(this.buildDealer(state));
    felt.appendChild(this.buildSeats(state));
    box.appendChild(felt);
    box.appendChild(this.buildControls(state));
    return box;
  }

  buildDealer(state) {
    const box = el('div', 'bj-dealer');
    const hidden = state.dealer.cards.includes(null);
    let label = 'DEALER';
    if (state.dealer.total !== null && state.dealer.total !== undefined) label += ` — ${state.dealer.total}`;
    else if (state.dealer.cards.length && hidden) label += ` — showing ${cardValue(state.dealer.cards[0])}`;
    box.appendChild(el('div', 'bj-dealer-label', label));
    const cards = el('div', 'bj-cards');
    for (const code of state.dealer.cards) cards.appendChild(cardEl(code));
    if (!state.dealer.cards.length) {
      cards.appendChild(el('span', 'bj-shoe',
        `${state.settings.decks} deck${state.settings.decks > 1 ? 's' : ''} — waiting for bets`));
    }
    box.appendChild(cards);
    return box;
  }

  buildSeats(state) {
    const wrap = el('div', 'bj-seats');
    const lookups = { colorOf: (id) => this.api.colorOf(id), nameOf: (id) => this.api.nameOf(id) };
    for (const seat of state.seats) {
      wrap.appendChild(this.buildSeat(state, seat, lookups));
    }
    for (const sp of state.spectators) {
      const s = el('div', 'bj-seat spectate');
      const who = el('div', 'bj-who');
      const dot = el('span', 'pip');
      dot.style.background = lookups.colorOf(sp.id) || '#5b6474';
      who.append(dot, el('span', 'bj-name', lookups.nameOf(sp.id) || '?'));
      s.appendChild(who);
      s.appendChild(el('div', 'bj-betline out', sp.out ? 'Bust — out of chips' : 'Joins next round'));
      wrap.appendChild(s);
    }
    return wrap;
  }

  buildSeat(state, seat, lookups) {
    const isMe = seat.id === this.api.me;
    const box = el('div', 'bj-seat' +
      (isMe ? ' me' : '') +
      (state.turn === seat.id ? ' turn' : ''));
    for (const h of seat.hands) {
      const hand = el('div', 'bj-hand');
      for (const code of h.cards) hand.appendChild(cardEl(code));
      if (h.cards.length) {
        hand.appendChild(el('span', 'bj-total' + (h.busted ? ' bust' : ''),
          h.busted ? `${h.total} — bust` : String(h.total) + (h.soft ? ' soft' : '')));
      }
      if (h.doubled) hand.appendChild(el('span', 'bj-flag', '2×'));
      if (h.blackjack && !h.split) hand.appendChild(el('span', 'bj-flag', 'BJ'));
      box.appendChild(hand);
    }
    if (!seat.hands.length) {
      box.appendChild(el('div', 'bj-hand empty'));
    }

    const who = el('div', 'bj-who');
    const dot = el('span', 'pip');
    dot.style.background = lookups.colorOf(seat.id) || '#5b6474';
    who.append(dot, el('span', 'bj-name', lookups.nameOf(seat.id) || '?'));
    who.appendChild(el('span', 'bj-chips', `💰 ${seat.chips}`));
    box.appendChild(who);

    if (state.phase === 'bet') {
      if (seat.out) box.appendChild(el('div', 'bj-betline out', 'Bust — out of chips'));
      else if (seat.bet === null) box.appendChild(el('div', 'bj-betline', isMe ? 'Place your bet…' : 'Deciding…'));
      else if (seat.bet === 0) box.appendChild(el('div', 'bj-betline out', 'Sitting out'));
      else box.appendChild(el('div', 'bj-betline', `Bet ${seat.bet}`));
    }
    if (state.phase === 'play' && !seat.hands.length && !seat.out) {
      box.appendChild(el('div', 'bj-betline out', 'Sat out'));
    }
    if (seat.results) {
      for (const r of seat.results) box.appendChild(resultEl(r));
    }
    return box;
  }

  buildControls(state) {
    const box = el('div', 'bj-controls');
    if (state.phase === 'bet') return this.buildBetControls(state, box);
    if (state.phase === 'play') return this.buildPlayControls(state, box);
    // dealer / roundEnd
    const finalRound = state.round >= state.totalRounds;
    box.appendChild(el('p', 'bj-note',
      state.phase === 'dealer'
        ? 'Dealer plays…'
        : finalRound
          ? 'Final round complete — tallying the chips…'
          : 'Round over — next round starts in a moment…'));
    return box;
  }

  buildBetControls(state, box) {
    const my = this.mySeat(state);
    if (!state.seated || !my) {
      box.appendChild(el('p', 'bj-note', 'You sit this one out — your seat is waiting from the next round.'));
      return box;
    }
    if (my.out) {
      box.appendChild(el('p', 'bj-note', "You're out of chips. Watch the others battle the dealer."));
      return box;
    }
    const bet = my.bet ?? 0;
    const chipsRow = el('div', 'bj-chips-row');
    for (const d of [1, 5, 25, 100]) {
      const b = el('button', `bj-chip chip${d}`, `+${d}`);
      b.type = 'button';
      b.title = `Add ${d} to your bet`;
      b.addEventListener('click', () => this.api.send('bet', { amount: bet + d }));
      chipsRow.appendChild(b);
    }
    const clear = el('button', 'bj-small-btn', 'Clear');
    clear.type = 'button';
    clear.addEventListener('click', () => this.api.send('bet', { amount: 0 }));
    const allIn = el('button', 'bj-small-btn', `All in (${my.chips})`);
    allIn.type = 'button';
    allIn.addEventListener('click', () => this.api.send('bet', { amount: my.chips }));
    chipsRow.append(clear, allIn);
    box.appendChild(chipsRow);
    box.appendChild(el('div', 'bj-mybet',
      bet === 0 ? 'No bet — click chips to bet, or sit out' : `Your bet: ${bet}`));
    box.appendChild(el('p', 'bj-note',
      `Bets lock in when everyone is done${state.deadline ? ' or the timer runs out' : ''}.`));
    return box;
  }

  buildPlayControls(state, box) {
    const my = this.mySeat(state);
    if (!state.seated || !my) {
      box.appendChild(el('p', 'bj-note', 'You join from the next round — watch and learn.'));
      return box;
    }
    if (my.out) {
      box.appendChild(el('p', 'bj-note', "You're out of chips — the hand plays on without you."));
      return box;
    }
    if (state.turn !== this.api.me) {
      box.appendChild(el('p', 'bj-note',
        `Waiting for ${this.api.nameOf(state.turn) || '…'}…`));
      return box;
    }
    const hand = my.hands[state.turnHand] ?? my.hands[0];
    box.appendChild(el('p', 'bj-note turn-note',
      my.hands.length > 1 ? `Your turn — hand ${state.turnHand + 1}` : 'Your turn'));

    const actions = el('div', 'bj-actions');
    const canDouble = hand.cards.length === 2 && my.chips >= hand.bet;
    const canSplit = hand.cards.length === 2 && my.hands.length === 1 && my.chips >= hand.bet &&
      cardValue(hand.cards[0]) === cardValue(hand.cards[1]);
    const act = (label, cls, action, disabled, title) => {
      const b = el('button', cls, label);
      b.type = 'button';
      b.disabled = disabled;
      if (title) b.title = title;
      b.addEventListener('click', () => this.api.send(action));
      actions.appendChild(b);
    };
    act('Hit', 'bj-act', 'hit', false);
    act('Stand', 'bj-act-alt', 'stand', false);
    act('Double', 'bj-act-alt', 'double', !canDouble,
      canDouble ? `Double your ${hand.bet} bet and take one card` : 'Double needs exactly 2 cards and enough chips');
    act('Split', 'bj-act-alt', 'split', !canSplit,
      canSplit ? 'Split the pair into two hands' : 'Split needs a pair and enough chips');
    box.appendChild(actions);
    return box;
  }

  // ---------- over ----------

  buildOver(state) {
    const box = el('div', 'bj over');
    const lookups = { colorOf: (id) => this.api.colorOf(id), nameOf: (id) => this.api.nameOf(id) };
    const winnerNames = (state.winners || []).map((id) => lookups.nameOf(id)).filter(Boolean);
    let title;
    if (!state.winners?.length) title = '💀 Everyone busted — the house wins';
    else if (state.winners.includes(this.api.me)) title = '🏆 You win!';
    else title = `🏆 ${winnerNames.join(' & ')} win${state.winners.length > 1 ? '' : 's'}!`;
    box.appendChild(el('h2', 'bj-title ' + (state.winners?.length ? 'win' : 'lose'), title));

    const list = el('ul', 'bj-standings');
    for (const e of state.standings || []) {
      const li = el('li', (state.winners || []).includes(e.id) ? 'winner' : '');
      li.appendChild(el('span', 'bj-place', e.place === 1 ? '🥇' : e.place === 2 ? '🥈' : e.place === 3 ? '🥉' : `${e.place}.`));
      const dot = el('span', 'pip');
      dot.style.background = lookups.colorOf(e.id) || '#5b6474';
      li.append(dot, el('span', 'bj-name', lookups.nameOf(e.id) || '?'));
      li.appendChild(el('span', 'bj-chips', `${e.chips} chips`));
      list.appendChild(li);
    }
    box.appendChild(list);
    box.appendChild(el('p', 'hm-hint', 'Vote below on what happens next.'));
    return box;
  }

  // ---------- timer ----------

  timerNode(state) {
    const node = el('span', 'bj-timer');
    if (state.deadline) {
      const left = Math.max(0, Math.ceil((state.deadline - Date.now()) / 1000));
      node.textContent = `⏱ ${left}s`;
    }
    return node;
  }

  tickTimer() {
    const node = this.root.querySelector('.bj-timer');
    if (!node || !this.state?.deadline) return;
    const left = Math.max(0, Math.ceil((this.state.deadline - Date.now()) / 1000));
    node.textContent = left > 0 ? `⏱ ${left}s` : '⏱ …';
  }
}

// ---------- cards ----------

function cardEl(code) {
  if (!code) return el('div', 'bj-card back');
  const rank = code.slice(0, -1);
  const suit = code.slice(-1);
  const c = el('div', 'bj-card ' + (suit === 'H' || suit === 'D' ? 'red' : 'blk'));
  c.append(el('span', 'bj-card-rank', rank), el('span', 'bj-card-suit', SUIT_CHAR[suit] || '?'));
  return c;
}

function resultEl(r) {
  // NOTE: 'nat', not 'bj' — a bare `bj` class would also match the `.bj` root
  // container styles and warp the badge into a stretched translucent disc.
  const cls = { win: 'win', blackjack: 'nat', push: 'push', lose: 'lose', bust: 'lose' }[r.outcome] || '';
  const label = { win: 'WIN', blackjack: 'BLACKJACK', push: 'PUSH', lose: 'LOSE', bust: 'BUST' }[r.outcome] || r.outcome;
  const delta = r.delta > 0 ? ` +${r.delta}` : r.delta < 0 ? ` ${r.delta}` : '';
  return el('div', 'bj-result ' + cls, label + delta);
}
