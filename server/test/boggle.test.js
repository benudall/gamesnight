import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WebSocket } from 'ws';
import { meta, create as createBoggle, wordScore, isValidWord } from '../src/games/boggle.js';
import { startServer } from '../src/index.js';

// Deterministic session: ctx.noTimer keeps the round timer off (tests call
// finish() by hand), tests overwrite s.grid with a known board, and sendTo
// records warns so dictionary-miss feedback can be asserted.
const P = (id) => ({ id, name: id.toUpperCase(), color: '#fff' });

function makeSession(playerIds) {
  let ended = false;
  let aborted = null;
  const sent = [];
  const ctx = {
    players: () => playerIds.map(P),
    sendTo: (id, obj) => sent.push({ id, obj }),
    broadcast: () => {},
    sendViews: () => {},
    end: () => { ended = true; },
    abort: (text) => { ended = true; aborted = text; },
    noTimer: true,
  };
  const s = createBoggle(ctx);
  s.start();
  return { s, ended: () => ended, aborted: () => aborted, sent };
}

const submit = (s, id, path) => s.action(P(id), { action: 'submit', path });
const warnsFor = (sent, id) => sent.filter((m) => m.id === id && m.obj.t === 'warn').map((m) => m.obj.message);

// Boards built from words that ARE in data/dictionary.txt (asserted below):
//
//   E D U C      EDUCATED along the snake 0-1-2-3-7-6-5-4,
//   D E T A      TIP at 8-9-14, DIG at 4-9-13.
//   T I O N
//   S G P L
const MASTER = ['E', 'D', 'U', 'C', 'D', 'E', 'T', 'A', 'T', 'I', 'O', 'N', 'S', 'G', 'P', 'L'];
const PATH_EDUCATED = [0, 1, 2, 3, 7, 6, 5, 4];
const PATH_TIP = [8, 9, 14];
const PATH_DIG = [4, 9, 13];

//   QU I C K     QUICK along the top row; SEA at 7-6-5.
//   R  A E S
//   T  O N D
//   L  M P B
const QU_GRID = ['QU', 'I', 'C', 'K', 'R', 'A', 'E', 'S', 'T', 'O', 'N', 'D', 'L', 'M', 'P', 'B'];
const PATH_QUICK = [0, 1, 2, 3];
const PATH_SEA = [7, 6, 5];

test('boggle: meta exposes a word-category game for 2-12 players', () => {
  assert.equal(meta.id, 'boggle');
  assert.equal(meta.name, 'Boggle');
  assert.equal(meta.category, 'word');
  assert.equal(meta.minPlayers, 2);
  assert.equal(meta.maxPlayers, 12);
});

test('boggle: test words and the validator agree with data/dictionary.txt', () => {
  for (const w of ['EDUCATED', 'TIP', 'TIE', 'DIG', 'QUICK', 'SEA', 'BUSINESS', 'DOGS', 'CAB', 'ARE']) {
    assert.equal(isValidWord(w), true, `${w} should be in the dictionary`);
  }
  for (const w of ['EDU', 'AQUI', 'QURT', 'QQQ', 'XYQQZ']) {
    assert.equal(isValidWord(w), false, `${w} should not be in the dictionary`);
  }
});

test('boggle: classic scoring table (Qu counts as two letters)', () => {
  assert.equal(wordScore('TIE'), 1);
  assert.equal(wordScore('DIGS'), 1);
  assert.equal(wordScore('QUARK'), 2);
  assert.equal(wordScore('QUARTZY'), 5); // 7 letters
  assert.equal(wordScore('EQUATIONS'), 11); // 8+ letters
});

test('boggle: start rolls a 16-cell grid and delivers a per-player view', () => {
  const { s } = makeSession(['p1', 'p2']);
  assert.equal(s.phase, 'play');
  assert.equal(s.grid.length, 16);
  for (const cell of s.grid) assert.match(cell, /^[A-Z]{1,2}$/);

  const v = s.view('p1');
  assert.equal(v.game, 'boggle');
  assert.equal(v.phase, 'play');
  assert.equal(v.size, 4);
  assert.deepEqual(v.grid, s.grid);
  assert.deepEqual(v.found, []);
  assert.deepEqual(v.counts.map((c) => c.id).sort(), ['p1', 'p2']);
  assert.equal(v.deadline, 0, 'noTimer → no deadline');
  assert.equal(v.result, undefined);
});

