import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create as createBomber } from '../client/js/host/games/bomber.js';
import { makeRoom, connect, join, waitFor, lastOf, lastView, waitForView, waitForQuitVotes, choice, endVotesOf, rosterOf, colorOfId, send, shutdown } from './helpers.js';

// Deterministic session for tests: rng always 0 → every free cell becomes a
// soft block (spawn zones stay clear), every destroyed block drops a 'bomb'
// power-up, and shuffle/sudden-death picks are stable. ctx.noTimer keeps the
// tick interval off so tests drive tick() by hand.
const P = (id) => ({ id, name: id.toUpperCase(), color: '#fff' });

function makeSession(playerIds) {
  let ended = false;
  let aborted = null;
  const ctx = {
    players: () => playerIds.map(P),
    sendTo: () => {},
    broadcast: () => {},
    sendViews: () => {},
    end: () => { ended = true; },
    abort: (text) => { ended = true; aborted = text; },
    noTimer: true,
    rng: () => 0,
  };
  const s = createBomber(ctx);
  s.start();
  return { s, ended: () => ended, aborted: () => aborted };
}

const dir = (s, id, d) => s.action(P(id), { action: 'dir', dir: d });
const bomb = (s, id) => s.action(P(id), { action: 'bomb' });
const player = (s, id) => s.players.get(id);
const cell = (s, x, y) => s.grid[y][x];
const flameAt = (s, x, y) => s.flames.has(`${x},${y}`);

test('bomber: board has a hard border, pillar grid and cleared spawn zones', () => {
  const { s } = makeSession(['p1', 'p2']);
  const v = s.view('p1');
  assert.equal(v.game, 'bomber');
  assert.equal(v.phase, 'countdown');
  assert.equal(v.grid.length, 13);
  assert.equal(v.grid[0], '#################');
  // classic pillar layout on even/even interior cells
  assert.equal(v.grid[2][2], '#');
  assert.equal(v.grid[10][14], '#');
  // corner spawn + its neighbours are clear
  assert.equal(v.grid[1][1], '.');
  assert.equal(v.grid[1][2], '.');
  assert.equal(v.grid[2][1], '.');
  // players spawned on distinct spots
  assert.notEqual(player(s, 'p1'), undefined);
  assert.notEqual(player(s, 'p2'), undefined);
  assert.notDeepEqual([player(s, 'p1').x, player(s, 'p1').y], [player(s, 'p2').x, player(s, 'p2').y]);
});

test('bomber: input is rejected before the round starts and when invalid', () => {
  const { s } = makeSession(['p1', 'p2']);
  assert.equal(dir(s, 'p1', 'up'), false, 'no movement during countdown');
  assert.equal(bomb(s, 'p1'), false, 'no bombs during countdown');
  for (let i = 0; i < 30; i++) s.tick();
  assert.equal(s.phase, 'play');
  assert.equal(dir(s, 'p1', 'diagonal'), false, 'unknown direction rejected');
  assert.equal(dir(s, 'p1', null), true, 'releasing keys is valid');
});

test('bomber: movement respects walls, cooldown and held direction', () => {
  const { s } = makeSession(['p1', 'p2']);
  for (let i = 0; i < 30; i++) s.tick();
  // pin p1 to the top-left spawn regardless of shuffle order
  player(s, 'p1').x = 1;
  player(s, 'p1').y = 1;
  player(s, 'p1').lastMove = 0;

  assert.equal(dir(s, 'p1', 'left'), true);
  s.tick();
  assert.equal(player(s, 'p1').x, 1, 'border wall blocks the move');

  assert.equal(dir(s, 'p1', 'right'), true);
  s.tick();
  assert.equal(player(s, 'p1').x, 2, 'one step onto the clear neighbour');

  s.tick(); // within the move cooldown
  assert.equal(player(s, 'p1').x, 2, 'cooldown prevents double-stepping in one tick pair');
});

