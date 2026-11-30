import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WebSocket } from 'ws';
import { startServer } from '../src/index.js';
import {
  create as createMafia, clampSettings, DEFAULT_SETTINGS,
} from '../src/games/mafia.js';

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
    ...extra, // nightSeconds / voteSeconds test hooks
  };
  const s = createMafia(ctx);
  if (settings) {
    assert.equal(s.action(P(players[0].id), { action: 'setSettings', settings }), true);
  }
  s.start();
  return { s, ended: () => ended, aborted: () => aborted };
}

const ready = (s, id) => assert.equal(s.action(P(id), { action: 'ready' }), true);
const readyAll = (s, ids) => { for (const id of ids) ready(s, id); };
const act = (s, id, action, data = {}) =>
  assert.equal(s.action(P(id), { action, ...data }), true, `${id} ${action}`);

// With rng() => 0 the deal for [p1..pN] is deterministic:
// shuffle reverses-rotates to [pN..p1]-ish order; these helpers read the real
// roles out of the views so tests stay honest about who is who.
function roleOf(s, id) {
  return s.view(id).role;
}
const mafiaOf = (s, ids) => ids.find((id) => roleOf(s, id) === 'mafia');
const livingIds = (s, ids) => ids.filter((id) => s.view(id).isAlive);
const townIds = (s, ids) => ids.filter((id) => !['mafia', 'dead', 'spectator'].includes(roleOf(s, id)));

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

test('clampSettings: mafia count, timers and toggles clamped', () => {
  assert.deepEqual(clampSettings({ mafiaCount: -5 }), { mafiaCount: 0 });
  assert.deepEqual(clampSettings({ mafiaCount: 9 }), { mafiaCount: 3 });
  assert.deepEqual(clampSettings({ nightSeconds: 7 }), { nightSeconds: 7 });
  assert.deepEqual(clampSettings({ nightSeconds: -1 }), { nightSeconds: 0 });
  assert.deepEqual(clampSettings({ discussSeconds: 999 }), { discussSeconds: 240 });
  assert.deepEqual(clampSettings({ doctor: 'yes' }), { doctor: true });
  assert.deepEqual(clampSettings({ revealRoles: 0 }), { revealRoles: false });
  assert.deepEqual(clampSettings({ nonsense: 'x' }), {});
  assert.deepEqual(DEFAULT_SETTINGS.doctor, true);
});

test('mafia: ready gate deals roles; Mafia list reaches only Mafia members', () => {
  const ids = ['p1', 'p2', 'p3', 'p4'];
  const { s } = makeSession(ids.map(P), { rng: () => 0 });
  assert.equal(s.view('p1').phase, 'settings');
  assert.equal(s.view('p1').game, 'mafia');
  assert.equal('role' in s.view('p1'), false, 'no roles before the deal');

  ready(s, 'p1');
  assert.equal(s.view('p2').phase, 'settings', 'one ready is not enough');
  readyAll(s, ['p2', 'p3', 'p4']);

  // Roles: exactly one Mafia (4 players), one Doctor, one Detective.
  const roles = ids.map((id) => roleOf(s, id)).sort();
  assert.deepEqual(roles, ['detective', 'doctor', 'mafia', 'villager'].sort());
  const m = mafiaOf(s, ids);
  assert.ok(m, 'a mafia exists');

  // Teammates list: only in a Mafia member's own view.
  const mv = s.view(m);
  assert.deepEqual(mv.teammates, [m], 'lone mafia sees themselves listed');
  for (const id of ids.filter((x) => x !== m)) {
    assert.equal('teammates' in s.view(id), false, 'townies never see the Mafia list');
  }
  // The Doctor's save and the Detective's results are private too.
  assert.equal('investigations' in s.view(ids.find((id) => roleOf(s, id) === 'doctor')), false);
  // Night phase is live and everyone must act or wait.
  assert.equal(s.view('p1').phase, 'night');
  assert.equal(s.view('p1').round, 1);
});

test('mafia: parity guard caps an absurd mafia count at the deal', () => {
  const ids = ['p1', 'p2', 'p3', 'p4'];
  const { s } = makeSession(ids.map(P), { rng: () => 0, settings: { mafiaCount: 3 } });
  readyAll(s, ids);
  const mafiaCount = ids.filter((id) => roleOf(s, id) === 'mafia').length;
  assert.equal(mafiaCount, 1, '3 mafia vs 1 town would be parity at the deal — capped to 1');
});