test('boggle: valid paths are accepted and the word is read off the grid', () => {
  const { s } = makeSession(['p1', 'p2']);
  s.grid = MASTER;

  assert.equal(submit(s, 'p1', PATH_TIP), true, 'TIP');
  const v = s.view('p1');
  assert.deepEqual(v.found, ['TIP']);
  assert.deepEqual(v.counts.find((c) => c.id === 'p1'), { id: 'p1', n: 1 });
  assert.deepEqual(s.view('p2').found, [], 'other players see counts only, not my words');

  // Same word from the other player is fine during play (dupes zero out later).
  assert.equal(submit(s, 'p2', PATH_TIP), true);
  assert.equal(submit(s, 'p2', PATH_DIG), true, 'DIG');
  assert.deepEqual(s.view('p2').found, ['DIG', 'TIP']);
});

test('boggle: invalid paths are rejected', () => {
  const { s } = makeSession(['p1', 'p2']);
  s.grid = MASTER;

  assert.equal(submit(s, 'p1', [8, 10]), false, 'non-adjacent cells');
  assert.equal(submit(s, 'p1', [8, 9, 8]), false, 'tile reused within one word');
  assert.equal(submit(s, 'p1', [8, 16]), false, 'out of range');
  assert.equal(submit(s, 'p1', [8, 1.5]), false, 'non-integer cell');
  assert.equal(submit(s, 'p1', [8]), false, 'single tile');
  assert.equal(submit(s, 'p1', [8, 9]), false, 'two letters is too short');
  assert.equal(submit(s, 'p1', 'TIP'), false, 'not an array');
  assert.equal(submit(s, 'p1', PATH_TIP), true, 'a good path still works after rejects');
});

test('boggle: words not in the dictionary are rejected with a warn', () => {
  const { s, sent } = makeSession(['p1', 'p2']);
  s.grid = MASTER;

  // EDU walks the grid (E-D-U) but is not a real word.
  assert.equal(submit(s, 'p1', [0, 1, 2]), false);
  assert.deepEqual(warnsFor(sent, 'p1'), ['EDU is not in the word list.']);
  assert.deepEqual(s.view('p1').found, [], 'nothing scored');

  // A real word still lands afterwards.
  assert.equal(submit(s, 'p1', PATH_TIP), true);
  assert.deepEqual(s.view('p1').found, ['TIP']);

  // Re-submitting a valid word stays a silent no-op (no new warn).
  const warnsBefore = warnsFor(sent, 'p1').length;
  assert.equal(submit(s, 'p1', PATH_TIP), false);
  assert.equal(warnsFor(sent, 'p1').length, warnsBefore);
});

test('boggle: the same word twice by one player is a no-op', () => {
  const { s } = makeSession(['p1', 'p2']);
  s.grid = MASTER;
  assert.equal(submit(s, 'p1', PATH_TIP), true);
  assert.equal(submit(s, 'p1', PATH_TIP), false);

  // A different word from the same player is accepted.
  assert.equal(submit(s, 'p1', PATH_DIG), true, 'DIG');
  assert.equal(submit(s, 'p1', PATH_TIP), false, 'TIP again: no-op');
  // ABC came from the first board (same session keeps the player's word set).
  assert.deepEqual(s.view('p1').found, ['DIG', 'TIP']);
});

test('boggle: Qu is one cell worth two letters', () => {
  const { s, sent } = makeSession(['p1']);
  s.grid = QU_GRID;

  assert.equal(submit(s, 'p1', PATH_QUICK), true, 'QUICK — 5 letters from 4 cells');
  assert.deepEqual(s.view('p1').found, ['QUICK']);
  assert.equal(submit(s, 'p1', [0]), false, 'QU alone is only 2 letters');
  assert.equal(submit(s, 'p1', [0, 4, 8]), false, 'QURT walks the grid but is not a word');
  assert.deepEqual(warnsFor(sent, 'p1'), ['QURT is not in the word list.']);
  assert.equal(submit(s, 'p1', PATH_SEA), true, 'SEA — no Qu needed');
  assert.deepEqual([...s.found.get('p1')].sort(), ['QUICK', 'SEA']);
});