test('bomber: bombs explode, blast soft blocks, drop power-ups and kill', () => {
  const { s } = makeSession(['p1', 'p2', 'p3']);
  for (let i = 0; i < 30; i++) s.tick();
  player(s, 'p1').x = 1;
  player(s, 'p1').y = 1;

  assert.equal(bomb(s, 'p1'), true);
  assert.equal(bomb(s, 'p1'), false, 'one bomb at a time at bombsMax=1');
  for (let i = 0; i < 21; i++) s.tick();
  assert.equal(s.bombs.length, 1, 'fuse still burning');
  s.tick(); // tick 22 → boom
  assert.equal(s.bombs.length, 0);
  assert.equal(flameAt(s, 1, 1), true, 'centre flame');
  assert.equal(flameAt(s, 2, 1), true, 'flame reaches range 2 through the clear zone');
  assert.equal(flameAt(s, 3, 1), true, 'soft block at the blast edge burns');
  assert.equal(cell(s, 3, 1), '.', 'soft block destroyed');
  assert.equal(cell(s, 4, 1), '*', 'blast stops after a soft block');
  assert.equal(flameAt(s, 1, 0), false, 'hard wall stops the blast');
  // rng()=0 → a 'bomb' power-up dropped where the soft block burned
  assert.deepEqual(
    s.powerups.get('3,1'), 'bomb',
    'destroyed soft blocks can drop power-ups',
  );
  // p1 was standing on the bomb → dead; the round continues with 3 players
  assert.equal(player(s, 'p1').alive, false);
  assert.equal(s.phase, 'play');
  assert.equal(player(s, 'p2').alive, true);
});

test('bomber: chain reactions set off neighbouring bombs in the same tick', () => {
  const { s } = makeSession(['p1', 'p2', 'p3']);
  for (let i = 0; i < 30; i++) s.tick();
  // open a firing lane along row 1
  for (let x = 1; x <= 5; x++) s.grid[1][x] = '.';
  s.bombs.push({ x: 2, y: 1, owner: 'p1', ticks: 1, range: 2 });
  s.bombs.push({ x: 4, y: 1, owner: 'p2', ticks: 2, range: 2 });
  s.tick();
  assert.equal(s.bombs.length, 0, 'both bombs gone in one tick');
  assert.equal(flameAt(s, 4, 1), true, 'second bomb detonated by the chain');
  assert.equal(flameAt(s, 6, 1), true, "chain bomb's own blast extended past the first");
  assert.equal(cell(s, 6, 1), '.', 'soft block at the far edge burned');
});

test('bomber: walking over a power-up picks it up', () => {
  const { s } = makeSession(['p1', 'p2', 'p3']);
  for (let i = 0; i < 30; i++) s.tick();
  player(s, 'p1').x = 1;
  player(s, 'p1').y = 1;
  player(s, 'p1').lastMove = 0;
  s.powerups.set('2,1', 'flame');
  assert.equal(dir(s, 'p1', 'right'), true);
  s.tick();
  assert.equal(player(s, 'p1').x, 2);
  assert.equal(s.powerups.has('2,1'), false, 'power-up consumed');
  assert.equal(player(s, 'p1').range, 3, 'blast range up by one');
});

test('bomber: last player standing ends the round with standings', () => {
  const { s, ended } = makeSession(['p1', 'p2']);
  for (let i = 0; i < 30; i++) s.tick();
  player(s, 'p1').x = 1;
  player(s, 'p1').y = 1;
  bomb(s, 'p1');
  for (let i = 0; i < 22 + 17; i++) s.tick(); // fuse + flame-render grace
  assert.equal(s.phase, 'over');
  assert.equal(ended(), true);
  const v = s.view('p2');
  assert.deepEqual(v.result.winners, ['p2']);
  assert.equal(v.result.standings.length, 2);
  assert.equal(v.result.standings.find((e) => e.id === 'p2').place, 1);
  assert.equal(v.result.standings.find((e) => e.id === 'p1').place, 2);
});

test('bomber: a draw when the last players die together', () => {
  const { s, ended } = makeSession(['p1', 'p2']);
  for (let i = 0; i < 30; i++) s.tick();
  // park both players next to each other with a shared fuse bomb nearby
  player(s, 'p1').x = 2; player(s, 'p1').y = 1;
  player(s, 'p2').x = 3; player(s, 'p2').y = 1;
  s.bombs.push({ x: 2, y: 1, owner: 'p1', ticks: 3, range: 2 });
  for (let i = 0; i < 3 + 17; i++) s.tick(); // fuse + flame-render grace
  assert.equal(s.phase, 'over');
  assert.deepEqual(s.winners, []);
  assert.equal(ended(), true);
});

