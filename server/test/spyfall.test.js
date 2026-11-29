import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WebSocket } from 'ws';
import { startServer } from '../src/index.js';
import {
  create as createSpyfall, clampSettings, LOCATIONS,
} from '../src/games/spyfall.js';

// ---------- direct session tests (deterministic rng injection) ----------

const P = (id) => ({ id, name: id.toUpperCase(), color: '#ffffff' });
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function makeSession(players, { settings, rng, ...extra } = {}) {
  let ended = false;
  let aborted = null;
  const ctx = {
    players: () => players.map((p) => ({ ...p })),
    sendTo: () => {},
    broadcast: () => {},
    sendViews: () => {},
    end: () => { ended = true; },
    abort: (text) => { ended = true; aborted = text; },
    ...(rng ? { rng } : {}),
    ...extra, // guessSeconds / roundSeconds test hooks
  };
  const s = createSpyfall(ctx);
  if (settings) {
    assert.equal(s.action(P(players[0].id), { action: 'setSettings', settings }), true);
  }
  s.start();
  return { s, ended: () => ended, aborted: () => aborted };
}

const ready = (s, id) => assert.equal(s.action(P(id), { action: 'ready' }), true);
const spyOf = (s) => {
  for (const p of ['p1', 'p2', 'p3', 'p4']) {
    const v = s.view(p);
    if (v && v.role === 'spy') return p;
  }
  throw new Error('no spy found');
};
const crewIds = (s, ids) => ids.filter((id) => s.view(id).role === 'crew');
const voteAll = (s, ids, targetOf) => {
  for (const id of ids) {
    const target = targetOf(id);
    assert.equal(s.action(P(id), { action: 'vote', suspect: target }), true, `${id} votes ${target}`);
  }
};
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

test('clampSettings: round timer, spy count and question timer clamped', () => {
  assert.deepEqual(clampSettings({ roundMinutes: -5 }), { roundMinutes: 0 });
  assert.deepEqual(clampSettings({ roundMinutes: 99 }), { roundMinutes: 30 });
  assert.deepEqual(clampSettings({ spyCount: 3 }), { spyCount: 1 });
  assert.deepEqual(clampSettings({ spyCount: '2' }), { spyCount: 2 });
  assert.deepEqual(clampSettings({ askSeconds: 7 }), { askSeconds: 7 });
  assert.deepEqual(clampSettings({ askSeconds: -1 }), { askSeconds: 0 });
  assert.deepEqual(clampSettings({ nonsense: 'x' }), {});
});

test('location pack: plenty of locations, each with a full role list, unique names', () => {
  assert.ok(LOCATIONS.length >= 20, `got ${LOCATIONS.length} locations`);
  const names = new Set();
  for (const loc of LOCATIONS) {
    names.add(loc.name);
    assert.ok(loc.roles.length >= 4, `${loc.name} needs roles`);
    assert.ok(loc.roles.every((r) => typeof r === 'string' && r.length > 0));
  }
  assert.equal(names.size, LOCATIONS.length, 'location names are unique');
});

test('spyfall: ready gate starts the round; only crew see the location', () => {
  const { s } = makeSession([P('p1'), P('p2'), P('p3')], { rng: () => 0 });
  assert.equal(s.view('p1').phase, 'settings');
  assert.equal(s.view('p1').game, 'spyfall');
  assert.equal('location' in s.view('p1'), false, 'no location before the deal');

  ready(s, 'p1');
  assert.equal(s.view('p2').phase, 'settings', 'one ready is not enough');
  ready(s, 'p2');
  ready(s, 'p3');

  const spyId = spyOf(s);
  const crew = crewIds(s, ['p1', 'p2', 'p3']);
  assert.equal(crew.length, 2, 'one spy, two crew');

  const spyView = s.view(spyId);
  assert.equal(spyView.phase, 'play');
  assert.equal(spyView.role, 'spy');
  assert.equal('location' in spyView, false, 'the spy never sees the location');
  assert.equal('roles' in spyView, false);
  assert.equal(spyView.turn, 'p1', 'first questioner is seated');

  const location = s.view(crew[0]).location;
  assert.equal(typeof location, 'string');
  assert.ok(Array.isArray(s.view(crew[0]).roles) && s.view(crew[0]).roles.length >= 4);
  // Privacy: the location string must not appear anywhere in the spy's payload.
  assert.equal(JSON.stringify(spyView).includes(JSON.stringify(location).slice(1, -1)), false,
    'location leaked into the spy view');
  // And the spy list is public nowhere during play.
  assert.equal('spies' in spyView, false);
  assert.equal('spies' in s.view(crew[0]), false);
});