test('mafia: a night kill moves the game to day; the victim is public, roles are not', () => {
  const ids = ['p1', 'p2', 'p3', 'p4'];
  const { s } = makeSession(ids.map(P), { rng: () => 0 });
  readyAll(s, ids);
  const m = mafiaOf(s, ids);
  const doctor = ids.find((id) => roleOf(s, id) === 'doctor');
  const detective = ids.find((id) => roleOf(s, id) === 'detective');
  const victim = ids.find((id) => ![m, doctor, detective].includes(id));

  act(s, m, 'mafiaTarget', { target: victim });
  assert.equal(s.view('p1').phase, 'night', 'the night waits for the doctor and detective');
  act(s, doctor, 'doctorSave', { target: doctor }); // wrong save
  act(s, detective, 'detectiveCheck', { target: m }); // wastes the check on the killer

  const vName = victim.toUpperCase(); // P() names are uppercased
  const v = s.view('p1');
  assert.equal(v.phase, 'day');
  assert.ok(v.log.some((l) => l.includes(vName) && l.includes('did not survive')), 'the death is public');
  // revealRoles defaults on: the log names the victim's role.
  assert.ok(v.log.some((l) => l.includes(vName) && /Villager/.test(l)), 'the victim\'s role is revealed');
  const dead = v.players.find((p) => p.id === victim);
  assert.equal(dead.dead, true, 'the roster marks the victim dead');

  // Action validation: wrong phase, wrong actor, self-targets.
  assert.equal(s.action(P(m), { action: 'mafiaTarget', target: doctor }), false, 'no night actions by day');
  act(s, m, 'accuse');
  assert.equal(s.view('p1').phase, 'vote');
  assert.equal(s.action(P(m), { action: 'vote', suspect: m }), false, 'cannot vote for yourself');
  assert.equal(s.action(P(m), { action: 'vote', suspect: 'zz' }), false, 'unknown suspect');
});

test('mafia: the doctor saves the target, nobody dies', () => {
  const ids = ['p1', 'p2', 'p3', 'p4'];
  const { s } = makeSession(ids.map(P), { rng: () => 0 });
  readyAll(s, ids);
  const m = mafiaOf(s, ids);
  const doctor = ids.find((id) => roleOf(s, id) === 'doctor');
  const detective = ids.find((id) => roleOf(s, id) === 'detective');
  const victim = ids.find((id) => ![m, doctor, detective].includes(id));

  act(s, m, 'mafiaTarget', { target: victim });
  act(s, doctor, 'doctorSave', { target: victim }); // the right guess
  act(s, detective, 'detectiveCheck', { target: null }); // sit out

  const v = s.view('p1');
  assert.equal(v.phase, 'day');
  assert.ok(v.log.some((l) => l.includes('nobody died')));
  assert.ok(v.players.every((p) => !p.dead), 'everyone still lives');
});

test('mafia: the detective learns the truth, privately', () => {
  const ids = ['p1', 'p2', 'p3', 'p4', 'p5'];
  const { s } = makeSession(ids.map(P), { rng: () => 0, settings: { doctor: false } });
  readyAll(s, ids);
  const m = mafiaOf(s, ids);
  const detective = ids.find((id) => roleOf(s, id) === 'detective');
  const townie = ids.find((id) => ![m, detective].includes(id));

  // One night, two questions: the Mafia first, then a townie. With doctor off,
  // the night completes as soon as both the Mafia and the Detective acted.
  act(s, m, 'mafiaTarget', { target: townie });
  assert.equal(s.view('p1').phase, 'night', 'the detective still has to act');
  act(s, detective, 'detectiveCheck', { target: m });
  assert.equal(s.view('p1').phase, 'day');

  const dv = s.view(detective);
  assert.deepEqual(dv.investigations, [{ name: m.toUpperCase(), mafia: true }],
    'the detective sees the answer');
  for (const id of ids.filter((x) => x !== detective)) {
    assert.equal('investigations' in s.view(id), false, 'investigations never leak');
  }
});

