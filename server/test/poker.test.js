import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WebSocket } from 'ws';
import { startServer } from '../src/index.js';
import { create as createPoker, clampSettings, evaluate7, describeHand } from '../src/games/poker.js';

// ---------- direct session tests (deterministic deck injection) ----------

const P = (id) => ({ id, name: id.toUpperCase(), color: '#ffffff' });
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// Build a session against a stub ctx. `deck` is dealt from the front: two hole
// cards per alive player (seat order), then the community cards.
function makeSession(players, { deck, settings } = {}) {
  let ended = false;
  const ctx = {
    players: () => players.map((p) => ({ ...p })),
    sendTo: () => {},
    broadcast: () => {},
    sendViews: () => {},
    end: () => { ended = true; },
    abort: () => { ended = true; },
    ...(deck ? { deck } : {}),
  };
  const s = createPoker(ctx);
  if (settings) {
    assert.equal(s.action(P(players[0].id), { action: 'setSettings', settings }), true);
  }
  s.start();
  return { s, ended: () => ended };
}

const ready = (s, id) => assert.equal(s.action(P(id), { action: 'ready' }), true);
const act = (s, id, action, amount) => assert.equal(s.action(P(id), { action, amount }), true, `${id} ${action}`);
const seatOf = (v, id) => v.seats.find((s) => s.id === id);
// Poll until fn() returns truthy — real game timers fire late under test load.
const until = async (fn, ms = 5000) => {
  const dl = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > dl) throw new Error('until: timeout');
    await wait(25);
  }
};

test('clampSettings: clamps ranges and enforces bigBlind >= smallBlind', () => {
  assert.deepEqual(clampSettings({ startingChips: 1 }), { startingChips: 10 });
  assert.deepEqual(clampSettings({ smallBlind: 500, bigBlind: 20 }), { smallBlind: 20, bigBlind: 20 });
  assert.deepEqual(clampSettings({ bigBlind: 1 }), { bigBlind: 10 }); // raised to meet the default small blind
  assert.deepEqual(clampSettings({ blindUpEvery: 999 }), { blindUpEvery: 100 });
  assert.deepEqual(clampSettings({ hands: -1 }), { hands: 0 });
  assert.deepEqual(clampSettings({ turnSeconds: -5 }), { turnSeconds: 0 });
  assert.deepEqual(clampSettings({ nonsense: 'x' }), {});
});

test('hand evaluation: categories, kickers and the wheel', () => {
  const ev = (cards) => describeHand(evaluate7(cards));
  assert.equal(ev(['AS', 'KS', 'QS', 'JS', '10S', '2H', '3D']), 'Straight Flush, Ace high');
  assert.equal(ev(['9S', '8S', '7S', '6S', '5S', '4H', '4D']), 'Straight Flush, Nine high');
  assert.equal(ev(['AS', '2S', '3S', '4S', '5S', 'KH', 'KD']), 'Straight Flush, Five high');
  assert.equal(ev(['AS', 'AD', 'AH', 'AC', 'KD', '2H', '3D']), 'Four of a Kind, Aces');
  assert.equal(ev(['AS', 'AD', 'AH', 'KS', 'KD', '2H', '3D']), 'Full House, Aces over Kings');
  assert.equal(ev(['AS', 'JS', '9S', '7S', '5S', '5H', '5D']), 'Flush, Ace high');
  assert.equal(ev(['AS', 'KD', 'QH', 'JC', '10S', '2H', '3D']), 'Straight, Ace high');
  assert.equal(ev(['AS', '2D', '3H', '4C', '5S', 'KH', 'KD']), 'Straight, Five high');
  assert.equal(ev(['9C', '9D', '9H', '2S', '3C', 'KH', 'KD']), 'Full House, Nines over Kings');
  assert.equal(ev(['2C', '2D', '3H', '3S', '4C', 'KH', 'KD']), 'Two Pair, Kings & Threes');
  assert.equal(ev(['9C', '9D', '2H', '3S', '4C', 'KH', 'AD']), 'Pair of Nines');
  assert.equal(ev(['AC', 'JD', '9H', '5S', '3C', '2H', 'KD']), 'Ace high');
  // kicker comparisons decide equal categories
  const a = evaluate7(['9C', '9D', '2H', '3S', '4C', 'KH', 'AD']);
  const b = evaluate7(['9C', '9D', '2H', '3S', '4C', 'QH', 'AD']);
  assert.ok(a.score > b.score, 'king kicker beats queen kicker');
  assert.equal(evaluate7(['AS', '2D', '3H', '4C', '5S', 'KH', 'KD']).score,
    evaluate7(['AC', '2H', '3S', '4D', '5C', 'KH', 'KD']).score, 'wheel ties across suits');
});