test('spyfall: vote validation (not your phase, self, unknown suspect)', () => {
  const { s } = makeSession([P('p1'), P('p2'), P('p3')], { rng: () => 0, settings: { askSeconds: 0 } });
  ready(s, 'p1');
  ready(s, 'p2');
  ready(s, 'p3');
  assert.equal(s.action(P('p1'), { action: 'vote', suspect: 'p2' }), false, 'voting before a vote is called');
  assert.equal(s.action(P('p1'), { action: 'accuse' }), true, 'any seated player calls the vote');
  assert.equal(s.view('p1').phase, 'vote');
  assert.equal(s.action(P('p1'), { action: 'vote', suspect: 'p1' }), false, 'cannot vote for yourself');
  assert.equal(s.action(P('p1'), { action: 'vote', suspect: 'zz' }), false, 'unknown suspect');
  assert.equal(s.action(P('p1'), { action: 'accuse' }), false, 'cannot call a second vote');
  // A call vote can be taken back by not voting — but voting twice is allowed (change vote).
  const crew = crewIds(s, ['p1', 'p2', 'p3']);
  const target = crew[0] === 'p1' ? crew[1] : crew[0];
  assert.equal(s.action(P('p1'), { action: 'vote', suspect: target }), true);
  assert.equal(s.action(P('p1'), { action: 'vote', suspect: target }), true, 're-voting is allowed');
});

test('spyfall: accusing a crew member lets the spy win', () => {
  const { s } = makeSession([P('p1'), P('p2'), P('p3')], { rng: () => 0, settings: { askSeconds: 0 } });
  ready(s, 'p1');
  ready(s, 'p2');
  ready(s, 'p3');
  const spyId = spyOf(s);
  const crew = crewIds(s, ['p1', 'p2', 'p3']);
  const accused = crew[0];
  const location = s.view(crew[0]).location;
  assert.equal(s.action(P(crew.find((id) => id !== accused)), { action: 'accuse' }), true);
  // Everyone blames the accused — whoever they are, nobody votes for themselves.
  voteAll(s, ['p1', 'p2', 'p3'], (id) => (id === accused ? crew[1] : accused));
  const v = s.view('p1');
  assert.equal(v.phase, 'over');
  assert.equal(v.result.spyWon, true, 'the vote missed — spy wins');
  assert.equal(v.result.spyCaught, false);
  assert.equal(v.result.reason, 'wrong');
  assert.deepEqual(v.result.spies, [spyId]);
  assert.deepEqual(v.result.winners, [spyId]);
  assert.equal(v.result.location, location, 'location revealed at the end');
  assert.ok(v.log.some((l) => l.includes('not the spy')));
});

test('spyfall: a split vote lets the spy escape', () => {
  const { s } = makeSession([P('p1'), P('p2'), P('p3'), P('p4')], { rng: () => 0, settings: { askSeconds: 0 } });
  ready(s, 'p1');
  ready(s, 'p2');
  ready(s, 'p3');
  ready(s, 'p4');
  assert.equal(s.action(P('p1'), { action: 'accuse' }), true);
  assert.equal(s.action(P('p1'), { action: 'vote', suspect: 'p2' }), true);
  assert.equal(s.action(P('p2'), { action: 'vote', suspect: 'p1' }), true);
  assert.equal(s.action(P('p3'), { action: 'vote', suspect: 'p4' }), true);
  assert.equal(s.view('p1').phase, 'vote', 'not everyone has voted yet');
  assert.equal(s.action(P('p4'), { action: 'vote', suspect: 'p3' }), true);
  const v = s.view('p1');
  assert.equal(v.phase, 'over');
  assert.equal(v.result.spyWon, true);
  assert.equal(v.result.reason, 'split');
});