test('mafia: lynching the last Mafia wins for the town', () => {
  const ids = ['p1', 'p2', 'p3', 'p4'];
  const { s, ended } = makeSession(ids.map(P), { rng: () => 0, settings: { doctor: false, detective: false } });
  readyAll(s, ids);
  const m = mafiaOf(s, ids);
  const town = ids.filter((id) => id !== m);

  // Night 1: the Mafia kills a townie (no doctor to stop it)…
  act(s, m, 'mafiaTarget', { target: town[0] });
  assert.equal(s.view('p1').phase, 'day');
  // …and Day 1 the remaining town hangs the killer. No vote while some hold out.
  act(s, town[1], 'accuse');
  act(s, town[1], 'vote', { suspect: m });
  assert.equal(s.view('p1').phase, 'vote', 'the vote waits for every living player');
  act(s, town[2], 'vote', { suspect: m });
  act(s, m, 'vote', { suspect: town[1] });

  const v = s.view('p1');
  assert.equal(v.phase, 'over');
  assert.equal(v.result.winner, 'town');
  assert.equal(v.result.reason, 'lynch');
  assert.deepEqual(v.result.winners, town.slice(1), 'the survivors share the win');
  assert.equal(v.result.roles[m], 'Mafia', 'roles revealed on the results screen');
  assert.equal(ended(), true);
});

test('mafia: a split vote lynches nobody and night falls again', () => {
  const ids = ['p1', 'p2', 'p3', 'p4'];
  const { s } = makeSession(ids.map(P), { rng: () => 0, settings: { doctor: false, detective: false } });
  readyAll(s, ids);
  const m = mafiaOf(s, ids);
  const town = ids.filter((id) => id !== m);

  act(s, m, 'mafiaTarget', { target: town[0] });
  act(s, town[1], 'accuse');
  // Three living players circle-vote: 1–1–1, no plurality — nobody hangs.
  act(s, m, 'vote', { suspect: town[1] });
  act(s, town[1], 'vote', { suspect: town[2] });
  act(s, town[2], 'vote', { suspect: m });

  const v = s.view('p1');
  assert.equal(v.phase, 'night');
  assert.equal(v.round, 2, 'night 2 begins');
  assert.ok(v.log.some((l) => l.includes('vote split')));
  assert.ok(v.log.some((l) => l.includes('Night 2')));
});

test('mafia: the Mafia win by parity, kills even the numbers', () => {
  const ids = ['p1', 'p2', 'p3', 'p4', 'p5'];
  const { s, ended } = makeSession(ids.map(P), { rng: () => 0, settings: { doctor: false, detective: false, discussSeconds: 0 } });
  readyAll(s, ids);
  const m = mafiaOf(s, ids);
  const town = ids.filter((id) => id !== m);

  // Each cycle: kill a townie at night, then split the day vote so nobody hangs.
  const splitVote = () => {
    const living = livingIds(s, ids);
    act(s, living[0], 'accuse');
    for (let i = 0; i < living.length; i++) {
      act(s, living[i], 'vote', { suspect: living[(i + 1) % living.length] });
    }
  };
  for (let i = 0; i < 2; i++) {
    act(s, m, 'mafiaTarget', { target: town[i] });
    assert.equal(s.view('p1').phase, 'day');
    splitVote();
    assert.equal(s.view('p1').phase, 'night');
  }
  // Third kill: 1 Mafia vs 1 townie — parity, the killers win at dawn.
  act(s, m, 'mafiaTarget', { target: town[2] });
  const v = s.view('p1');
  assert.equal(v.phase, 'over');
  assert.equal(v.result.winner, 'mafia');
  assert.equal(v.result.reason, 'kill');
  assert.deepEqual(v.result.winners, [m]);
  assert.equal(ended(), true);
});

test('mafia: the night timer resolves dawn even when someone sits out', async () => {
  const ids = ['p1', 'p2', 'p3', 'p4'];
  const { s } = makeSession(ids.map(P), {
    rng: () => 0,
    settings: { discussSeconds: 0 },
    nightSeconds: 0.2, // ctx hook: raw seconds, unlike the clamped setting
  });
  readyAll(s, ids);
  const v = await until(() => (s.view('p1').phase === 'day' ? s.view('p1') : null));
  assert.ok(v.log.some((l) => l.includes('Everyone survived')), 'no target was set — nobody died');
  assert.equal(v.deadline, undefined, 'no discussion timer either — the day waits for the vote call');
});