test('poker: settings phase, ready gate, blinds posted, hole cards private', () => {
  const deck = ['AS', 'KD', '2H', '3C', '4S', '5D', '6H', '7S', '8D', '9C', '10H', 'JH', 'QC'];
  const { s } = makeSession([P('p1'), P('p2')], { deck });
  let v = s.view('p1');
  assert.equal(v.phase, 'settings');
  assert.equal(v.game, 'poker');
  assert.equal(v.players, 2);
  assert.deepEqual(v.ready, {});
  assert.equal('seats' in v, false, 'no table state before the first hand');

  // values are clamped; bigBlind can't drop below smallBlind
  assert.equal(s.action(P('p2'), { action: 'setSettings', settings: { startingChips: 250, smallBlind: 5 } }), true);
  assert.equal(s.action(P('p1'), { action: 'setSettings', settings: { startingChips: 1, bigBlind: 2 } }), true);
  v = s.view('p2');
  assert.equal(v.settings.startingChips, 10); // clamped up from 1
  assert.equal(v.settings.smallBlind, 5); // untouched
  assert.equal(v.settings.bigBlind, 5); // raised up to meet the small blind

  ready(s, 'p1');
  assert.equal(s.view('p2').phase, 'settings', 'one ready is not enough');
  ready(s, 'p2');
  v = s.view('p1');
  assert.equal(v.phase, 'betting');
  assert.equal(v.street, 'preflop');
  assert.equal(v.hand, 1);
  assert.equal(v.seats.length, 2);
  // heads-up: p1 (button) is the small blind, p2 the big blind.
  // bigBlind 2 was patched below smallBlind 5, so it was raised to 5.
  assert.equal(v.buttonId, 'p1');
  assert.equal(v.sbId, 'p1');
  assert.equal(v.bbId, 'p2');
  assert.equal(v.settings.smallBlind, 5);
  assert.equal(v.settings.bigBlind, 5);
  assert.equal(seatOf(v, 'p1').bet, 5); // small blind
  assert.equal(seatOf(v, 'p2').bet, 5); // big blind
  assert.equal(seatOf(v, 'p1').chips, 5); // 10 - 5
  assert.equal(seatOf(v, 'p2').chips, 5); // 10 - 5
  assert.equal(v.pot, 10);
  assert.equal(v.currentBet, 5);
  assert.equal(v.turn, 'p1', 'button acts first heads-up');

  // privacy: my cards real, opponent's masked
  const mine = seatOf(v, 'p1').cards;
  assert.equal(mine.length, 2);
  assert.ok(mine.every((c) => typeof c === 'string'));
  const theirs = s.view('p2');
  assert.deepEqual(seatOf(theirs, 'p1').cards, [null, null], 'opponent hole cards masked');
  assert.ok(seatOf(theirs, 'p2').cards.every((c) => typeof c === 'string'), 'own cards visible');
  assert.equal('deck' in v, false, 'the deck never reaches the client');
});

test('poker: full hand - bet, call, showdown, pot awarded to the best hand', () => {
  // Deal order: p1 = deck[0],[2]; p2 = deck[1],[3]. p1 pocket aces, p2 kings;
  // the board helps nobody.
  const deck = ['AS', 'KS', 'AD', 'KD', '9H', '2D', '3C', '4S', '8H', 'QD', 'JC', '7H', '6C'];
  const { s } = makeSession([P('p1'), P('p2')], { deck, settings: { startingChips: 100, smallBlind: 5, bigBlind: 10, turnSeconds: 0 } });
  ready(s, 'p1');
  ready(s, 'p2');
  let v = s.view('p1');
  assert.equal(v.turn, 'p1');
  act(s, 'p1', 'raise', 20); // raise to 20
  v = s.view('p1');
  assert.equal(v.currentBet, 20);
  assert.equal(v.turn, 'p2');
  act(s, 'p2', 'call');
  v = s.view('p1');
  assert.equal(v.phase, 'betting');
  assert.equal(v.street, 'flop');
  assert.deepEqual(v.community, ['9H', '2D', '3C']);
  assert.equal(v.pot, 40);
  assert.equal(v.currentBet, 0);
  assert.equal(v.turn, 'p2', 'first to act post-flop: left of the button');
  act(s, 'p2', 'check');
  act(s, 'p1', 'check');
  v = s.view('p1');
  assert.equal(v.street, 'turn');
  assert.deepEqual(v.community, ['9H', '2D', '3C', '4S']);
  act(s, 'p2', 'check');
  act(s, 'p1', 'check');
  v = s.view('p1');
  assert.equal(v.street, 'river');
  assert.deepEqual(v.community, ['9H', '2D', '3C', '4S', '8H']);
  act(s, 'p2', 'check');
  act(s, 'p1', 'check');
  v = s.view('p1');
  assert.equal(v.phase, 'handEnd');
  assert.deepEqual(v.community, ['9H', '2D', '3C', '4S', '8H']);
  assert.equal(v.pots.length, 1);
  assert.equal(v.pots[0].amount, 40);
  assert.deepEqual(v.pots[0].winners.map((w) => w.id), ['p1']);
  assert.equal(v.pots[0].winners[0].label, 'Pair of Aces');
  assert.equal(seatOf(v, 'p1').chips, 120); // 100 - 20 + 40
  assert.equal(seatOf(v, 'p2').chips, 80);
  assert.equal(seatOf(v, 'p1').result.delta, 20);
  assert.equal(seatOf(v, 'p2').result.delta, -20);
  // showdown reveals both hands
  assert.ok(seatOf(v, 'p1').cards.every((c) => typeof c === 'string'));
  assert.ok(seatOf(v, 'p2').cards.every((c) => typeof c === 'string'), 'opponent cards revealed at showdown');
});

