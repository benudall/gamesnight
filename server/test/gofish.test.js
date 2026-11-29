import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WebSocket } from 'ws';
import { startServer } from '../src/index.js';
import { buildDeck } from '../src/games/shared.js';
import {
  create as createGoFish, clampSettings, rankOf, rankName, rankLabel,
} from '../src/games/gofish.js';

// ---------- direct session tests (deterministic deck injection) ----------

const P = (id) => ({ id, name: id.toUpperCase(), color: '#ffffff' });
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// `deck` is the ocean: dealt as-is, one card per player per pass (p1, p2, …
// p1, p2, …). Anything not arranged lands in the ocean in buildDeck order.
function makeSession(players, { deck, settings, rng } = {}) {
  let ended = false;
  const ctx = {
    players: () => players.map((p) => ({ ...p })),
    sendTo: () => {},
    broadcast: () => {},
    sendViews: () => {},
    end: () => { ended = true; },
    abort: () => { ended = true; },
    ...(deck ? { deck } : {}),
    ...(rng ? { rng } : {}),
  };
  const s = createGoFish(ctx);
  if (settings) {
    assert.equal(s.action(P(players[0].id), { action: 'setSettings', settings }), true);
  }
  s.start();
  return { s, ended: () => ended };
}

const ready = (s, id) => assert.equal(s.action(P(id), { action: 'ready' }), true);
const ask = (s, id, target, rank) => assert.equal(s.action(P(id), { action: 'ask', player: target, rank }), true, `${id} asks ${target} for ${rank}`);
const seatOf = (v, id) => v.players.find((p) => p.id === id);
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

// Two players: p1 holds A–7 of spades, p2 holds 2–8 of hearts (no ace).
const TWO_PLAYER_DEALT = ['AS', '2H', '2S', '3H', '3S', '4H', '4S', '5H', '5S', '6H', '6S', '7H', '7S', '8H'];
function twoPlayerOcean(extraRest = []) {
  const used = new Set(TWO_PLAYER_DEALT);
  const rest = buildDeck(1).filter((c) => !used.has(c) && !extraRest.includes(c));
  return [...TWO_PLAYER_DEALT, ...extraRest, ...rest];
}

test('clampSettings: book size restricted to 2 or 4, hand size and timer clamped', () => {
  assert.deepEqual(clampSettings({ bookSize: 3 }), { bookSize: 4 });
  assert.deepEqual(clampSettings({ bookSize: '2' }), { bookSize: 2 });
  assert.deepEqual(clampSettings({ handSize: 99 }), { handSize: 10 });
  assert.deepEqual(clampSettings({ handSize: 1 }), { handSize: 3 });
  assert.deepEqual(clampSettings({ turnSeconds: -5 }), { turnSeconds: 0 });
  assert.deepEqual(clampSettings({ nonsense: 'x' }), {});
});

test('rank helpers: codes, names and plural labels', () => {
  assert.equal(rankOf('10H'), '10');
  assert.equal(rankOf('AS'), 'A');
  assert.equal(rankName('7'), 'Sevens');
  assert.equal(rankName('A'), 'Aces');
  assert.equal(rankLabel('7', 2), '2 Sevens');
  assert.equal(rankLabel('A', 1), '1 Ace');
});