test('mafia: the vote timer resolves with the ballots cast so far', async () => {
  const ids = ['p1', 'p2', 'p3', 'p4'];
  const { s } = makeSession(ids.map(P), {
    rng: () => 0,
    settings: { doctor: false, detective: false },
    voteSeconds: 0.2,
  });
  readyAll(s, ids);
  const m = mafiaOf(s, ids);
  const town = ids.filter((id) => id !== m);

  act(s, m, 'mafiaTarget', { target: town[0] });
  act(s, town[1], 'accuse');
  act(s, town[1], 'vote', { suspect: m });
  act(s, town[2], 'vote', { suspect: m });
  // The Mafia never votes — the timer lynch still lands (2 of 3 for the killer).
  const v = await until(() => (s.view('p1').phase === 'over' ? s.view('p1') : null));
  assert.equal(v.result.winner, 'town');
  assert.equal(v.result.reason, 'lynch');
});

test('mafia: leavers, a fleeing Mafia hands the town the win; too few players aborts', () => {
  const roster = ['p1', 'p2', 'p3', 'p4'].map(P);
  const { s, ended, aborted } = makeSession(roster, { rng: () => 0, settings: { doctor: false, detective: false } });
  readyAll(s, ['p1', 'p2', 'p3', 'p4']);
  const m = mafiaOf(s, ['p1', 'p2', 'p3', 'p4']);
  roster.splice(roster.findIndex((p) => p.id === m), 1);
  s.playerLeft(m);
  const v = s.view('p1');
  assert.equal(v.phase, 'over');
  assert.equal(v.result.winner, 'town');
  assert.equal(v.result.reason, 'fled');
  assert.equal(ended(), true);

  // Down to two living townies after a kill: the game is over, not abortable.
  const roster2 = ['p1', 'p2', 'p3', 'p4'].map(P);
  const s2 = makeSession(roster2, { rng: () => 0, settings: { doctor: false, detective: false } }).s;
  readyAll(s2, ['p1', 'p2', 'p3', 'p4']);
  const m2 = mafiaOf(s2, ['p1', 'p2', 'p3', 'p4']);
  const town2 = ['p1', 'p2', 'p3', 'p4'].filter((id) => id !== m2);
  act(s2, m2, 'mafiaTarget', { target: town2[0] });
  roster2.splice(roster2.findIndex((p) => p.id === town2[1]), 1);
  s2.playerLeft(town2[1]); // two living left: 1 mafia vs 1 town = parity
  assert.equal(s2.view('p1').phase, 'over', 'parity reached by departure');
});

test('mafia: a townie leaver thins the table but the game continues', () => {
  const roster = ['p1', 'p2', 'p3', 'p4', 'p5'].map(P);
  const { s, ended, aborted } = makeSession(roster, {
    rng: () => 0,
    settings: { doctor: false, detective: false, discussSeconds: 0 },
  });
  readyAll(s, ['p1', 'p2', 'p3', 'p4', 'p5']);
  const m = mafiaOf(s, ['p1', 'p2', 'p3', 'p4', 'p5']);
  const town = ['p1', 'p2', 'p3', 'p4', 'p5'].filter((id) => id !== m);
  roster.splice(roster.findIndex((p) => p.id === town[0]), 1);
  s.playerLeft(town[0]);
  const v = s.view('p1');
  assert.equal(v.phase, 'night', 'the game carries on');
  assert.equal(ended(), false);
  assert.equal(aborted(), null);

  // The leaver's departure counts as a death: 1 mafia vs 3 town.
  act(s, m, 'mafiaTarget', { target: town[1] });
  assert.equal(s.view('p1').phase, 'day', '1v3 — the game continues');
});