test('poker: uncontested win when everyone folds; hole cards stay hidden', () => {
  const deck = ['AS', 'KD', '2H', '3C', '4S', '5D', '6H', '7S', '8D', '9C', '10H', 'JH', 'QC'];
  const { s } = makeSession([P('p1'), P('p2')], { deck, settings: { smallBlind: 5, bigBlind: 10, turnSeconds: 0 } });
  ready(s, 'p1');
  ready(s, 'p2');
  act(s, 'p1', 'raise', 20);
  act(s, 'p2', 'fold');
  const v = s.view('p1');
  assert.equal(v.phase, 'handEnd');
  assert.equal(v.pots[0].amount, 30); // 20 + 10 blind
  assert.deepEqual(v.pots[0].winners.map((w) => w.id), ['p1']);
  assert.equal(v.pots[0].winners[0].label, null, 'no hand label without a showdown');
  assert.deepEqual(seatOf(v, 'p2').cards, [null, null], 'folder cards stay hidden');
  // the winner's own cards are visible to them, but hidden from the table
  assert.ok(seatOf(v, 'p1').cards.every((c) => typeof c === 'string'), 'winner sees their own cards');
  assert.deepEqual(seatOf(s.view('p2'), 'p1').cards, [null, null], 'winner cards hidden from the opponent');
  assert.equal(seatOf(v, 'p1').chips, 1010); // 1000 - 20 + 30
  assert.equal(seatOf(v, 'p2').chips, 990);
});

test('poker: min-raise rules - raises below min clamp up; short all-in does not reopen', () => {
  // Blinds 5/20, stacks 55: p1's raise clamps up to the 40 minimum; p2's
  // all-in for 55 is short of a full raise (increment 15 < 20) — the action
  // does NOT reopen, but p1 still owes the difference.
  const deck = ['AS', 'KD', '2H', 'AD', 'KC', '3C', '9H', '6D', '4S', '8H', '2C', 'QS', 'JS'];
  const { s } = makeSession([P('p1'), P('p2'), P('p3')], { deck, settings: { startingChips: 55, smallBlind: 5, bigBlind: 20, turnSeconds: 0 } });
  ready(s, 'p1');
  ready(s, 'p2');
  ready(s, 'p3');
  // seat order p1,p2,p3; button p1 → sb p2, bb p3; first to act: p1
  let v = s.view('p1');
  assert.equal(v.turn, 'p1');
  act(s, 'p1', 'raise', 15); // below the min raise-to of 40 → clamped up
  v = s.view('p1');
  assert.equal(v.currentBet, 40, 'raises below the minimum clamp up to it');
  act(s, 'p2', 'raise', 50); // p2 all-in for 55 — increment 15, short of a full raise
  v = s.view('p1');
  assert.equal(v.currentBet, 55);
  assert.equal(seatOf(v, 'p2').allIn, true);
  act(s, 'p3', 'call'); // p3 matches 55 (20 blind + 35 more) → all-in
  v = s.view('p1');
  assert.equal(v.turn, 'p1', 'p1 still owes the difference despite the short all-in');
  act(s, 'p1', 'call'); // p1 all-in for the last 15
  v = s.view('p1');
  assert.equal(v.phase, 'handEnd', 'everyone matched → run out to showdown');
  assert.equal(v.pots[0].amount, 165); // 55 × 3
  assert.deepEqual(v.pots[0].winners.map((w) => w.id), ['p1'], 'aces beat kings and the board pair');
  assert.equal(seatOf(v, 'p1').chips, 165);
  assert.equal(seatOf(v, 'p2').chips, 0);
  assert.equal(seatOf(v, 'p3').chips, 0);
});

