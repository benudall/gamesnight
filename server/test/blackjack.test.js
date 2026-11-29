import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WebSocket } from 'ws';
import { startServer } from '../src/index.js';
import { create as createBlackjack, clampSettings } from '../src/games/blackjack.js';
import { buildDeck } from '../src/games/shared.js';

// ---------- direct session tests (deterministic shoe injection) ----------

const P = (id) => ({ id, name: id.toUpperCase(), color: '#ffffff' });
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// Build a session against a stub ctx. `shoe` is dealt from the front, so test
// shoes list cards in exactly the order they will be drawn.
function makeSession(players, { shoe, settings } = {}) {
  let ended = false;
  const ctx = {
    players: () => players.map((p) => ({ ...p })),
    sendTo: () => {},
    broadcast: () => {},
    sendViews: () => {},
    end: () => { ended = true; },
    abort: () => { ended = true; },
    ...(shoe ? { shoe } : {}),
  };
  const s = createBlackjack(ctx);
  if (settings) {
    assert.equal(s.action(P(players[0].id), { action: 'setSettings', settings }), true);
  }
  s.start();
  return { s, ended: () => ended };
}

const ready = (s, id) => assert.equal(s.action(P(id), { action: 'ready' }), true);
const bet = (s, id, amount) => assert.equal(s.action(P(id), { action: 'bet', amount }), true);

test('clampSettings: clamps ranges and enforces min <= table max', () => {
  assert.deepEqual(clampSettings({ startingChips: 1 }), { startingChips: 10, minBet: 5 });
  assert.deepEqual(clampSettings({ minBet: 100, maxBet: 50 }), { minBet: 50, maxBet: 50 });
  assert.deepEqual(clampSettings({ minBet: 100 }), { minBet: 100 });
  assert.deepEqual(clampSettings({ decks: 99 }), { decks: 8 });
  assert.deepEqual(clampSettings({ rounds: 0 }), { rounds: 1 });
  assert.deepEqual(clampSettings({ blackjackPays: '2:1' }), { blackjackPays: '3:2' });
  assert.deepEqual(clampSettings({ turnSeconds: -5 }), { turnSeconds: 0 });
  assert.deepEqual(clampSettings({ nonsense: 'x' }), {});
});

test('blackjack: settings phase, ready gate, seats built from the roster', () => {
  const { s } = makeSession([P('p1'), P('p2')]);
  let v = s.view('p1');
  assert.equal(v.phase, 'settings');
  assert.equal(v.game, 'blackjack');
  assert.equal(v.players, 2);
  assert.deepEqual(v.ready, {});
  assert.equal('seats' in v, false, 'no table state before the first deal');

  // any player can configure; values are clamped
  assert.equal(s.action(P('p2'), { action: 'setSettings', settings: { startingChips: 250, minBet: 10 } }), true);
  assert.equal(s.action(P('p1'), { action: 'setSettings', settings: { startingChips: 1 } }), true);
  v = s.view('p2');
  assert.equal(v.settings.startingChips, 10); // clamped up from 1
  assert.equal(v.settings.minBet, 10);

  // one ready is not enough
  ready(s, 'p1');
  assert.equal(s.view('p1').phase, 'settings');
  assert.equal(s.view('p2').ready.p1, true);
  // unready toggle works
  ready(s, 'p1');
  assert.equal(s.view('p1').ready.p1, undefined);
  ready(s, 'p1');
  // second ready starts the round
  ready(s, 'p2');
  v = s.view('p1');
  assert.equal(v.phase, 'bet');
  assert.equal(v.seats.length, 2);
  assert.equal(v.seats[0].chips, 10); // starting chips honored
  assert.equal(v.seats[0].bet, null);
  assert.equal(v.seats[0].out, false);
  assert.deepEqual(v.dealer.cards, []);
  assert.equal(v.turn, null);
});