test('spyfall: the caught spy guesses right and steals the win', () => {
  const { s } = makeSession([P('p1'), P('p2'), P('p3')], { rng: () => 0, settings: { askSeconds: 0 } });
  ready(s, 'p1');
  ready(s, 'p2');
  ready(s, 'p3');
  const spyId = spyOf(s);
  const crew = crewIds(s, ['p1', 'p2', 'p3']);
  const location = s.view(crew[0]).location;
  assert.equal(s.action(P(crew[0]), { action: 'accuse' }), true);
  voteAll(s, ['p1', 'p2', 'p3'], (id) => (id === spyId ? crew[0] : spyId));
  assert.equal(s.view('p1').phase, 'spyGuess');
  assert.equal(s.view('p1').accused, spyId);
  // The caught spy gets the public pack (names only, not the answer).
  assert.ok(Array.isArray(s.view(spyId).pack) && s.view(spyId).pack.includes(location));
  assert.equal('pack' in s.view(crew[0]), false, 'the pack is for the spy');
  assert.equal(s.view(crew[0]).location, location, 'the crew still hold their card');

  // Guesses are matched loosely (case/spacing).
  assert.equal(s.action(P(spyId), { action: 'spyGuess', location: `  ${location.toLowerCase()}  ` }), true);
  const v = s.view('p1');
  assert.equal(v.phase, 'over');
  assert.equal(v.result.spyWon, true, 'right guess — the spy steals it');
  assert.equal(v.result.spyCaught, true);
  assert.equal(v.result.reason, 'caught-right');
  assert.deepEqual(v.result.winners, [spyId]);
});

test('spyfall: a wrong guess (or giving up) hands the win to the crew', () => {
  const { s } = makeSession([P('p1'), P('p2'), P('p3')], { rng: () => 0, settings: { askSeconds: 0 } });
  ready(s, 'p1');
  ready(s, 'p2');
  ready(s, 'p3');
  const spyId = spyOf(s);
  const crew = crewIds(s, ['p1', 'p2', 'p3']);
  assert.equal(s.action(P(crew[0]), { action: 'accuse' }), true);
  voteAll(s, ['p1', 'p2', 'p3'], (id) => (id === spyId ? crew[0] : spyId));
  assert.equal(s.action(P(spyId), { action: 'spyGuess', location: 'The Moon' }), true);
  let v = s.view('p1');
  assert.equal(v.phase, 'over');
  assert.equal(v.result.spyWon, false);
  assert.equal(v.result.spyCaught, true);
  assert.equal(v.result.reason, 'caught-wrong');
  assert.equal(v.result.spyGuess, 'The Moon');
  assert.equal(v.result.winners.length, 2, 'both crew members win');

  // Giving up behaves the same, with no guess on record.
  const s2 = makeSession([P('p1'), P('p2'), P('p3')], { rng: () => 0, settings: { askSeconds: 0 } }).s;
  ready(s2, 'p1');
  ready(s2, 'p2');
  ready(s2, 'p3');
  const spyId2 = spyOf(s2);
  const crew2 = crewIds(s2, ['p1', 'p2', 'p3']);
  assert.equal(s2.action(P(crew2[0]), { action: 'accuse' }), true);
  voteAll(s2, ['p1', 'p2', 'p3'], (id) => (id === spyId2 ? crew2[0] : spyId2));
  assert.equal(s2.action(P(spyId2), { action: 'giveUp' }), true);
  v = s2.view('p1');
  assert.equal(v.phase, 'over');
  assert.equal(v.result.spyWon, false);
  assert.equal(v.result.spyGuess, null);
});

test('spyfall: the caught spy runs out of guess time', async () => {
  const { s } = makeSession([P('p1'), P('p2'), P('p3')], {
    rng: () => 0,
    settings: { askSeconds: 0 },
    guessSeconds: 0.2,
  });
  ready(s, 'p1');
  ready(s, 'p2');
  ready(s, 'p3');
  const spyId = spyOf(s);
  const crew = crewIds(s, ['p1', 'p2', 'p3']);
  assert.equal(s.action(P(crew[0]), { action: 'accuse' }), true);
  voteAll(s, ['p1', 'p2', 'p3'], (id) => (id === spyId ? crew[0] : spyId));
  const v = await until(() => {
    const view = s.view('p1');
    return view.phase === 'over' ? view : null;
  });
  assert.equal(v.result.spyWon, false);
  assert.equal(v.result.reason, 'caught-wrong');
  assert.equal(v.result.spyGuess, null, 'no guess made in time');
});

test('spyfall: the round timer hands the win to the spy', async () => {
  const { s } = makeSession([P('p1'), P('p2'), P('p3')], {
    rng: () => 0,
    settings: { askSeconds: 0 },
    roundSeconds: 0.2,
  });
  ready(s, 'p1');
  ready(s, 'p2');
  ready(s, 'p3');
  const v = await until(() => {
    const view = s.view('p1');
    return view.phase === 'over' ? view : null;
  });
  assert.equal(v.result.spyWon, true);
  assert.equal(v.result.reason, 'time');
  assert.equal('location' in v, false, 'the over view carries result, not the raw location');
  assert.equal(v.result.location, 'Airplane', 'rng=0 picks the first location');
});