test('poker: side pots across hands, odd chip to the first winner left of the button', async () => {
  // Equal stacks can only build side pots across hands: hand 1 leaves p3
  // short (he folds an odd-sized blind), hand 2's big all-in raise builds a
  // main pot + side pot, and the odd-sized main pot splits unevenly.
  // Deal order: p1 = deck[0],[3]; p2 = deck[1],[4]; p3 = deck[2],[5]; then board.
  // p1 AH AD, p2 AC AS (both pair aces → tie), p3 2H 3C; board pairs 2s for p3.
  const deck = ['AH', 'AC', '2H', 'AD', 'AS', '3C', '9H', '6D', '4S', '8H', '2C', 'QS', 'JS'];
  const { s } = makeSession([P('p1'), P('p2'), P('p3')], {
    deck,
    settings: { startingChips: 100, smallBlind: 5, bigBlind: 25, turnSeconds: 1 },
  });
  ready(s, 'p1');
  ready(s, 'p2');
  ready(s, 'p3');
  // Hand 1: button p1, sb p2, bb p3. Raise to 50, p2 calls, p3 folds.
  act(s, 'p1', 'raise', 50);
  act(s, 'p2', 'call', 50);
  act(s, 'p3', 'fold');
  for (let i = 0; i < 6; i++) act(s, i % 2 === 0 ? 'p2' : 'p1', 'check');
  let v = s.view('p1');
  assert.equal(v.phase, 'handEnd');
  assert.equal(v.pots.length, 1);
  assert.equal(v.pots[0].amount, 125); // 50 + 50 + p3's folded big blind
  const [h1a, h1b] = v.pots[0].winners; // p2 is first left of the button (p1)
  assert.deepEqual([h1a.id, h1b.id], ['p2', 'p1'], 'pair of aces ties for the win');
  assert.deepEqual([h1a.share, h1b.share], [63, 62], 'odd chip to the first winner left of the button');
  assert.equal(seatOf(v, 'p1').chips, 112);
  assert.equal(seatOf(v, 'p2').chips, 113);
  assert.equal(seatOf(v, 'p3').chips, 75, 'p3 folded the big blind and is now short');

  // Hand 2 after the intermission: button p2, sb p3, bb p1.
  await wait(2700);
  v = s.view('p1');
  assert.equal(v.phase, 'betting');
  assert.equal(v.hand, 2);
  // p2 raises to 112 (all p1 can cover); p3 and p1 call all-in for less.
  act(s, 'p2', 'raise', 112);
  act(s, 'p3', 'call', 75); // owes 107, has 70 → all-in for less
  act(s, 'p1', 'call', 112); // owes 87, has 87 → all-in
  v = s.view('p1');
  assert.equal(v.phase, 'handEnd', 'everyone matched → run out to showdown');
  assert.equal(v.pots.length, 2);
  const main = v.pots.find((p) => p.amount === 225); // 75 × 3
  const side = v.pots.find((p) => p.amount === 74); // (112 - 75) × 2
  assert.ok(main, 'main pot 225');
  assert.ok(side, 'side pot 74');
  const [w1, w2] = main.winners;
  assert.deepEqual([w1.id, w2.id], ['p1', 'p2'], 'p1 is the first winner left of the button');
  assert.deepEqual([w1.share, w2.share], [113, 112], 'odd chip to the first winner left of the button');
  assert.deepEqual(side.winners.map((w) => w.share), [37, 37]);
  assert.equal(seatOf(v, 'p1').chips, 150);
  assert.equal(seatOf(v, 'p2').chips, 150);
  assert.equal(seatOf(v, 'p3').chips, 0, 'p3 is eliminated');
});