test('blackjack: natural blackjack pays 3:2, or 6:5 when configured', () => {
  const shoe = ['AS', 'KS', '2S', '3S', '4S', '5S', '6S', '7S'];
  const { s } = makeSession([P('p1')], { shoe });
  ready(s, 'p1');
  bet(s, 'p1', 10);
  let v = s.view('p1');
  assert.equal(v.phase, 'roundEnd', 'all-natural table skips straight to settlement');
  assert.deepEqual(v.seats[0].results, [{ outcome: 'blackjack', delta: 15 }]);
  assert.equal(v.seats[0].chips, 515); // 500 - 10 + 10 + floor(10 * 1.5)
  assert.equal(v.dealer.total, 20); // 2+3 → hits 4,5,6
  assert.deepEqual(v.dealer.cards, ['2S', '3S', '4S', '5S', '6S']);

  // 6:5 payout
  const s2 = makeSession([P('p1')], { shoe, settings: { blackjackPays: '6:5' } }).s;
  ready(s2, 'p1');
  bet(s2, 'p1', 10);
  v = s2.view('p1');
  assert.deepEqual(v.seats[0].results, [{ outcome: 'blackjack', delta: 12 }]);
  assert.equal(v.seats[0].chips, 512);
});

test('blackjack: dealer blackjack is peeked; player natural pushes against it', () => {
  // dealer A+K beats the 5 the player holds
  {
    const { s } = makeSession([P('p1')], { shoe: ['2S', '3S', 'AS', 'KH'] });
    ready(s, 'p1');
    bet(s, 'p1', 10);
    const v = s.view('p1');
    assert.equal(v.phase, 'roundEnd');
    assert.deepEqual(v.seats[0].results, [{ outcome: 'lose', delta: -10 }]);
    assert.equal(v.seats[0].chips, 490);
    assert.deepEqual(v.dealer.cards, ['AS', 'KH']);
  }
  // player natural vs dealer natural → push
  {
    const { s } = makeSession([P('p1')], { shoe: ['AS', 'KS', 'AH', 'KH'] });
    ready(s, 'p1');
    bet(s, 'p1', 10);
    const v = s.view('p1');
    assert.deepEqual(v.seats[0].results, [{ outcome: 'push', delta: 0 }]);
    assert.equal(v.seats[0].chips, 500);
  }
});

test('blackjack: hole card hidden during play; hit, bust and stand settle', () => {
  const shoe = ['10S', '9H', '10D', '10C', '5S'];
  const { s } = makeSession([P('p1')], { shoe });
  ready(s, 'p1');
  bet(s, 'p1', 10);
  let v = s.view('p1');
  assert.equal(v.phase, 'play');
  assert.equal(v.turn, 'p1');
  assert.deepEqual(v.seats[0].hands[0].cards, ['10S', '9H']);
  assert.equal(v.seats[0].hands[0].total, 19);
  assert.deepEqual(v.dealer.cards, ['10D', null], 'hole card masked');
  assert.equal(v.dealer.total, null);

  // hit into a bust — hand ends immediately, dealer still plays out
  assert.equal(s.action(P('p1'), { action: 'hit' }), true);
  v = s.view('p1');
  assert.equal(v.phase, 'roundEnd');
  assert.equal(v.seats[0].hands[0].busted, true);
  assert.equal(v.seats[0].hands[0].total, 24);
  assert.deepEqual(v.seats[0].results, [{ outcome: 'bust', delta: -10 }]);
  assert.equal(v.seats[0].chips, 490);
  assert.equal(v.turn, null);
  assert.deepEqual(v.dealer.cards, ['10D', '10C']);
});

