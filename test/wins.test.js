import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GameManager } from '../client/js/host/manager.js';
import { Room } from '../client/js/host/room.js';

// Fake room: mirrors the real Room surface GameManager touches.
function makeRoom(ids) {
  const players = new Map();
  for (const id of ids) {
    players.set(id, { id, name: id.toUpperCase(), color: '#fff', wins: 0, send: () => {} });
  }
  const broadcasts = [];
  return {
    players,
    count: players.size,
    broadcast: (msg) => broadcasts.push(msg),
    addWins(winIds) {
      const updated = [];
      for (const id of new Set(winIds ?? [])) {
        const p = players.get(id);
        if (p) { p.wins += 1; updated.push(p); }
      }
      return updated;
    },
    publicPlayer: (p) => ({ id: p.id, name: p.name, color: p.color, wins: p.wins }),
    broadcasts,
  };
}

test('endGame counts one win per winner and broadcasts the updated players', () => {
  const room = makeRoom(['p1', 'p2', 'p3']);
  const gm = new GameManager({ room });
  gm.phase = 'game';
  gm.session = { winners: ['p1', 'p1', 'p2'] }; // duplicates collapse

  gm.endGame();

  assert.equal(gm.phase, 'ended');
  assert.equal(room.players.get('p1').wins, 1);
  assert.equal(room.players.get('p2').wins, 1);
  assert.equal(room.players.get('p3').wins, 0);

  const updates = room.broadcasts.filter((m) => m.t === 'update');
  assert.equal(updates.length, 2, 'one update per winner');
  assert.deepEqual(updates.map((m) => m.player.id).sort(), ['p1', 'p2']);
  assert.equal(updates.find((m) => m.player.id === 'p1').player.wins, 1);
});

test('sessions expose winners as result.winners too (computeStandings shape)', () => {
  const room = makeRoom(['p1', 'p2']);
  const gm = new GameManager({ room });
  gm.phase = 'game';
  gm.session = { result: { winners: ['p2'] } };

  gm.endGame();

  assert.equal(room.players.get('p2').wins, 1);
  assert.equal(room.players.get('p1').wins, 0);
});

test('aborts and sessions without winners never change the counters', () => {
  const room = makeRoom(['p1', 'p2']);
  const gm = new GameManager({ room });
  gm.phase = 'game';
  gm.session = { winners: [] };

  gm.endGame();
  assert.equal(room.players.get('p1').wins, 0);

  gm.phase = 'game';
  gm.session = { winners: ['p1'] };
  gm.abortGame('Quit vote passed');
  assert.equal(room.players.get('p1').wins, 0, 'abort does not count a win');
});

// ---------- rejoin keeps wins ----------

const noop = () => {};

function joined(room, name, clientId) {
  return room.add(name, noop, clientId);
}

function leave(room, player) {
  room.remove(player.id);
}

test('rejoin with the same client id keeps the win count', () => {
  const room = new Room();
  const ben = joined(room, 'Ben', 'client-ben');
  room.addWins([ben.id]);
  assert.equal(ben.wins, 1);

  leave(room, ben);
  const back = joined(room, 'Ben', 'client-ben');

  assert.equal(back.id, ben.id, 'same player id');
  assert.equal(back.wins, 1, 'wins survive the leave+rejoin');
});

test('rejoin from a fresh client id is a brand-new player (wins start at 0)', () => {
  const room = new Room();
  const ben = joined(room, 'Ben', 'client-ben');
  room.addWins([ben.id]);

  leave(room, ben);
  // New client id (new tab/session) = a different person who happens to share
  // the name — identity is clientId-based, so no wins are inherited.
  const other = joined(room, 'Ben', 'client-ben-2');

  assert.notEqual(other.id, ben.id);
  assert.equal(other.wins, 0);
  // Ben's own identity is still parked and keeps the tally.
  const back = joined(room, 'Ben', 'client-ben');
  assert.equal(back.id, ben.id);
  assert.equal(back.wins, 1, 'wins survive the leave+rejoin via clientId');
});

test('rejoin keeps wins even when the old color was taken', () => {
  const room = new Room();
  const ben = joined(room, 'Ben', 'client-ben');
  room.addWins([ben.id]);

  leave(room, ben);
  const thief = joined(room, 'Cara', 'client-cara');
  // Cara may have grabbed Ben's color; force the case where it's taken.
  if (thief.color !== ben.color) {
    thief.color = ben.color;
  }
  const back = joined(room, 'Ben', 'client-ben');

  assert.equal(back.wins, 1, 'wins survive a color reassignment');
  assert.notEqual(back.color, undefined);
});

test('a different name on a fresh client id starts at zero wins', () => {
  const room = new Room();
  const ben = joined(room, 'Ben', 'client-ben');
  room.addWins([ben.id]);

  leave(room, ben);
  const stranger = joined(room, 'Cara', 'client-stranger');

  assert.notEqual(stranger.id, ben.id);
  assert.equal(stranger.wins, 0);
});