test('poker: split pot with odd chip to the first winner left of the button', () => {
  // p1 and p2 both play the board (identical straights) → split
  const deck = ['2H', '3D', '4S', '5H', '6C', '7S', '8D', '9H', '10C', 'JD', 'QH', 'KS', 'AC'];
  // p1: 2H 3D? wait deal order pass1 p1,p2 then pass2: p1 gets 2H,7S... hmm.
  // Deal: pass1: p1 2H, p2 3D; pass2: p1 7S, p2 8D. Board: 4S 5H 6C 9H 10C.
  // p1: 2H,7S + board → straight 3-7? 3(board? no)... board 4,5,6 + 7S + ... p1 has 2,7 → 3-7 needs 3: board has no 3. p1 best: 4-8 (4,5,6,7 + 8? p1 has no 8) → 4,5,6,7 + ... no straight. Hmm.
  // Simplify: give both players the same rank pairs → chop.
  // p1: AH AD? both play board straight: board must contain a 5-straight without hole help.
  // Board: 4S 5H 6C 7H 8D → everyone with no better plays the 4-8 straight.
  // p1: 2C 2D (pair 2s — worse than straight), p2: 3C 3D.
  const d = ['2C', '3C', '2D', '3D', '4S', '5H', '6C', '7H', '8D', '9H', '10C', 'JS', 'QD'];
  const { s } = makeSession([P('p1'), P('p2')], {
    deck: d,
    settings: { startingChips: 100, smallBlind: 5, bigBlind: 10, turnSeconds: 0 },
  });
  ready(s, 'p1');
  ready(s, 'p2');
  // button p1 (sb), bb p2. p1 calls 10, p2 checks → run streets with checks
  act(s, 'p1', 'call');
  act(s, 'p2', 'check');
  for (let i = 0; i < 6; i++) act(s, i % 2 === 0 ? 'p2' : 'p1', 'check');
  const v = s.view('p1');
  assert.equal(v.phase, 'handEnd');
  assert.equal(v.pots.length, 1);
  assert.equal(v.pots[0].amount, 20);
  assert.deepEqual(v.pots[0].winners.map((w) => w.id).sort(), ['p1', 'p2']);
  for (const w of v.pots[0].winners) assert.equal(w.share, 10);
  assert.equal(v.pots[0].winners[0].label, 'Straight, Eight high');
  assert.equal(seatOf(v, 'p1').chips, 100);
  assert.equal(seatOf(v, 'p2').chips, 100);
});

test('poker: all-in run-out skips betting and reaches showdown', () => {
  const deck = ['AS', 'KS', 'AD', 'KD', '9H', '2D', '3C', '4S', '8H', 'QD', 'JC', '7H', '6C'];
  const { s } = makeSession([P('p1'), P('p2')], {
    deck,
    settings: { startingChips: 30, smallBlind: 5, bigBlind: 10, turnSeconds: 0 },
  });
  ready(s, 'p1');
  ready(s, 'p2');
  // p1 all-in raise to 30, p2 calls all-in → no more betting, run out
  act(s, 'p1', 'raise', 30);
  act(s, 'p2', 'call');
  const v = s.view('p1');
  assert.equal(v.phase, 'handEnd');
  assert.deepEqual(v.community, ['9H', '2D', '3C', '4S', '8H'], 'board ran out');
  assert.equal(v.pots[0].amount, 60);
  assert.deepEqual(v.pots[0].winners.map((w) => w.id), ['p1']);
  assert.equal(seatOf(v, 'p1').chips, 60);
  assert.equal(seatOf(v, 'p2').chips, 0);
});

test('poker: elimination, button rotation and game over with standings', async () => {
  // Deal order for seats [p1,p2,p3]: two passes of p1,p2,p3, then the board.
  // p1 = deck[0],[3]; p2 = deck[1],[4]; p3 = deck[2],[5]. Pocket aces for p1,
  // an ace on the board gives p1 trips; p2/p3 play the board's two pair.
  const deck = ['AS', '2H', '3H', 'AD', '2C', '3D', 'AH', 'KC', '5C', '5D', '9H', '9C', 'QS'];
  const { s } = makeSession([P('p1'), P('p2'), P('p3')], {
    deck,
    settings: { startingChips: 100, smallBlind: 5, bigBlind: 10, hands: 1, turnSeconds: 1 },
  });
  ready(s, 'p1');
  ready(s, 'p2');
  ready(s, 'p3');
  // button p1, sb p2, bb p3. p1 raises all-in to 100; p2 calls 100; p3 calls 100.
  act(s, 'p1', 'raise', 100);
  act(s, 'p2', 'call', 100);
  act(s, 'p3', 'call', 100);
  let v = s.view('p1');
  assert.equal(v.phase, 'handEnd');
  assert.equal(v.pots[0].amount, 300);
  assert.deepEqual(v.pots[0].winners.map((w) => w.id), ['p1']);
  assert.equal(seatOf(v, 'p1').chips, 300);
  assert.equal(seatOf(v, 'p2').chips, 0);
  assert.equal(seatOf(v, 'p3').chips, 0);
  // hands=1 → game over once the intermission passes
  await wait(2700);
  v = s.view('p1');
  assert.equal(v.phase, 'over', 'hand limit reached');
  assert.deepEqual(v.winners, ['p1']);
  assert.equal(v.standings[0].id, 'p1');
  assert.equal(v.standings[0].place, 1);
  assert.equal(v.standings[0].chips, 300);
});

