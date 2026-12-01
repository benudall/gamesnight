import { test } from 'node:test';
import assert from 'node:assert/strict';
import { meta, create as createGridRush } from '../client/js/host/games/gridrush.js';
import { makeRoom, connect, join, waitFor, lastOf, lastView, waitForView, waitForQuitVotes, choice, endVotesOf, rosterOf, colorOfId, send, shutdown } from './helpers.js';

// Deterministic session for tests. rng=0 → every tile is gold (rng()<0.2) and
// spawns land on the first free cell (floor(0*n)=0). ctx.noTimer keeps the
// tick interval off so tests drive tick() by hand.
const P = (id) => ({ id, name: id.toUpperCase(), color: '#fff' });

function makeSession(playerIds, rng = () => 0) {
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
    rng,
  };
  const s = createGridRush(ctx);
  s.start();
  return { s, ended: () => ended, aborted: () => aborted };
}

const claim = (s, id, x, y) => s.action(P(id), { action: 'claim', x, y });
const drive = (s, n) => { for (let i = 0; i < n; i++) s.tick(); };
const goPlay = (s) => {
  drive(s, 30);
  assert.equal(s.phase, 'play');
};

test('gridrush: meta exposes an action-category game for 2-12 players', () => {
  assert.equal(meta.id, 'gridrush');
  assert.equal(meta.category, 'action');
  assert.equal(meta.minPlayers, 2);
  assert.equal(meta.maxPlayers, 12);
});

test('gridrush: board view shape during countdown', () => {
  const { s } = makeSession(['p1', 'p2']);
  const v = s.view('p1');
  assert.equal(v.game, 'gridrush');
  assert.equal(v.phase, 'countdown');
  assert.equal(v.w, 14);
  assert.equal(v.h, 9);
  assert.deepEqual(v.tiles, []);
  assert.deepEqual(v.scores.map((e) => e.id), ['p1', 'p2']);
  assert.equal(v.countdown > 0, true);
  assert.equal(v.result, undefined);
});

test('gridrush: claims are rejected during the countdown and for bad input', () => {
  const { s } = makeSession(['p1', 'p2']);
  assert.equal(claim(s, 'p1', 1, 1), false, 'no claims during countdown');
  goPlay(s);
  assert.equal(claim(s, 'p1', -1, 0), false, 'out of range x');
  assert.equal(claim(s, 'p1', 0, 9), false, 'out of range y');
  assert.equal(claim(s, 'p1', 1.5, 1), false, 'non-integer');
  assert.equal(claim(s, 'p1', 1, 1), false, 'dark tile is a free no-op');
});

test('gridrush: tiles spawn after the countdown and first claim wins', () => {
  const { s } = makeSession(['p1', 'p2']);
  goPlay(s);
  drive(s, 3); // nextSpawn = countdown + 3 → tile lights up
  assert.equal(s.tiles.size, 1);
  const [tile] = s.tiles.values();
  assert.equal(tile.v, 3, 'rng=0 → gold tile');
  assert.equal(tile.x, 0);
  assert.equal(tile.y, 0, 'first cell in scan order (borders are playable too)');

  assert.equal(claim(s, 'p1', tile.x, tile.y), true, 'first click wins');
  assert.equal(s.tiles.has(`${tile.x},${tile.y}`), false, 'claimed tile goes dark');
  assert.equal(claim(s, 'p2', tile.x, tile.y), false, 'tile already claimed — nothing to steal');

  const v = s.view('p1');
  assert.equal(v.you.points, 3);
  assert.equal(v.you.claims, 1);
  assert.deepEqual(v.scores.map((e) => e.id), ['p1', 'p2'], 'leaderboard sorted');
  // Tile ids and claim ids share one counter: the claim gets tile.n + 1.
  assert.deepEqual(v.claims.at(-1), { n: tile.n + 1, x: tile.x, y: tile.y, id: 'p1', v: 3 });
});

test('gridrush: normal tiles are worth 1 point', () => {
  const { s } = makeSession(['p1'], () => 0.5); // 0.5 ≥ 0.2 → normal tile
  goPlay(s);
  drive(s, 3);
  const [tile] = s.tiles.values();
  assert.equal(tile.v, 1);
  assert.equal(claim(s, 'p1', tile.x, tile.y), true);
  assert.equal(s.scores.get('p1').points, 1);
});