test('gofish: settings phase, ready gate, deal, privacy, ocean count', () => {
  const { s } = makeSession([P('p1'), P('p2')], { deck: twoPlayerOcean() });
  let v = s.view('p1');
  assert.equal(v.phase, 'settings');
  assert.equal(v.game, 'gofish');
  assert.equal(v.players, 2);
  assert.deepEqual(v.ready, {});
  assert.equal('hand' in v, false, 'no table state before the deal');

  ready(s, 'p1');
  assert.equal(s.view('p2').phase, 'settings', 'one ready is not enough');
  ready(s, 'p2');
  v = s.view('p1');
  assert.equal(v.phase, 'play');
  assert.equal(v.turn, 'p1');
  // p1 = ocean[0,2,…,12] = A–7 of spades; p2 = 2–8 of hearts.
  assert.deepEqual(v.hand, ['AS', '2S', '3S', '4S', '5S', '6S', '7S']);
  assert.equal(v.ocean, 38);
  assert.equal(v.booksMade, 0);
  assert.equal(v.totalBooks, 13);
  assert.equal(seatOf(v, 'p1').cards, 7);
  assert.equal(seatOf(v, 'p2').cards, 7);
  assert.equal(seatOf(v, 'p1').books, 0);

  // privacy: opponent hands are counts only — the payload carries no codes
  const theirs = s.view('p2');
  assert.deepEqual(theirs.hand, ['2H', '3H', '4H', '5H', '6H', '7H', '8H']);
  assert.equal(seatOf(theirs, 'p1').cards, 7);
  assert.equal(JSON.stringify(seatOf(theirs, 'p1')).includes('"AS"'), false, 'no card codes for opponents');
  assert.equal('deck' in v, false, 'the ocean never reaches the client');
  assert.ok(v.log.some((l) => l.includes('goes first')));
});

test('gofish: a hit hands over every matching card and keeps the turn', () => {
  const { s } = makeSession([P('p1'), P('p2')], { deck: twoPlayerOcean() });
  ready(s, 'p1');
  ready(s, 'p2');
  // p2 holds no aces — a miss draws 8S (first ocean card) and passes the turn.
  ask(s, 'p1', 'p2', 'A');
  let v = s.view('p1');
  assert.equal(v.turn, 'p2');
  assert.deepEqual(v.hand, ['AS', '2S', '3S', '4S', '5S', '6S', '7S', '8S']);
  assert.equal(v.ocean, 37);
  assert.ok(v.log.some((l) => l.includes('asked P2 for Aces — go fish!')));
  assert.ok(v.log.some((l) => l.includes('drew from the ocean')));

  // p2 holds exactly one two — a hit takes it and p2 goes again.
  ask(s, 'p2', 'p1', '2');
  v = s.view('p1');
  assert.equal(v.turn, 'p2', 'a hit goes again');
  assert.equal(seatOf(v, 'p2').cards, 8);
  assert.equal(seatOf(v, 'p1').cards, 7, 'p1 lost the 2S');
  assert.ok(v.log.some((l) => l.includes('took 1 Two from P1')));

  // invalid asks are rejected: rank not held, self, done/unknown target, not your turn
  assert.equal(s.action(P('p1'), { action: 'ask', player: 'p2', rank: '2' }), false, 'p1 no longer holds a two');
  assert.equal(s.action(P('p1'), { action: 'ask', player: 'p1', rank: 'A' }), false, 'asking yourself');
  assert.equal(s.action(P('p1'), { action: 'ask', player: 'zz', rank: 'A' }), false, 'unknown target');
  assert.equal(s.action(P('p2'), { action: 'ask', player: 'p1', rank: 'A' }), false, 'not your turn');
  assert.equal(s.action(P('p1'), { action: 'ask', player: 'p2', rank: 'B' }), false, 'not a rank');
});

test('gofish: fishing the asked rank goes again', () => {
  const deck = twoPlayerOcean(['AC']); // AC sits on top of the ocean
  const { s } = makeSession([P('p1'), P('p2')], { deck });
  ready(s, 'p1');
  ready(s, 'p2');
  ask(s, 'p1', 'p2', 'A'); // p2 has no ace → fish up AC
  const v = s.view('p1');
  assert.equal(v.turn, 'p1', 'fished the asked card — go again');
  assert.ok(v.hand.includes('AC'));
  assert.equal(v.ocean, 37);
  assert.ok(v.log.some((l) => l.includes('fished the card they asked for')));
});