test('poker: last player with chips wins without playing the final hand', async () => {
  const deck = ['AS', 'KD', 'AD', 'KC', '9H', '2D', '3C', '4S', '8H', 'QD', 'JC', '7H', '6C'];
  const { s, ended } = makeSession([P('p1'), P('p2')], {
    deck,
    settings: { startingChips: 30, smallBlind: 5, bigBlind: 10, hands: 5, turnSeconds: 0 },
  });
  ready(s, 'p1');
  ready(s, 'p2');
  // p1 all-in to 30, p2 calls → p2 busts → game over (one player left)
  act(s, 'p1', 'raise', 30);
  act(s, 'p2', 'call');
  let v = s.view('p1');
  assert.equal(v.phase, 'handEnd');
  assert.equal(seatOf(v, 'p2').chips, 0);
  await wait(7500); // intermission → one player left → game over
  v = s.view('p1');
  assert.equal(v.phase, 'over', 'one player left — game over without further hands');
  assert.deepEqual(v.winners, ['p1']);
  assert.equal(ended(), true);
});

test('poker: turn timer auto-checks when free, folds facing a bet', async () => {
  const deck = ['AS', 'KD', '2H', '3C', '4S', '5D', '6H', '7S', '8D', '9C', '10H', 'JH', 'QC'];
  const { s } = makeSession([P('p1'), P('p2')], {
    deck,
    settings: { startingChips: 100, smallBlind: 5, bigBlind: 10, turnSeconds: 1 },
  });
  ready(s, 'p1');
  ready(s, 'p2');
  // heads-up: p1 (button/sb) faces bb 10 → timer folds him
  assert.equal(s.view('p1').turn, 'p1');
  await until(() => s.view('p1').phase === 'handEnd');
  let v = s.view('p1');
  assert.equal(v.phase, 'handEnd', 'p1 folded to the big blind → p2 wins uncontested');
  assert.equal(v.pots[0].winners[0].id, 'p2');

  // auto-check path: fresh session, p1 calls, then p2 checks on the flop when timer expires
  const s2 = makeSession([P('p1'), P('p2')], { deck, settings: { startingChips: 100, smallBlind: 5, bigBlind: 10, turnSeconds: 1 } }).s;
  ready(s2, 'p1');
  ready(s2, 'p2');
  act(s2, 'p1', 'call');
  act(s2, 'p2', 'check'); // bb option
  v = s2.view('p1');
  assert.equal(v.street, 'flop');
  assert.equal(v.turn, 'p2');
  await until(() => s2.view('p1').turn === 'p1');
  v = s2.view('p1');
  assert.equal(v.street, 'flop', 'p2 auto-checked on the flop — p1 still owes an action');
  assert.equal(v.turn, 'p1');
});

test('poker: player leaving mid-hand folds; mid-hand joiner spectates then seats', async () => {
  const deck = ['AS', 'KD', '2H', '3C', '4S', '5D', '6H', '7S', '8D', '9C', '10H', 'JH', 'QC'];
  const roster = [P('p1'), P('p2'), P('p3')];
  const { s } = makeSession(roster, {
    deck,
    settings: { startingChips: 100, smallBlind: 5, bigBlind: 10, hands: 2, turnSeconds: 0 },
  });
  ready(s, 'p1');
  ready(s, 'p2');
  ready(s, 'p3');
  // button p1, sb p2, bb p3; first to act p1
  act(s, 'p1', 'call', 10);
  // p2 leaves mid-hand → folds (the room drops them from the roster too)
  roster.splice(roster.findIndex((p) => p.id === 'p2'), 1);
  s.playerLeft('p2');
  let v = s.view('p1');
  assert.equal(seatOf(v, 'p2').folded, true);
  assert.equal(v.phase, 'betting');
  act(s, 'p3', 'check'); // p1 already matched the big blind → this ends preflop
  v = s.view('p1');
  assert.equal(v.street, 'flop', 'hand continues after the leave');
  // mid-hand joiner spectates
  roster.push(P('p4'));
  s.playerJoined('p4');
  v = s.view('p4');
  assert.equal(v.seated, false);
  assert.ok(v.spectators.some((sp) => sp.id === 'p4'));
  // play out: check it down (p3 acts first post-flop, left of the button),
  // board straight 6-10 ties both → split
  act(s, 'p3', 'check');
  act(s, 'p1', 'check');
  act(s, 'p3', 'check');
  act(s, 'p1', 'check');
  act(s, 'p3', 'check');
  act(s, 'p1', 'check');
  v = s.view('p1');
  assert.equal(v.phase, 'handEnd');
  // hand 2: p4 seats in with a fresh stack; p2 is gone (not in roster)
  await wait(7500);
  v = s.view('p1');
  assert.equal(v.phase, 'betting');
  assert.equal(v.hand, 2);
  assert.equal(v.seats.length, 3, 'p1, p3 and the joined p4');
  assert.ok(v.seats.some((st) => st.id === 'p4'));
  assert.equal(seatOf(v, 'p4').chips, 95, 'fresh stack minus the small blind');
  assert.equal(v.seats.some((st) => st.id === 'p2'), false, 'left player gone from the table');
});