test('gridrush: tiles decay when nobody claims them', () => {
  const { s } = makeSession(['p1'], () => 0.5);
  goPlay(s);
  drive(s, 3);
  const tile = [...s.tiles.values()][0];
  drive(s, tile.ttl + 5); // lifetime + grace window pass
  // Track by identity: a fresh tile may respawn on the same cell.
  const stillThere = [...s.tiles.values()].includes(tile);
  assert.equal(stillThere, false, 'tile removed after its grace window');
});

test('gridrush: a fading tile stays claimable through a short grace window', () => {
  const { s } = makeSession(['p1'], () => 0.5);
  goPlay(s);
  drive(s, 3);
  const tile = [...s.tiles.values()][0];
  drive(s, tile.ttl); // visual life over — tile stops rendering
  const visible = s.view('p1').tiles.some((t) => t.x === tile.x && t.y === tile.y);
  assert.equal(visible, false, 'invisible once expired');
  assert.equal(claim(s, 'p1', tile.x, tile.y), true, 'grace window still accepts the claim');
  assert.equal(s.scores.get('p1').points, 1);
});

test('gridrush: expired tiles are gone once the grace window has passed', () => {
  const { s } = makeSession(['p1'], () => 0.5);
  goPlay(s);
  drive(s, 3);
  const tile = [...s.tiles.values()][0];
  drive(s, tile.ttl + 5); // well past the grace window
  assert.equal([...s.tiles.values()].includes(tile), false, 'nothing left to claim there');
});

test('gridrush: round ends after 90s and ranks by points', () => {
  const { s, ended } = makeSession(['p1', 'p2']);
  goPlay(s);
  drive(s, 3);
  const [tile] = s.tiles.values();
  claim(s, 'p1', tile.x, tile.y);
  drive(s, 30 + 900); // rest of the round
  assert.equal(s.phase, 'over');
  assert.equal(ended(), true);
  const v = s.view('p1');
  assert.deepEqual(v.result.winners, ['p1']);
  assert.equal(v.result.standings[0].id, 'p1');
  assert.equal(v.result.standings[0].place, 1);
  assert.equal(v.result.standings[1].place, 2);
  assert.equal(claim(s, 'p1', 1, 1), false, 'no claims after the round');
});

test('gridrush: tied top scores share the win', () => {
  const { s, ended } = makeSession(['p1', 'p2']);
  goPlay(s);
  drive(s, 3);
  const t1 = [...s.tiles.values()][0];
  claim(s, 'p1', t1.x, t1.y);
  drive(s, 8); // next spawn (gap=8 with rng=0), same first-free cell
  const t2 = [...s.tiles.values()][0];
  claim(s, 'p2', t2.x, t2.y);
  assert.equal(s.scores.get('p1').points, 3);
  assert.equal(s.scores.get('p2').points, 3);
  drive(s, 30 + 900);
  assert.equal(ended(), true);
  const v = s.view('p1');
  assert.deepEqual(v.result.winners, ['p1', 'p2']);
  assert.deepEqual(v.result.standings.map((e) => e.place), [1, 1]);
});

test('gridrush: a scoreless round crowns nobody', () => {
  const { s, ended } = makeSession(['p1', 'p2']);
  goPlay(s);
  drive(s, 30 + 900);
  assert.equal(ended(), true);
  assert.deepEqual(s.view('p1').result.winners, []);
});

test('gridrush: mid-round joiners spectate until the next game', () => {
  const { s } = makeSession(['p1']);
  goPlay(s);
  s.playerJoined(P('p2'));
  assert.deepEqual(s.view('p2').spectators, ['p2']);
  assert.equal(claim(s, 'p2', 1, 1), false, 'spectators cannot claim');
});

test('gridrush: a lone remaining player wins immediately', () => {
  const { s, ended } = makeSession(['p1', 'p2']);
  goPlay(s);
  s.playerLeft('p2');
  assert.equal(ended(), true);
  const v = s.view('p1');
  assert.deepEqual(v.result.winners, ['p1'], 'wins even with zero points');
});

test('gridrush: everyone leaving aborts the round', () => {
  const { s, ended, aborted } = makeSession(['p1']);
  goPlay(s);
  s.playerLeft('p1');
  assert.equal(ended(), true);
  assert.match(aborted(), /everyone left/);
});