test('bomber: leavers are handled - last one standing wins, everyone gone aborts', () => {
  const a = makeSession(['p1', 'p2']);
  for (let i = 0; i < 30; i++) a.s.tick();
  a.s.playerLeft('p2');
  assert.equal(a.s.phase, 'over', 'one player left standing → round over');
  assert.deepEqual(a.s.winners, ['p1']);
  assert.equal(a.ended(), true);

  const b = makeSession(['p1', 'p2']);
  b.s.playerLeft('p1');
  b.s.playerLeft('p2');
  // normalize the em-dash away: a raw one in a failure diff crashes node 18's
  // TAP parser under `node --test`
  assert.equal(b.aborted()?.replace(/—/g, '-'), 'Bomber cancelled - everyone left.');
  assert.equal(b.s.timer, null, 'tick loop stopped');
});

test('bomber: mid-round joiners spectate and are not on the board', () => {
  const { s } = makeSession(['p1', 'p2']);
  for (let i = 0; i < 30; i++) s.tick();
  s.playerJoined({ id: 'p9', name: 'Nine', color: '#fff' });
  assert.equal(s.players.has('p9'), false);
  assert.deepEqual(s.view('p1').spectators, ['p9']);
  assert.equal(s.view('p9').you, undefined, 'spectator has no board avatar');
});

test('bomber: draw offers during sudden death end the round as a draw', () => {
  const { s, ended } = makeSession(['p1', 'p2']);
  for (let i = 0; i < 30; i++) s.tick();
  assert.equal(s.action(P('p1'), { action: 'draw' }), false, 'no draws before sudden death');
  for (let i = 0; i < 1200; i++) s.tick();
  assert.equal(s.view('p1').sudden, true);
  assert.equal(s.action(P('p1'), { action: 'draw' }), true, 'offer registered');
  assert.deepEqual(s.view('p1').drawOffers, ['p1']);
  assert.equal(s.phase, 'play', 'round continues until everyone alive offers');
  assert.equal(s.action(P('p1'), { action: 'draw' }), true, 'clicking again takes the offer back');
  assert.deepEqual(s.view('p1').drawOffers, []);
  assert.equal(s.action(P('p1'), { action: 'draw' }), true);
  assert.equal(s.action(P('p2'), { action: 'draw' }), true);
  assert.equal(s.phase, 'over', 'unanimous draw offers end the round');
  assert.equal(ended(), true);
  const v = s.view('p1');
  assert.equal(v.result.draw, true);
  assert.deepEqual(v.result.winners, [], 'no winner on a draw');
  assert.deepEqual(v.result.standings.map((e) => e.place), [1, 1], 'survivors share first place');
});

test('bomber: draw offers need at least two alive players', () => {
  const { s } = makeSession(['p1', 'p2']);
  for (let i = 0; i < 30; i++) s.tick();
  for (let i = 0; i < 1200; i++) s.tick();
  // kill p2 without ending the round (no tick runs)
  s.players.get('p2').alive = false;
  s.deaths.push('p2');
  assert.equal(s.action(P('p2'), { action: 'draw' }), false, 'dead players cannot offer');
  assert.equal(s.action(P('p1'), { action: 'draw' }), false, 'a lone survivor cannot offer');
});

test('bomber: sudden death walls close in after the timeout', () => {
  const { s } = makeSession(['p1', 'p2']);
  for (let i = 0; i < 30; i++) s.tick();
  const hardBefore = s.grid.flat().filter((c) => c === '#').length;
  for (let i = 0; i < 1199; i++) s.tick(); // play tick 1199 - just before the threshold
  assert.equal(s.grid.flat().filter((c) => c === '#').length, hardBefore);
  for (let i = 0; i < 40; i++) s.tick(); // past play tick 1200 + one 30-tick cadence
  const hardAfter = s.grid.flat().filter((c) => c === '#').length;
  assert.ok(hardAfter > hardBefore, 'sudden death added hard blocks');
  assert.equal(s.view('p1').sudden, true);
});