test('gofish: a drawn card that completes a book lays it down (turn still passes)', () => {
  // p1 holds 4S; the miss-draw of 4D pairs it in pairs mode → book laid at once.
  const deck = twoPlayerOcean(['4D']);
  const { s } = makeSession([P('p1'), P('p2')], { deck, settings: { bookSize: 2, turnSeconds: 0 } });
  ready(s, 'p1');
  ready(s, 'p2');
  ask(s, 'p1', 'p2', 'A'); // p2 holds no ace → draw 4D → pair of fours
  const v = s.view('p1');
  assert.equal(v.turn, 'p2', 'a book from a plain draw does not keep the turn');
  assert.equal(seatOf(v, 'p1').books, 1);
  assert.equal(v.booksMade, 1);
  assert.deepEqual(v.hand, ['AS', '2S', '3S', '5S', '6S', '7S'], 'both fours booked away');
  assert.ok(v.log.some((l) => l.includes('completed a book of Fours')));
});

test('gofish: books lay down automatically and count publicly (pairs mode)', () => {
  const dealt = ['AS', 'AH', 'KS', 'KH', '2S', '2H', '3S', '3H', '4S', '4H', '5S', '5H', '6S', '6H'];
  const used = new Set(dealt);
  const deck = [...dealt, ...buildDeck(1).filter((c) => !used.has(c))];
  const { s } = makeSession([P('p1'), P('p2')], { deck, settings: { bookSize: 2, turnSeconds: 0 } });
  ready(s, 'p1');
  ready(s, 'p2');
  ask(s, 'p1', 'p2', 'A'); // AS + AH → book
  let v = s.view('p1');
  assert.equal(seatOf(v, 'p1').books, 1);
  assert.equal(v.booksMade, 1);
  assert.equal(v.totalBooks, 26);
  assert.equal(v.hand.length, 6, 'booked cards left the hand');
  assert.equal(v.turn, 'p1');
  assert.ok(v.log.some((l) => l.includes('completed a book of Aces')));
  assert.ok(v.log.some((l) => l.includes('took 1 Ace from P2')));

  ask(s, 'p1', 'p2', 'K'); // KS + KH → book
  v = s.view('p1');
  assert.equal(seatOf(v, 'p1').books, 2);
  assert.equal(v.hand.length, 5);
});

test('gofish: turn timer auto-asks for AFK players', async () => {
  // rng = () => 0: auto-ask plays hand[0] (AS → 'A') at targets[0] (p2).
  // p2 holds no ace → miss → draw → turn passes.
  const { s } = makeSession([P('p1'), P('p2')], {
    deck: twoPlayerOcean(),
    settings: { turnSeconds: 1 },
    rng: () => 0,
  });
  ready(s, 'p1');
  ready(s, 'p2');
  assert.equal(s.view('p1').turn, 'p1');
  await until(() => s.view('p1').turn === 'p2', 10000);
  const v = s.view('p1');
  assert.equal(v.ocean, 37, 'the auto-ask drew from the ocean');
});

test('gofish: full pairs game plays out to standings with books on the board', () => {
  const { s } = makeSession([P('p1'), P('p2')], {
    settings: { bookSize: 2, handSize: 7, turnSeconds: 0 },
  });
  ready(s, 'p1');
  ready(s, 'p2');
  // Greedy driver: the turn player always asks for the first rank in hand.
  for (let i = 0; i < 20000; i++) {
    const turnId = s.view('p1').turn;
    if (!turnId) break;
    const v = s.view(turnId);
    const target = turnId === 'p1' ? 'p2' : 'p1';
    assert.equal(s.action(P(turnId), { action: 'ask', player: target, rank: rankOf(v.hand[0]) }), true);
    if (s.view('p1').phase === 'over') break;
  }
  const v = s.view('p1');
  assert.equal(v.phase, 'over', 'the game ended');
  assert.equal(v.standings.length, 2);
  assert.ok(v.winners.length >= 1, 'someone holds books');
  // Two book-free hands can hold at most one card per rank (26), so at least
  // 13 of the 26 pair-books are on the table when the ocean runs dry.
  assert.ok(v.standings[0].chips >= 13, `top books ${v.standings[0].chips} >= 13`);
  assert.equal(v.winners.includes(v.standings[0].id), true);
  assert.equal(typeof v.standings[0].place, 'number');
});