test('boggle: finish scores words; words found by two players score zero', () => {
  const { s, ended } = makeSession(['p1', 'p2', 'p3']);
  s.grid = MASTER;
  assert.equal(submit(s, 'p1', PATH_TIP), true); // TIP, shared with p2
  assert.equal(submit(s, 'p2', PATH_TIP), true); // TIP again → duplicate
  assert.equal(submit(s, 'p2', PATH_DIG), true); // DIG — own word
  assert.equal(submit(s, 'p3', PATH_EDUCATED), true); // EDUCATED, 8 letters = 11

  s.finish();
  assert.equal(s.phase, 'over');
  assert.equal(ended(), true, 'session ended itself');

  const v = s.view('p1');
  assert.equal(v.phase, 'over');
  assert.ok(v.result);
  assert.equal(v.found.length, 1, 'my words still in the final view');

  const byId = new Map(v.result.entries.map((e) => [e.id, e]));
  assert.equal(byId.get('p1').score, 0, 'TIP was found twice → zero for everyone');
  assert.deepEqual(byId.get('p1').words, [{ word: 'TIP', score: 0, dup: true }]);
  assert.equal(byId.get('p2').score, 1, 'own DIG scores 1; the shared TIP is zero');
  assert.equal(byId.get('p3').score, 11, 'long word tops the table');
  assert.deepEqual(v.result.winners, ['p3']);
  assert.deepEqual(v.result.entries.map((e) => e.id), ['p3', 'p2', 'p1'], 'sorted by score');
  assert.deepEqual(v.result.entries.map((e) => e.place), [1, 2, 3]);
  assert.deepEqual(v.deadline, 0);
});

test('boggle: everybody scoring zero has no winners', () => {
  const { s, ended } = makeSession(['p1', 'p2']);
  s.grid = MASTER;
  submit(s, 'p1', PATH_TIP);
  submit(s, 'p2', PATH_TIP);
  s.finish();
  const v = s.view('p1');
  assert.deepEqual(v.result.winners, []);
  assert.deepEqual(v.result.entries.map((e) => e.score), [0, 0]);
  assert.equal(ended(), true);
});

test('boggle: joins and leaves mid-round', () => {
  const { s, ended, aborted } = makeSession(['p1', 'p2']);
  s.grid = MASTER;
  submit(s, 'p1', PATH_TIP);

  // Late joiner can hunt right away.
  s.playerJoined(P('p3'));
  assert.equal(submit(s, 'p3', PATH_DIG), true);
  assert.deepEqual(s.view('p3').found, ['DIG']);

  // Leaver's words leave with them; the round continues.
  s.playerLeft('p3');
  assert.equal(s.found.has('p3'), false);
  assert.equal(s.phase, 'play');

  // The last player leaving cancels the round.
  s.playerLeft('p1');
  s.playerLeft('p2');
  assert.equal(ended(), true);
  assert.match(aborted(), /cancelled/);
});

// ---------- over the wire ----------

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

const send = (ws, obj) => ws.send(JSON.stringify(obj));

async function waitFor(messages, pred, timeoutMs = 2000) {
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

async function shutdown({ server, wss }) {
  for (const ws of [...wss.clients]) ws.terminate();
  await new Promise((r) => wss.close(r));
  await new Promise((r) => server.close(r));
}

// Walk every simple path up to 6 cells and collect the words that are in the
// dictionary. With 3k+ common words, a rolled board always has some.
function findableWords(grid, maxLen = 6) {
  const words = new Map(); // word -> path
  const walk = (path) => {
    const word = path.map((i) => grid[i]).join('');
    if (word.length >= 3 && isValidWord(word) && !words.has(word)) words.set(word, [...path]);
    if (path.length >= maxLen) return;
    const last = path[path.length - 1];
    const lx = last % 4;
    const ly = Math.floor(last / 4);
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        if (!dx && !dy) continue;
        const nx = lx + dx;
        const ny = ly + dy;
        if (nx < 0 || ny < 0 || nx > 3 || ny > 3) continue;
        const n = ny * 4 + nx;
        if (path.includes(n)) continue;
        path.push(n);
        walk(path);
        path.pop();
      }
    }
  };
  for (let i = 0; i < 16; i++) walk([i]);
  return words;
}