test('blackjack: dealer bust pays 1:1 to a stood hand', () => {
  const shoe = ['10S', '9H', '6S', '10C', '10D'];
  const { s } = makeSession([P('p1')], { shoe });
  ready(s, 'p1');
  bet(s, 'p1', 10);
  assert.equal(s.action(P('p1'), { action: 'stand' }), true);
  const v = s.view('p1');
  assert.equal(v.phase, 'roundEnd');
  assert.equal(v.dealer.total, 26); // 6+10 → hits 10 → bust
  assert.deepEqual(v.seats[0].results, [{ outcome: 'win', delta: 10 }]);
  assert.equal(v.seats[0].chips, 510);
});

test('blackjack: double doubles the bet, takes exactly one card', () => {
  const shoe = ['5S', '2S', '3S', '4S', '5H', '6S', '7S', '8S'];
  const { s } = makeSession([P('p1')], { shoe });
  ready(s, 'p1');
  bet(s, 'p1', 10);
  assert.equal(s.view('p1').phase, 'play');
  assert.equal(s.action(P('p1'), { action: 'double' }), true);
  const v = s.view('p1');
  assert.equal(v.phase, 'roundEnd');
  const h = v.seats[0].hands[0];
  assert.equal(h.doubled, true);
  assert.equal(h.bet, 20);
  assert.deepEqual(h.cards, ['5S', '2S', '5H']);
  assert.equal(h.total, 12);
  assert.deepEqual(v.seats[0].results, [{ outcome: 'lose', delta: -20 }]);
  assert.equal(v.seats[0].chips, 480); // 500 - 10 (bet) - 10 (double), lost
});

test('blackjack: split plays both hands in order', () => {
  const shoe = ['8S', '8H', '2S', '2H', '9S', '9H', '10S', '10H'];
  const { s } = makeSession([P('p1')], { shoe });
  ready(s, 'p1');
  bet(s, 'p1', 10);
  assert.equal(s.action(P('p1'), { action: 'split' }), true);
  let v = s.view('p1');
  assert.equal(v.phase, 'play');
  assert.equal(v.seats[0].hands.length, 2);
  assert.deepEqual(v.seats[0].hands[0].cards, ['8S', '9S']);
  assert.deepEqual(v.seats[0].hands[1].cards, ['8H', '9H']);
  assert.equal(v.turn, 'p1');
  assert.equal(v.turnHand, 0, 'play continues on the first hand');

  assert.equal(s.action(P('p1'), { action: 'stand' }), true);
  v = s.view('p1');
  assert.equal(v.turnHand, 1, 'then the second hand');
  assert.equal(s.action(P('p1'), { action: 'stand' }), true);
  v = s.view('p1');
  assert.equal(v.phase, 'roundEnd');
  assert.equal(v.dealer.total, 24); // 2+2 → hits 10,10 → bust
  assert.deepEqual(v.seats[0].results, [
    { outcome: 'win', delta: 10 },
    { outcome: 'win', delta: 10 },
  ]);
  assert.equal(v.seats[0].chips, 520); // 500 - 10 - 10 (split) + 20 + 20
});

test('blackjack: split aces get one card each; 21 after split is not blackjack', () => {
  const shoe = ['AS', 'AH', '5S', '5H', '9S', '10S', '2D', '2C', '3D'];
  const { s } = makeSession([P('p1')], { shoe });
  ready(s, 'p1');
  bet(s, 'p1', 10);
  assert.equal(s.action(P('p1'), { action: 'split' }), true);
  const v = s.view('p1');
  assert.equal(v.phase, 'roundEnd', 'split aces are done immediately');
  assert.deepEqual(v.seats[0].hands[0].cards, ['AS', '9S']); // soft 20
  assert.deepEqual(v.seats[0].hands[1].cards, ['AH', '10S']); // 21, not blackjack
  assert.equal(v.dealer.total, 17); // 5+5 → hits 2,2,3
  assert.deepEqual(v.seats[0].results, [
    { outcome: 'win', delta: 10 },
    { outcome: 'win', delta: 10 }, // 1:1, not the 3:2 blackjack bonus
  ]);
  assert.equal(v.seats[0].chips, 520);
});