test('gofish: quads game plays out to standings too', () => {
  const { s } = makeSession([P('p1'), P('p2'), P('p3')], {
    settings: { bookSize: 4, handSize: 7, turnSeconds: 0 },
  });
  ready(s, 'p1');
  ready(s, 'p2');
  ready(s, 'p3');
  for (let i = 0; i < 30000; i++) {
    const turnId = s.view('p1').turn;
    if (!turnId) break;
    const v = s.view(turnId);
    const target = ['p1', 'p2', 'p3'].find((id) => id !== turnId);
    assert.equal(s.action(P(turnId), { action: 'ask', player: target, rank: rankOf(v.hand[0]) }), true);
    if (s.view('p1').phase === 'over') break;
  }
  const v = s.view('p1');
  assert.equal(v.phase, 'over');
  assert.equal(v.standings.length, 3);
  assert.equal(v.standings[0].place, 1);
  // Quads games can legitimately stall bookless (the dry-ocean round rule),
  // so only the shape is asserted here — the pairs driver asserts the counts.
  assert.ok(Array.isArray(v.winners));
});

test('gofish: leaver cards return to the ocean; turn leaver passes the turn', () => {
  const dealt = [];
  for (const r of ['A', '2', '3', '4', '5', '6', '7']) dealt.push(r + 'S', r + 'H', r + 'D');
  const used = new Set(dealt);
  const deck = [...dealt, ...buildDeck(1).filter((c) => !used.has(c))];
  const roster = [P('p1'), P('p2'), P('p3')];
  const { s } = makeSession(roster, { deck, settings: { turnSeconds: 0 } });
  ready(s, 'p1');
  ready(s, 'p2');
  ready(s, 'p3');
  assert.equal(s.view('p1').turn, 'p1');
  assert.equal(s.view('p1').ocean, 31);

  // p2 leaves mid-turn (p1 holds the turn): cards to the ocean, seat done.
  roster.splice(roster.findIndex((p) => p.id === 'p2'), 1);
  s.playerLeft('p2');
  let v = s.view('p1');
  assert.equal(v.ocean, 38, 'p2 hand returned to the ocean');
  assert.equal(seatOf(v, 'p2').out, true);
  assert.equal(seatOf(v, 'p2').cards, 0);
  assert.equal(v.turn, 'p1');
  assert.equal(s.action(P('p1'), { action: 'ask', player: 'p2', rank: 'A' }), false, 'cannot ask a done player');
  ask(s, 'p1', 'p3', 'A'); // p3 still holds the ace of diamonds
  v = s.view('p1');
  assert.equal(v.turn, 'p1', 'hit — p1 continues against p3');
  assert.equal(seatOf(v, 'p3').cards, 6);

  // The turn player leaving passes the turn to the next seat.
  const s2 = makeSession([P('p1'), P('p2'), P('p3')], { deck, settings: { turnSeconds: 0 } }).s;
  ready(s2, 'p1');
  ready(s2, 'p2');
  ready(s2, 'p3');
  s2.playerLeft('p1');
  v = s2.view('p2');
  assert.equal(v.turn, 'p2');
  assert.equal(v.ocean, 38);
  assert.equal(seatOf(v, 'p1').out, true);
});