test('spyfall: the question timer rotates the asker', async () => {
  const { s } = makeSession([P('p1'), P('p2'), P('p3')], { settings: { askSeconds: 1 } });
  ready(s, 'p1');
  ready(s, 'p2');
  ready(s, 'p3');
  const first = s.view('p1').turn;
  assert.ok(first, 'a questioner is seated');
  const next = await until(() => {
    const t = s.view('p1').turn;
    return t && t !== first ? t : null;
  });
  assert.ok(['p1', 'p2', 'p3'].includes(next));
});

test('spyfall: leavers - the spy fleeing ends the round for the crew', () => {
  const roster = [P('p1'), P('p2'), P('p3')];
  const { s, ended } = makeSession(roster, { rng: () => 0, settings: { askSeconds: 0 } });
  ready(s, 'p1');
  ready(s, 'p2');
  ready(s, 'p3');
  const spyId = spyOf(s);
  roster.splice(roster.findIndex((p) => p.id === spyId), 1);
  s.playerLeft(spyId);
  const v = s.view('p1');
  assert.equal(v.phase, 'over');
  assert.equal(v.result.spyWon, false);
  assert.equal(v.result.reason, 'fled');
  assert.equal(ended(), true);
});

test('spyfall: a leaver during the vote removes their ballot and resolves', () => {
  const roster = [P('p1'), P('p2'), P('p3')];
  const { s } = makeSession(roster, { rng: () => 0, settings: { askSeconds: 0 } });
  ready(s, 'p1');
  ready(s, 'p2');
  ready(s, 'p3');
  const spyId = spyOf(s);
  assert.equal(s.action(P('p1'), { action: 'accuse' }), true);
  // p1 and p2 vote for each other; p3 (no vote yet) leaves — remaining votes split.
  assert.equal(s.action(P('p1'), { action: 'vote', suspect: 'p2' }), true);
  assert.equal(s.action(P('p2'), { action: 'vote', suspect: 'p1' }), true);
  roster.splice(roster.findIndex((p) => p.id === 'p3'), 1);
  s.playerLeft('p3');
  const v = s.view('p1');
  assert.equal(v.phase, 'over', 'the remaining ballots decided it');
  assert.equal(v.result.spyWon, true, 'a 1–1 split lets the spy escape');
  assert.equal(v.result.reason, 'split');
});

test('spyfall: too few players aborts the round; empty room aborts too', () => {
  const roster = [P('p1'), P('p2'), P('p3')];
  const { s, ended, aborted } = makeSession(roster, { rng: () => 0, settings: { askSeconds: 0 } });
  ready(s, 'p1');
  ready(s, 'p2');
  ready(s, 'p3');
  const spyId = spyOf(s);
  const crew = crewIds(s, ['p1', 'p2', 'p3']);
  roster.splice(roster.findIndex((p) => p.id === crew[0]), 1);
  s.playerLeft(crew[0]); // a crew member leaves: 2 players remain → abort
  assert.equal(ended(), true);
  assert.ok(aborted().includes('too few players'));

  const roster2 = [P('p1'), P('p2'), P('p3')];
  const s2 = makeSession(roster2, { rng: () => 0, settings: { askSeconds: 0 } }).s;
  ready(s2, 'p1');
  ready(s2, 'p2');
  ready(s2, 'p3');
  s2.playerLeft('p1');
  s2.playerLeft('p2');
  s2.playerLeft('p3');
  assert.equal(ended(), true); // empty room aborts (abort() sets the flag)
});