test('blackjack: dealer stands (S17) or hits (H17) on soft 17 per settings', () => {
  const shoe = ['10S', '9H', 'AS', '6H', '2S', '2C'];
  {
    const { s } = makeSession([P('p1')], { shoe });
    ready(s, 'p1');
    bet(s, 'p1', 10);
    assert.equal(s.action(P('p1'), { action: 'stand' }), true);
    const v = s.view('p1');
    assert.equal(v.dealer.total, 17);
    assert.deepEqual(v.dealer.cards, ['AS', '6H'], 'stands on soft 17');
    assert.deepEqual(v.seats[0].results, [{ outcome: 'win', delta: 10 }]); // 19 vs 17
  }
  {
    // H17: dealer must hit soft 17 — takes one more card (soft 19), stands
    const { s } = makeSession([P('p1')], { shoe, settings: { dealerHitsSoft17: true } });
    ready(s, 'p1');
    bet(s, 'p1', 10);
    assert.equal(s.action(P('p1'), { action: 'stand' }), true);
    const v = s.view('p1');
    assert.equal(v.dealer.total, 19);
    assert.equal(v.dealer.cards.length, 3);
    assert.deepEqual(v.seats[0].results, [{ outcome: 'push', delta: 0 }]); // 19 vs 19
  }
});

test('blackjack: turn order follows seat order; out-of-turn actions ignored', () => {
  const shoe = ['10S', '10C', '9H', '9S', '5S', '5H', '2S', '2H', '3S'];
  const { s } = makeSession([P('p1'), P('p2')], { shoe });
  ready(s, 'p1');
  ready(s, 'p2');
  bet(s, 'p1', 5);
  bet(s, 'p2', 5);
  let v = s.view('p1');
  assert.equal(v.phase, 'play');
  assert.equal(v.turn, 'p1');

  // p2 acts out of turn → ignored
  assert.equal(s.action(P('p2'), { action: 'hit' }), false);
  assert.equal(s.view('p1').turn, 'p1');
  assert.equal(s.view('p1').seats[1].hands[0].cards.length, 2, 'no card taken');

  assert.equal(s.action(P('p1'), { action: 'stand' }), true);
  v = s.view('p1');
  assert.equal(v.turn, 'p2');
  assert.equal(s.action(P('p2'), { action: 'stand' }), true);
  v = s.view('p1');
  assert.equal(v.phase, 'roundEnd');
  assert.equal(v.dealer.total, 17); // 5+5 → hits 2,2,3
  assert.deepEqual(v.seats[0].results, [{ outcome: 'win', delta: 5 }]);
  assert.deepEqual(v.seats[1].results, [{ outcome: 'win', delta: 5 }]);
  assert.equal(v.seats[0].chips, 505);
  assert.equal(v.seats[1].chips, 505);
});

test('blackjack: bets clamp to the rules (min, table max, all-in below min)', () => {
  // deterministic shoe: no natural or dealer blackjack ends the round early
  // (p1 2H 4S, p2 3D 5C, dealer 6H 7D)
  const noBj = ['2H', '3D', '4S', '5C', '6H', '7D'];
  const usedA = new Set(noBj);
  const { s } = makeSession([P('p1'), P('p2')], {
    shoe: [...noBj, ...buildDeck(1).filter((c) => !usedA.has(c))],
    settings: { minBet: 10, maxBet: 50, startingChips: 100 },
  });
  ready(s, 'p1');
  ready(s, 'p2');
  bet(s, 'p1', 3); // below min → clamped to 10
  bet(s, 'p2', 999); // above table max → clamped to 50 — table full → deal
  const v = s.view('p1');
  assert.equal(v.phase, 'play', 'both bets placed - immediate deal');
  assert.equal(v.seats[0].bet, 10);
  assert.equal(v.seats[1].bet, 50);
  assert.equal(v.seats[0].hands[0].bet, 10);

  // short stack may go all-in below the minimum
  // (deterministic shoe: no natural or dealer blackjack — p1 5H 9D, dealer 3S 7C)
  const used = new Set(['5H', '9D', '3S', '7C']);
  const shoe = ['5H', '9D', '3S', '7C', ...buildDeck(1).filter((c) => !used.has(c))];
  const { s: s2 } = makeSession([P('p1')], { shoe, settings: { minBet: 50, startingChips: 20 } });
  ready(s2, 'p1');
  bet(s2, 'p1', 5); // less than min but all he has
  const v2 = s2.view('p1');
  assert.equal(v2.phase, 'play');
  assert.equal(v2.seats[0].bet, 20);
  assert.equal(v2.seats[0].hands[0].bet, 20);
});