test('gofish: everyone leaving aborts the game', () => {
  const roster = [P('p1'), P('p2')];
  const { s, ended } = makeSession(roster, { deck: twoPlayerOcean() });
  ready(s, 'p1');
  ready(s, 'p2');
  roster.splice(0, 1);
  s.playerLeft('p1');
  roster.splice(0, 1);
  s.playerLeft('p2');
  assert.equal(ended(), true, 'empty room aborts');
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

test('gofish over WS: lobby lists it, settings sync, ready gate, hands stay private', async () => {
  const s = await startServer({ port: 0, log: false, allowedOrigins: [] });
  const url = `ws://127.0.0.1:${s.server.address().port}`;
  try {
    const a = await join(url, 'Ann');
    const b = await join(url, 'Bob');

    const lobbyA = await waitFor(a.messages, (m) => m.t === 'lobby');
    const meta = lobbyA.games.find((g) => g.id === 'gofish');
    assert.ok(meta, 'gofish listed in the lobby');
    assert.equal(meta.name, 'Go Fish');
    assert.equal(meta.minPlayers, 2);
    assert.equal(meta.maxPlayers, 6);

    send(a.ws, { t: 'voteGame', gameId: 'gofish' });
    send(b.ws, { t: 'voteGame', gameId: 'gofish' });
    await waitFor(a.messages, (m) => m.t === 'gameStart' && m.game === 'gofish');
    await waitFor(b.messages, (m) => m.t === 'gameStart');

    const va = await waitForView(a, (v) => v.phase === 'settings');
    assert.equal(va.game, 'gofish');
    await waitForView(b, (v) => v.phase === 'settings');

    send(a.ws, { t: 'gameAction', action: 'setSettings', settings: { bookSize: 2, turnSeconds: 0 } });
    await waitForView(b, (v) => v.settings.bookSize === 2);

    send(a.ws, { t: 'gameAction', action: 'ready' });
    await waitForView(b, (v) => v.ready[choice(a)] === true);
    send(b.ws, { t: 'gameAction', action: 'ready' });
    const play = await waitForView(a, (v) => v.phase === 'play');
    await waitForView(b, (v) => v.phase === 'play');

    // each player sees only their own cards; opponents are counts
    const aId = choice(a);
    const bId = choice(b);
    assert.equal(play.turn, aId);
    assert.ok(Array.isArray(play.hand) && play.hand.length >= 1, 'Ann sees her own hand (deal-time pairs books may shrink it)');
    assert.equal(typeof play.players.find((p) => p.id === bId).cards, 'number', 'Bob is a count for Ann');
    const vb = lastView(b.messages);
    assert.ok(Array.isArray(vb.hand) && vb.hand.length >= 1);
    assert.equal(typeof vb.players.find((p) => p.id === aId).cards, 'number', 'Ann is a count for Bob');
    assert.equal(JSON.stringify(vb.players.find((p) => p.id === aId)).includes('"AS"'), false, 'no card codes cross the wire');

    // Ann asks Bob for the first rank in her hand; something must move.
    const beforeLen = play.hand.length;
    const beforeBooks = play.booksMade;
    const beforeOcean = play.ocean;
    const rank = rankOf(play.hand[0]);
    send(a.ws, { t: 'gameAction', action: 'ask', player: bId, rank });
    const after = await waitForView(a, (v) =>
      v.hand.length !== beforeLen || v.booksMade > beforeBooks || v.ocean < beforeOcean);
    assert.ok(after, 'the ask resolved');
  } finally {
    await shutdown(s);
  }
});

test('gofish over WS: last player leaving aborts back to the lobby', async () => {
  const s = await startServer({ port: 0, log: false, allowedOrigins: [] });
  const url = `ws://127.0.0.1:${s.server.address().port}`;
  try {
    const a = await join(url, 'Ann');
    const b = await join(url, 'Bob');
    send(a.ws, { t: 'voteGame', gameId: 'gofish' });
    send(b.ws, { t: 'voteGame', gameId: 'gofish' });
    await waitFor(a.messages, (m) => m.t === 'gameStart');
    send(a.ws, { t: 'gameAction', action: 'ready' });
    send(b.ws, { t: 'gameAction', action: 'ready' });
    await waitForView(a, (v) => v.phase === 'play');

    const closedA = new Promise((r) => a.ws.on('close', r));
    a.ws.close();
    await closedA;
    const closedB = new Promise((r) => b.ws.on('close', r));
    b.ws.close();
    await closedB;

    const a2 = await join(url, 'Ann');
    await waitFor(a2.messages, (m) => m.t === 'lobby');
    await waitForView(a2, (v) => v.game === 'gofish' && v.phase === 'settings', 500)
      .then(() => assert.fail('session should be gone'), () => {});
  } finally {
    await shutdown(s);
  }
});