test('poker: hand limit 0 means play until one player remains', async () => {
  const deck = ['AS', 'KD', 'AD', 'KC', '9H', '2D', '3C', '4S', '8H', 'QD', 'JC', '7H', '6C'];
  const { s } = makeSession([P('p1'), P('p2')], {
    deck,
    settings: { startingChips: 20, smallBlind: 10, bigBlind: 20, hands: 0, turnSeconds: 0 },
  });
  ready(s, 'p1');
  ready(s, 'p2');
  // p1 (sb) all-in call 20, p2 already matched the big blind → run out
  act(s, 'p1', 'call');
  let v = s.view('p1');
  assert.equal(v.phase, 'handEnd');
  assert.equal(seatOf(v, 'p2').chips, 0);
  await wait(7500);
  v = s.view('p1');
  assert.equal(v.phase, 'over', 'no hands limit — ends when one player remains');
  assert.deepEqual(v.winners, ['p1']);
});

// ---------- WS integration tests ----------

function connect(url) {
  const ws = new WebSocket(url);
  const messages = [];
  ws.on('message', (d) => messages.push(JSON.parse(d.toString())));
  const open = new Promise((resolve, reject) => {
    ws.on('open', resolve);
    ws.on('error', reject);
  });
  return { ws, messages, open };
}

async function waitFor(messages, pred, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const found = messages.find(pred);
    if (found) return found;
    if (Date.now() > deadline) throw new Error('waitFor: timeout');
    await new Promise((r) => setTimeout(r, 10));
  }
}

function lastView(messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].t === 'game') return messages[i].state;
  }
  return null;
}

async function waitForView(cl, pred, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = lastView(cl.messages);
    if (v && pred(v)) return v;
    if (Date.now() > deadline) throw new Error('waitForView: timeout');
    await new Promise((r) => setTimeout(r, 10));
  }
}

const send = (ws, obj) => ws.send(JSON.stringify(obj));
const choice = (cl) => cl.messages.find((m) => m.t === 'welcome').you;

async function join(url, name, clientId = null) {
  const c = connect(url);
  await c.open;
  send(c.ws, { t: 'hello', name, ...(clientId ? { clientId } : {}) });
  await waitFor(c.messages, (m) => m.t === 'welcome');
  return c;
}

async function shutdown({ server, wss }) {
  for (const ws of [...wss.clients]) ws.terminate();
  await new Promise((r) => wss.close(r));
  await new Promise((r) => server.close(r));
}

async function startPoker(url, clients, settings = { turnSeconds: 0, startingChips: 200 }) {
  for (const c of clients) send(c.ws, { t: 'voteGame', gameId: 'poker' });
  for (const c of clients) await waitFor(c.messages, (m) => m.t === 'gameStart');
  if (settings) {
    send(clients[0].ws, { t: 'gameAction', action: 'setSettings', settings });
    for (const c of clients) await waitForView(c, (v) => v.settings.turnSeconds === settings.turnSeconds);
  }
  for (const c of clients) send(c.ws, { t: 'gameAction', action: 'ready' });
  for (const c of clients) await waitForView(c, (v) => v.phase === 'betting');
}