test('spyfall: reconnects re-seat returning players; new joiners spectate', () => {
  const roster = [P('p1'), P('p2'), P('p3'), P('p4')];
  const { s } = makeSession(roster, { rng: () => 0, settings: { askSeconds: 0 } });
  ready(s, 'p1');
  ready(s, 'p2');
  ready(s, 'p3');
  ready(s, 'p4');
  const before = s.view('p4').role;
  roster.splice(roster.findIndex((p) => p.id === 'p4'), 1);
  s.playerLeft('p4');
  assert.equal(s.view('p1').players.some((p) => p.id === 'p4'), false, 'p4 lost the seat');
  s.playerJoined(P('p4')); // same persistent player reconnects
  assert.equal(s.view('p4').role, before, 'p4 got the seat (and role) back');

  roster.push(P('p5')); // the room roster grows before the session hears about it
  s.playerJoined(P('p5')); // a brand-new player spectates
  assert.equal(s.view('p5').role, 'spectator');
  assert.equal('location' in s.view('p5'), false, 'spectators see nothing');
  assert.equal(s.view('p1').spectators.some((p) => p.id === 'p5'), true);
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

async function join(url, name) {
  const c = connect(url);
  await c.open;
  send(c.ws, { t: 'hello', name });
  await waitFor(c.messages, (m) => m.t === 'welcome');
  return c;
}

async function shutdown({ server, wss }) {
  for (const ws of [...wss.clients]) ws.terminate();
  await new Promise((r) => wss.close(r));
  await new Promise((r) => server.close(r));
}

test('spyfall over WS: lobby group, settings sync, private roles, full caught-spy loop', async () => {
  const s = await startServer({ port: 0, log: false, allowedOrigins: [] });
  const url = `ws://127.0.0.1:${s.server.address().port}`;
  try {
    const a = await join(url, 'Ann');
    const b = await join(url, 'Bob');
    const c = await join(url, 'Cyd');

    const lobbyA = await waitFor(a.messages, (m) => m.t === 'lobby');
    const meta = lobbyA.games.find((g) => g.id === 'spyfall');
    assert.ok(meta, 'spyfall listed in the lobby');
    assert.equal(meta.name, 'Spyfall');
    assert.equal(meta.category, 'social', 'lobby groups it under Social Deduction');
    assert.equal(meta.minPlayers, 3);
    assert.equal(meta.maxPlayers, 12);

    for (const cl of [a, b, c]) send(cl.ws, { t: 'voteGame', gameId: 'spyfall' });
    await waitFor(a.messages, (m) => m.t === 'gameStart' && m.game === 'spyfall');

    send(a.ws, { t: 'gameAction', action: 'setSettings', settings: { askSeconds: 0, roundMinutes: 0 } });
    await waitForView(b, (v) => v.settings.askSeconds === 0);

    for (const cl of [a, b, c]) send(cl.ws, { t: 'gameAction', action: 'ready' });
    const playA = await waitForView(a, (v) => v.phase === 'play');
    await waitForView(b, (v) => v.phase === 'play');
    await waitForView(c, (v) => v.phase === 'play');

    // Roles are private: exactly one client sees the spy card, two see a location.
    const views = [lastView(a.messages), lastView(b.messages), lastView(c.messages)];
    assert.equal(views.filter((v) => v.role === 'spy').length, 1);
    assert.equal(views.filter((v) => v.role === 'crew').length, 2);
    const spyCl = views[0].role === 'spy' ? a : views[1].role === 'spy' ? b : c;
    const crewCl = spyCl === a ? b : a;
    const crewView = lastView(crewCl.messages);
    const location = crewView.location;
    assert.equal(typeof location, 'string');
    assert.equal(JSON.stringify(lastView(spyCl.messages)).includes(location), false,
      'the location must not reach the spy over the wire');

    // Everyone calls the vote on the spy (they know from the views above which
    // socket that is — the server never leaks it).
    send(a.ws, { t: 'gameAction', action: 'accuse' });
    await waitForView(a, (v) => v.phase === 'vote');
    const spyId = choice(spyCl);
    const otherId = spyId === choice(a) ? choice(b) : choice(a);
    for (const cl of [a, b, c]) {
      // The spy cannot vote for themselves — they pick someone else.
      send(cl.ws, { t: 'gameAction', action: 'vote', suspect: choice(cl) === spyId ? otherId : spyId });
    }
    const guessView = await waitForView(a, (v) => v.phase === 'spyGuess');
    assert.equal(guessView.accused, spyId);

    // The spy guesses the location the crew saw.
    send(spyCl.ws, { t: 'gameAction', action: 'spyGuess', location });
    const over = await waitForView(a, (v) => v.phase === 'over');
    assert.equal(over.result.spyWon, true);
    assert.equal(over.result.spyCaught, true);
    assert.deepEqual(over.result.spies, [spyId]);
    await waitFor(a.messages, (m) => m.t === 'gameOver' && m.aborted === false);
  } finally {
    await shutdown(s);
  }
});