test('blackjack: betting deadline auto-bets the minimum', async () => {
  // deterministic shoe: no natural or dealer blackjack ends the round early
  // (p1 2H 3D, p2 4S 5C, dealer 6H 7D)
  const noBj2 = ['2H', '4S', '3D', '5C', '6H', '7D'];
  const usedB = new Set(noBj2);
  const { s } = makeSession([P('p1'), P('p2')], {
    shoe: [...noBj2, ...buildDeck(1).filter((c) => !usedB.has(c))],
    settings: { turnSeconds: 1 },
  });
  ready(s, 'p1');
  ready(s, 'p2');
  bet(s, 'p1', 25);
  assert.equal(s.view('p1').phase, 'bet', 'p2 has not bet yet');
  await wait(1300);
  const v = s.view('p1');
  assert.equal(v.phase, 'play', 'deadline passed - p2 auto-bet and the hand dealt');
  assert.equal(v.seats[1].bet, 5);
});

test('blackjack: turn timeout stands the hand', async () => {
  const shoe = ['10S', '9H', '5S', '5H', '2S', '2H', '3S'];
  const { s } = makeSession([P('p1')], { shoe, settings: { turnSeconds: 1 } });
  ready(s, 'p1');
  bet(s, 'p1', 10);
  await wait(1300);
  const v = s.view('p1');
  assert.equal(v.phase, 'roundEnd', 'auto-stand - dealer played - settled');
  assert.equal(v.seats[0].hands[0].done, true);
  assert.deepEqual(v.seats[0].hands[0].cards, ['10S', '9H'], 'no card was taken');
});

test('blackjack: sit-out seats skip the round; all-sit-out rounds skip cleanly', async () => {
  const shoe = ['10S', '9H', '5S', '5H', '2S', '2H', '3S'];
  const { s } = makeSession([P('p1'), P('p2')], { shoe, settings: { turnSeconds: 1, rounds: 2 } });
  ready(s, 'p1');
  ready(s, 'p2');
  bet(s, 'p1', 0); // sit out
  bet(s, 'p2', 10);
  let v = s.view('p1');
  assert.equal(v.phase, 'play');
  assert.equal(v.seats[0].hands.length, 0, 'sat out, no cards');
  assert.equal(v.turn, 'p2');
  assert.equal(s.action(P('p2'), { action: 'stand' }), true);
  v = s.view('p1');
  assert.equal(v.phase, 'roundEnd');
  assert.deepEqual(v.seats[0].results, [], 'sat out, nothing to settle');
  assert.equal(v.seats[0].chips, 500, 'sat out, chips untouched');
  assert.equal(v.seats[1].chips, 510); // 19 vs dealer 17

  await wait(2700); // intermission → round 2 betting
  v = s.view('p1');
  assert.equal(v.phase, 'bet');
  assert.equal(v.round, 2);
});