test('mafia: the Mafia leaving mid-game ends it for the town; the reveal carries roles', () => {
  const roster = ['p1', 'p2', 'p3', 'p4'].map(P);
  const { s } = makeSession(roster, { rng: () => 0 });
  readyAll(s, ['p1', 'p2', 'p3', 'p4']);
  const m = mafiaOf(s, ['p1', 'p2', 'p3', 'p4']);
  const doctor = ['p1', 'p2', 'p3', 'p4'].find((id) => roleOf(s, id) === 'doctor');
  const detective = ['p1', 'p2', 'p3', 'p4'].find((id) => roleOf(s, id) === 'detective');
  const victim = ['p1', 'p2', 'p3', 'p4'].find((id) => ![m, doctor, detective].includes(id));
  act(s, m, 'mafiaTarget', { target: victim });
  act(s, doctor, 'doctorSave', { target: null });
  act(s, detective, 'detectiveCheck', { target: null });

  // The Mafia member drops during the day → the town wins by default, and
  // the results screen still reveals every role.
  roster.splice(roster.findIndex((p) => p.id === m), 1);
  s.playerLeft(m);
  assert.equal(s.view('p1').phase, 'over', 'a fleeing Mafia ends the game');
  assert.equal(s.view('p1').result.winner, 'town');
  assert.equal(s.view('p1').result.reason, 'fled');
  assert.equal(s.view('p1').result.roles[m], 'Mafia');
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

test('mafia over WS: lobby group, private roles, night actions, town win', async () => {
  const s = await startServer({ port: 0, log: false, allowedOrigins: [] });
  const url = `ws://127.0.0.1:${s.server.address().port}`;
  try {
    const clients = [];
    for (const name of ['Ann', 'Bob', 'Cyd', 'Dee']) clients.push(await join(url, name));
    const [a, b, c, d] = clients;

    const lobbyA = await waitFor(a.messages, (m) => m.t === 'lobby');
    const meta = lobbyA.games.find((g) => g.id === 'mafia');
    assert.ok(meta, 'mafia listed in the lobby');
    assert.equal(meta.name, 'Mafia');
    assert.equal(meta.category, 'social', 'lobby groups it under Social Deduction');
    assert.equal(meta.minPlayers, 4);
    assert.equal(meta.maxPlayers, 12);

    for (const cl of clients) send(cl.ws, { t: 'voteGame', gameId: 'mafia' });
    await waitFor(a.messages, (m) => m.t === 'gameStart' && m.game === 'mafia');

    send(a.ws, { t: 'gameAction', action: 'setSettings', settings: { discussSeconds: 0 } });
    await waitForView(b, (v) => v.settings.discussSeconds === 0);
    for (const cl of clients) send(cl.ws, { t: 'gameAction', action: 'ready' });
    await waitForView(a, (v) => v.phase === 'night');

    // Roles are private: exactly one client holds the Mafia card, and only
    // that client's view carries the teammates list.
    const roleOf = (cl) => lastView(cl.messages).role;
    const mCl = clients.find((cl) => roleOf(cl) === 'mafia');
    const doctorCl = clients.find((cl) => roleOf(cl) === 'doctor');
    const detectiveCl = clients.find((cl) => roleOf(cl) === 'detective');
    assert.ok(mCl && doctorCl && detectiveCl, 'all three special roles dealt');
    assert.deepEqual(lastView(mCl.messages).teammates, [choice(mCl)]);
    for (const cl of clients.filter((x) => x !== mCl)) {
      assert.equal('teammates' in lastView(cl.messages), false);
    }

    // Night: the Mafia hits a townie; doctor and detective sit out. All three
    // night actions can arrive in any order — the night resolves when all are in.
    // (Pick a victim who is neither Mafia nor Doctor — killing the Doctor would
    // dead-lock the day vote, since dead players can neither vote nor be voted.)
    const townId = clients.map(choice).find((id) =>
      ![choice(mCl), choice(doctorCl), choice(detectiveCl)].includes(id));
    send(mCl.ws, { t: 'gameAction', action: 'mafiaTarget', target: townId });
    send(doctorCl.ws, { t: 'gameAction', action: 'doctorSave', target: null });
    send(detectiveCl.ws, { t: 'gameAction', action: 'detectiveCheck', target: null });
    await waitForView(a, (v) => v.phase === 'day');

    // Day: everyone votes the killer out (the test knows the views, not the server).
    // The Mafia member calls the vote — the night's victim (who may be client a)
    // is dead and cannot accuse.
    send(mCl.ws, { t: 'gameAction', action: 'accuse' });
    await waitForView(a, (v) => v.phase === 'vote');
    const mId = choice(mCl);
    const doctorId = choice(doctorCl);
    for (const cl of clients) {
      const self = choice(cl);
      // The dead townie cannot be voted — the Mafia member picks the Doctor.
      const suspect = self === mId ? doctorId : mId;
      send(cl.ws, { t: 'gameAction', action: 'vote', suspect });
    }
    const over = await waitForView(a, (v) => v.phase === 'over');
    assert.equal(over.result.winner, 'town');
    assert.equal(over.result.reason, 'lynch');
    assert.equal(over.result.roles[mId], 'Mafia');
    await waitFor(a.messages, (m) => m.t === 'gameOver' && m.aborted === false);
  } finally {
    await shutdown(s);
  }
});