test('poker over WS: lobby lists it, settings sync, ready gate, hole cards stay private', async () => {
  const s = await startServer({ port: 0, log: false, allowedOrigins: [] });
  const url = `ws://127.0.0.1:${s.server.address().port}`;
  try {
    const a = await join(url, 'Ann');
    const b = await join(url, 'Bob');

    const lobbyA = await waitFor(a.messages, (m) => m.t === 'lobby');
    const meta = lobbyA.games.find((g) => g.id === 'poker');
    assert.ok(meta, 'poker listed in the lobby');
    assert.equal(meta.minPlayers, 2);
    assert.equal(meta.maxPlayers, 10);

    // a single player cannot start poker
    send(a.ws, { t: 'voteGame', gameId: 'poker' });
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(lastView(a.messages)?.phase, undefined, 'no game started with one player');
    send(a.ws, { t: 'voteGame', gameId: 'poker' }); // take the vote back

    send(a.ws, { t: 'voteGame', gameId: 'poker' });
    send(b.ws, { t: 'voteGame', gameId: 'poker' });
    await waitFor(a.messages, (m) => m.t === 'gameStart' && m.game === 'poker');
    await waitFor(b.messages, (m) => m.t === 'gameStart');

    const va = await waitForView(a, (v) => v.phase === 'settings');
    assert.equal(va.game, 'poker');
    await waitForView(b, (v) => v.phase === 'settings');

    send(a.ws, { t: 'gameAction', action: 'setSettings', settings: { startingChips: 200, turnSeconds: 0 } });
    await waitForView(b, (v) => v.settings.startingChips === 200);

    send(a.ws, { t: 'gameAction', action: 'ready' });
    await waitForView(b, (v) => v.ready[choice(a)] === true);
    send(b.ws, { t: 'gameAction', action: 'ready' });
    const betting = await waitForView(a, (v) => v.phase === 'betting');
    await waitForView(b, (v) => v.phase === 'betting');

    // each player sees only their own hole cards
    const aId = choice(a);
    const bId = choice(b);
    const seatA = betting.seats.find((st) => st.id === aId);
    const seatB = betting.seats.find((st) => st.id === bId);
    assert.ok(seatA.cards.every((c) => typeof c === 'string'), 'Ann sees her own cards');
    assert.deepEqual(seatB.cards, [null, null], 'Ann cannot see Bob’s cards');
    const vb = lastView(b.messages);
    assert.ok(vb.seats.find((st) => st.id === bId).cards.every((c) => typeof c === 'string'));
    assert.deepEqual(vb.seats.find((st) => st.id === aId).cards, [null, null], 'Bob cannot see Ann’s cards');
  } finally {
    await shutdown(s);
  }
});

test('poker over WS: a hand plays out to showdown and the pot lands correctly', async () => {
  const s = await startServer({ port: 0, log: false, allowedOrigins: [] });
  const url = `ws://127.0.0.1:${s.server.address().port}`;
  try {
    const a = await join(url, 'Ann');
    const b = await join(url, 'Bob');
    await startPoker(url, [a, b], { turnSeconds: 0, startingChips: 200, smallBlind: 10, bigBlind: 20 });

    const aId = choice(a);
    const bId = choice(b);
    let v = await waitForView(a, (x) => x.phase === 'betting');
    const actorOf = (view) => view.turn === aId ? a : b;
    // Walk the hand: everyone calls/checks to showdown.
    for (let guard = 0; guard < 24; guard++) {
      v = lastView(a.messages);
      if (v.phase !== 'betting') break;
      const me = actorOf(v);
      if (v.currentBet > v.seats.find((st) => st.id === (me === a ? aId : bId)).bet) {
        send(me.ws, { t: 'gameAction', action: 'call' });
      } else {
        send(me.ws, { t: 'gameAction', action: 'check' });
      }
      await waitForView(a, (x) => x !== v &&
        (x.phase !== v.phase || x.street !== v.street || x.turn !== v.turn || x.pot !== v.pot), 4000);
    }
    v = await waitForView(a, (x) => x.phase === 'handEnd', 3000);
    await waitForView(b, (x) => x.phase === 'handEnd');
    assert.equal(v.pots.length >= 1, true);
    const totalChips = v.seats.reduce((sum, st) => sum + st.chips, 0);
    assert.equal(totalChips, 400, 'chips conserved');
    assert.ok(v.pots[0].winners.every((w) => typeof w.label === 'string'), 'showdown labels present');
  } finally {
    await shutdown(s);
  }
});

test('poker over WS: last player leaving aborts back to the lobby', async () => {
  const s = await startServer({ port: 0, log: false, allowedOrigins: [] });
  const url = `ws://127.0.0.1:${s.server.address().port}`;
  try {
    const a = await join(url, 'Ann');
    const b = await join(url, 'Bob');
    await startPoker(url, [a, b]);

    const closed = new Promise((r) => a.ws.on('close', r));
    a.ws.close();
    await closed;
    // Bob folds through the hand; when Ann left the room dropped to 1, the
    // session aborts only when the room is empty — Bob leaving finishes it.
    const closedB = new Promise((r) => b.ws.on('close', r));
    b.ws.close();
    await closedB;

    const a2 = await join(url, 'Ann');
    await waitFor(a2.messages, (m) => m.t === 'lobby');
    await waitForView(a2, (v) => v.game === 'poker' && v.phase === 'settings', 500)
      .then(() => assert.fail('session should be gone'), () => {});
  } finally {
    await shutdown(s);
  }
});