test('blackjack: everyone busting ends the game early with no winner', async () => {
  const shoe = ['10S', '10C', '9H', '9S', '2S', '2H', '10D', '10H', '3S', '3H', '4S', '4H'];
  const { s, ended } = makeSession([P('p1'), P('p2')], { shoe, settings: { rounds: 5, turnSeconds: 1 } });
  ready(s, 'p1');
  ready(s, 'p2');
  bet(s, 'p1', 500); // all-in
  bet(s, 'p2', 500);
  assert.equal(s.action(P('p1'), { action: 'hit' }), true); // 29 bust
  assert.equal(s.action(P('p2'), { action: 'hit' }), true); // 29 bust
  let v = s.view('p1');
  assert.equal(v.phase, 'roundEnd');
  assert.equal(v.seats[0].chips, 0);
  assert.equal(v.seats[1].chips, 0);
  await wait(2700); // intermission → no one left with chips → game over
  v = s.view('p1');
  assert.equal(v.phase, 'over');
  assert.deepEqual(v.winners, [], 'the house wins when everyone busts');
  assert.equal(v.standings.length, 2);
  assert.equal(ended(), true);
});

test('blackjack: final round ends the game with standings', async () => {
  const shoe = ['10S', '9H', '5S', '5H', '2S', '2H', '3S'];
  const { s, ended } = makeSession([P('p1'), P('p2')], { shoe, settings: { rounds: 1, turnSeconds: 1 } });
  ready(s, 'p1');
  ready(s, 'p2');
  bet(s, 'p1', 10);
  bet(s, 'p2', 0);
  assert.equal(s.action(P('p1'), { action: 'stand' }), true); // 19; dealer makes 17
  await wait(2700);
  const v = s.view('p1');
  assert.equal(v.phase, 'over');
  assert.deepEqual(v.winners, ['p1']);
  assert.equal(v.standings[0].id, 'p1');
  assert.equal(v.standings[0].place, 1);
  assert.equal(v.standings[0].chips, 510);
  assert.equal(v.standings[1].id, 'p2');
  assert.equal(v.standings[1].place, 2);
  assert.equal(ended(), true);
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

// Vote blackjack, skip through settings (fast timers), and get to betting.
async function startBlackjack(url, clients, settings = { turnSeconds: 1, startingChips: 250 }) {
  for (const c of clients) send(c.ws, { t: 'voteGame', gameId: 'blackjack' });
  for (const c of clients) await waitFor(c.messages, (m) => m.t === 'gameStart');
  if (settings) {
    send(clients[0].ws, { t: 'gameAction', action: 'setSettings', settings });
    for (const c of clients) await waitForView(c, (v) => v.settings.turnSeconds === settings.turnSeconds);
  }
  for (const c of clients) send(c.ws, { t: 'gameAction', action: 'ready' });
  for (const c of clients) await waitForView(c, (v) => v.phase === 'bet');
}

test('blackjack over WS: lobby lists it, settings sync, ready gate, bet then deal', async () => {
  const s = await startServer({ port: 0, log: false, allowedOrigins: [] });
  const url = `ws://127.0.0.1:${s.server.address().port}`;
  try {
    const a = await join(url, 'Ann');
    const b = await join(url, 'Bob');

    const lobbyA = await waitFor(a.messages, (m) => m.t === 'lobby');
    const meta = lobbyA.games.find((g) => g.id === 'blackjack');
    assert.ok(meta, 'blackjack listed in the lobby');
    assert.equal(meta.minPlayers, 1);
    assert.equal(meta.maxPlayers, 12);

    send(a.ws, { t: 'voteGame', gameId: 'blackjack' });
    send(b.ws, { t: 'voteGame', gameId: 'blackjack' });
    await waitFor(a.messages, (m) => m.t === 'gameStart' && m.game === 'blackjack');
    await waitFor(b.messages, (m) => m.t === 'gameStart');

    const va = await waitForView(a, (v) => v.phase === 'settings');
    assert.equal(va.game, 'blackjack');
    await waitForView(b, (v) => v.phase === 'settings');

    // settings changes propagate to everyone
    send(a.ws, { t: 'gameAction', action: 'setSettings', settings: { startingChips: 250 } });
    await waitForView(b, (v) => v.settings.startingChips === 250);
    await waitForView(a, (v) => v.settings.startingChips === 250);

    // one ready is not enough
    send(a.ws, { t: 'gameAction', action: 'ready' });
    await waitForView(b, (v) => v.ready[choice(a)] === true);
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(lastView(b.messages).phase, 'settings', 'still waiting for Bob');

    // second ready → betting phase
    send(b.ws, { t: 'gameAction', action: 'ready' });
    await waitForView(a, (v) => v.phase === 'bet');
    await waitForView(b, (v) => v.phase === 'bet');

    // bets → the deal (both bet → immediate)
    send(a.ws, { t: 'gameAction', action: 'bet', amount: 25 });
    send(b.ws, { t: 'gameAction', action: 'bet', amount: 25 });
    const dealt = await waitForView(a, (v) => v.phase === 'play' || v.phase === 'roundEnd');
    for (const seat of dealt.seats) {
      if (dealt.phase === 'play') assert.equal(seat.hands[0].cards.length, 2);
      else assert.ok(seat.results, 'dealer blackjack settled the round instantly');
    }
    if (dealt.phase === 'play') {
      assert.equal(dealt.dealer.cards[1], null, 'hole card hidden over the wire');
      assert.notEqual(dealt.turn, null);
    }
  } finally {
    await shutdown(s);
  }
});

test('blackjack over WS: full round settles chips consistently, rematch resets', async () => {
  const s = await startServer({ port: 0, log: false, allowedOrigins: [] });
  const url = `ws://127.0.0.1:${s.server.address().port}`;
  try {
    const a = await join(url, 'Ann');
    const b = await join(url, 'Bob');
    await startBlackjack(url, [a, b]);

    send(a.ws, { t: 'gameAction', action: 'bet', amount: 25 });
    send(b.ws, { t: 'gameAction', action: 'bet', amount: 25 });
    const dealt = await waitForView(a, (v) => v.phase === 'play' || v.phase === 'roundEnd');
    if (dealt.phase === 'play') {
      const aId = choice(a);
      const bId = choice(b);
      // stand in seat order; naturals may skip a player entirely
      const vAfterA = await waitForView(b, (v) => v.phase === 'roundEnd' || (v.phase === 'play' && v.turn !== aId));
      if (vAfterA.phase === 'play') send(b.ws, { t: 'gameAction', action: 'stand' });
    }
    const end = await waitForView(a, (v) => v.phase === 'roundEnd');
    await waitForView(b, (v) => v.phase === 'roundEnd');
    for (const seat of end.seats) {
      assert.ok(seat.results && seat.results.length, 'every betting seat has results');
      const delta = seat.results.reduce((sum, r) => sum + r.delta, 0);
      // Split/double wagers net out: chips = starting stack + sum of deltas.
      assert.equal(seat.chips, 250 + delta, 'chips = starting stack + sum of deltas');
    }

    // fast-forward through the intermission → next betting round (round 2)
    await waitForView(a, (v) => v.phase === 'bet' && v.round === 2, 5000);
    // chips carry over between rounds
    const carried = lastView(a.messages).seats;
    assert.equal(carried[0].chips, end.seats[0].chips);
  } finally {
    await shutdown(s);
  }
});

test('blackjack over WS: mid-round joiner spectates, gets a seat next round', async () => {
  const s = await startServer({ port: 0, log: false, allowedOrigins: [] });
  const url = `ws://127.0.0.1:${s.server.address().port}`;
  try {
    const a = await join(url, 'Ann');
    const b = await join(url, 'Bob');
    await startBlackjack(url, [a, b]);
    send(a.ws, { t: 'gameAction', action: 'bet', amount: 25 });
    send(b.ws, { t: 'gameAction', action: 'bet', amount: 25 });
    await waitForView(a, (v) => v.phase === 'play' || v.phase === 'roundEnd');

    // Cara joins mid-round: no seat yet
    const c = await join(url, 'Cara');
    const vc = await waitForView(c, (v) => v.game === 'blackjack');
    assert.equal(vc.seated, false);
    assert.ok(vc.spectators.some((sp) => sp.id === choice(c)), 'listed as spectator');
    const va = lastView(a.messages);
    assert.ok(va.spectators.some((sp) => sp.id === choice(c)), 'visible to the table');

    // play out the round → next round seats Cara with the starting stack
    const aId = choice(a);
    const bId = choice(b);
    const vAfterA = await waitForView(b, (v) => v.phase === 'roundEnd' || (v.phase === 'play' && v.turn !== aId));
    if (vAfterA.phase === 'play') send(b.ws, { t: 'gameAction', action: 'stand' });
    await waitForView(c, (v) => v.phase === 'roundEnd');
    await waitForView(c, (v) => v.phase === 'bet' && v.seated === true, 5000);
    const seatC = lastView(c.messages).seats.find((seat) => seat.id === choice(c));
    assert.equal(seatC.chips, 250, 'fresh stack for the newcomer');
    assert.ok(lastView(a.messages).seats.some((seat) => seat.id === choice(c)));
  } finally {
    await shutdown(s);
  }
});

test('blackjack over WS: last player leaving aborts back to the lobby', async () => {
  const s = await startServer({ port: 0, log: false, allowedOrigins: [] });
  const url = `ws://127.0.0.1:${s.server.address().port}`;
  try {
    const a = await join(url, 'Ann');
    send(a.ws, { t: 'voteGame', gameId: 'blackjack' });
    await waitFor(a.messages, (m) => m.t === 'gameStart');
    send(a.ws, { t: 'gameAction', action: 'ready' });
    await waitForView(a, (v) => v.phase === 'bet');

    const closed = new Promise((r) => a.ws.on('close', r));
    a.ws.close();
    await closed;

    const a2 = await join(url, 'Ann');
    // Rejoining lands in the lobby — the session was aborted when the room
    // emptied (the aborted broadcast itself has no audience).
    await waitFor(a2.messages, (m) => m.t === 'lobby');
    await waitForView(a2, (v) => v.game === 'blackjack' && v.phase === 'settings', 500)
      .then(() => assert.fail('session should be gone'), () => {});
  } finally {
    await shutdown(s);
  }
});

test('blackjack over WS: current actor leaving mid-hand advances the round', async () => {
  const s = await startServer({ port: 0, log: false, allowedOrigins: [] });
  const url = `ws://127.0.0.1:${s.server.address().port}`;
  try {
    const a = await join(url, 'Ann');
    const b = await join(url, 'Bob');
    const c = await join(url, 'Cara');
    await startBlackjack(url, [a, b, c]);
    send(a.ws, { t: 'gameAction', action: 'bet', amount: 25 });
    send(b.ws, { t: 'gameAction', action: 'bet', amount: 25 });
    send(c.ws, { t: 'gameAction', action: 'bet', amount: 25 });
    const dealt = await waitForView(a, (v) => v.phase === 'play' || v.phase === 'roundEnd');
    if (dealt.phase === 'play') {
      const aId = choice(a);
      const bId = choice(b);
      const cId = choice(c);
      // whoever has the turn leaves → the turn moves on (or the dealer plays)
      const turnId = dealt.turn;
      const leaver = turnId === aId ? a : turnId === bId ? b : c;
      const closed = new Promise((r) => leaver.ws.on('close', r));
      leaver.ws.close();
      await closed;
      // the round must still reach settlement
      const remaining = [a, b, c].filter((cl) => cl !== leaver);
      await waitForView(remaining[0], (v) => v.phase === 'roundEnd', 5000);
    }
  } finally {
    await shutdown(s);
  }
});