test('boggle over the wire: listed under word games, grid delivered, dictionary-checked submits', async () => {
  const s = await startServer({ port: 0, log: false, allowedOrigins: [] });
  const url = `ws://127.0.0.1:${s.server.address().port}`;
  try {
    const join = async (name) => {
      const c = connect(url);
      await c.open;
      send(c.ws, { t: 'hello', name });
      await waitFor(c.messages, (m) => m.t === 'welcome');
      return c;
    };
    const a = await join('Ann');
    const b = await join('Bob');
    const aId = a.messages.find((m) => m.t === 'welcome').you;

    // Lobby lists Boggle in the word category.
    const lobby = await waitFor(a.messages, (m) => m.t === 'lobby' && m.games.some((g) => g.id === 'boggle'));
    const metaBoggle = lobby.games.find((g) => g.id === 'boggle');
    assert.equal(metaBoggle.category, 'word');
    assert.equal(metaBoggle.name, 'Boggle');

    // Both vote → round starts immediately.
    send(a.ws, { t: 'voteGame', gameId: 'boggle' });
    send(b.ws, { t: 'voteGame', gameId: 'boggle' });
    await waitFor(a.messages, (m) => m.t === 'gameStart' && m.game === 'boggle');
    await waitFor(b.messages, (m) => m.t === 'gameStart' && m.game === 'boggle');

    const va = lastView(a.messages);
    assert.equal(va.phase, 'play');
    assert.equal(va.grid.length, 16);
    assert.ok(va.deadline > Date.now(), 'a live deadline comes with the round');

    // Find a real dictionary word on the rolled board and submit its path.
    const findable = findableWords(va.grid);
    assert.ok(findable.size > 0, 'a rolled board always contains at least one dictionary word');
    const [word, path] = [...findable.entries()].sort((x, y) => y[0].length - x[0].length)[0];
    send(a.ws, { t: 'gameAction', action: 'submit', path });
    await waitFor(a.messages, (m) => m.t === 'game' && m.state.found.length === 1);
    assert.deepEqual(lastView(a.messages).found, [word]);
    assert.deepEqual(lastView(b.messages).found, [], 'Bob does not see Ann’s words');
    assert.deepEqual(lastView(b.messages).counts.find((c) => c.id === aId), { id: aId, n: 1 });

    // Bob submits the same path → same word, but he does not get Ann's list.
    send(b.ws, { t: 'gameAction', action: 'submit', path });
    await waitFor(b.messages, (m) => m.t === 'game' && m.state.found.length === 1);
    assert.deepEqual(lastView(b.messages).found, [word]);

    // A path that walks the grid but spells a non-word gets a warn, no view.
    let nonWordPath = null;
    for (let i = 0; i < 16 && !nonWordPath; i++) {
      const lx = i % 4;
      const ly = Math.floor(i / 4);
      for (const [dx, dy] of [[1, 0], [0, 1], [1, 1]]) {
        const nx = lx + dx;
        const ny = ly + dy;
        if (nx > 3 || ny > 3) continue;
        for (const [dx2, dy2] of [[1, 0], [0, 1], [1, 1]]) {
          const mx = nx + dx2;
          const my = ny + dy2;
          if (mx > 3 || my > 3) continue;
          const p = [i, ny * 4 + nx, my * 4 + mx];
          const w = p.map((c) => va.grid[c]).join('');
          if (!isValidWord(w)) { nonWordPath = p; break; }
        }
        if (nonWordPath) break;
      }
    }
    assert.ok(nonWordPath, 'a rolled board always contains a 3-tile non-word path');
    const before = a.messages.filter((m) => m.t === 'game').length;
    send(a.ws, { t: 'gameAction', action: 'submit', path: nonWordPath });
    const warn = await waitFor(a.messages, (m) => m.t === 'warn');
    assert.match(warn.message, /not in the word list/);
    assert.equal(a.messages.filter((m) => m.t === 'game').length, before, 'no view resend for rejected words');

    // A nonsense path (corner 0 to far corner 15) is ignored without a warn.
    const warnsBefore = a.messages.filter((m) => m.t === 'warn').length;
    send(a.ws, { t: 'gameAction', action: 'submit', path: [0, 15] });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(a.messages.filter((m) => m.t === 'warn').length, warnsBefore, 'structural rejects stay silent');
  } finally {
    await shutdown(s);
  }
});
