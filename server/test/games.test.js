import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WebSocket } from 'ws';
import { startServer } from '../src/index.js';

// Small WS test helpers (same shape as integration.test.js).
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

async function waitFor(messages, pred, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const found = messages.find(pred);
    if (found) return found;
    if (Date.now() > deadline) throw new Error('waitFor: timeout');
    await new Promise((r) => setTimeout(r, 10));
  }
}

// Last message matching pred (game states accumulate; the latest wins).
function lastOf(messages, pred) {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (pred(messages[i])) return messages[i];
  }
  return null;
}

function lastView(messages) {
  return lastOf(messages, (m) => m.t === 'game')?.state ?? null;
}

const send = (ws, obj) => ws.send(JSON.stringify(obj));

// Drive one full hangman round: the master sets `word`, the player holding the
// turn wins by guessing the whole word. Assumes views for a running game exist.
async function playOutRound(clients, word) {
  const views = clients.map((cl) => lastView(cl.messages));
  const masterIdx = views.findIndex((v) => v.role === 'master');
  const master = clients[masterIdx];
  const masterId = views[masterIdx].master;
  const ids = clients.map((cl) => cl.messages.find((m) => m.t === 'welcome').you);
  const turnId = ids.find((id) => id !== masterId);
  const turn = clients.find((cl) => cl.messages.find((m) => m.t === 'welcome').you === turnId);
  send(master.ws, { t: 'gameAction', action: 'setWord', word });
  for (const cl of clients) await waitFor(cl.messages, (m) => m.t === 'game' && m.state.phase === 'guess');
  send(turn.ws, { t: 'gameAction', action: 'guessWord', word });
  for (const cl of clients) {
    await waitFor(cl.messages, (m) => m.t === 'game' && m.state.phase === 'over');
    await waitFor(cl.messages, (m) => m.t === 'ended');
  }
}

const choice = (cl) => cl.messages.find((m) => m.t === 'welcome').you;
const endVotesOf = (cl) => lastOf(cl.messages, (m) => m.t === 'ended')?.votes ?? null;

// Poll the LATEST game view until it matches (states accumulate, so first-match
// helpers would hit stale rounds).
async function waitForView(cl, pred, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = lastView(cl.messages);
    if (v && pred(v)) return v;
    if (Date.now() > deadline) throw new Error('waitForView: timeout');
    await new Promise((r) => setTimeout(r, 10));
  }
}

async function join(url, name, clientId = null) {
  const c = connect(url);
  await c.open;
  send(c.ws, { t: 'hello', name, ...(clientId ? { clientId } : {}) });
  await waitFor(c.messages, (m) => m.t === 'welcome');
  return c;
}

const rosterOf = (cl) => cl.messages.find((m) => m.t === 'welcome').players;
const colorOfId = (cl, id) => rosterOf(cl).find((p) => p.id === id)?.color ?? null;

async function shutdown({ server, wss }) {
  for (const ws of [...wss.clients]) ws.terminate();
  await new Promise((r) => wss.close(r));
  await new Promise((r) => server.close(r));
}

async function startHangman(url, clients) {
  for (const c of clients) send(c.ws, { t: 'voteGame', gameId: 'hangman' });
  for (const c of clients) await waitFor(c.messages, (m) => m.t === 'gameStart');
}

test('lobby: welcome lists games, votes broadcast and toggle, all-voted starts game', async () => {
  const s = await startServer({ port: 0, log: false, allowedOrigins: [] });
  const url = `ws://127.0.0.1:${s.server.address().port}`;
  try {
    const a = await join(url, 'Ann');
    const lobbyA = await waitFor(a.messages, (m) => m.t === 'lobby');
    const hangmanMeta = lobbyA.games.find((g) => g.id === 'hangman');
    assert.ok(hangmanMeta, 'hangman listed in lobby');
    assert.equal(hangmanMeta.name, 'Hangman');
    assert.equal(hangmanMeta.minPlayers, 2);
    assert.deepEqual(lobbyA.votes, {});

    const b = await join(url, 'Bob');
    const aId = a.messages.find((m) => m.t === 'welcome').you;

    // invalid vote ignored (no lobby broadcast)
    const before = b.messages.length;
    send(a.ws, { t: 'voteGame', gameId: 'nope' });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(b.messages.length, before);

    // vote broadcasts to everyone
    send(a.ws, { t: 'voteGame', gameId: 'hangman' });
    await waitFor(a.messages, (m) => m.t === 'lobby' && m.votes[aId] === 'hangman');
    const lobbyB = await waitFor(b.messages, (m) => m.t === 'lobby' && m.votes[aId] === 'hangman');
    assert.deepEqual(lobbyB.votes, { [aId]: 'hangman' });

    // voting again takes the vote back
    send(a.ws, { t: 'voteGame', gameId: 'hangman' });
    await waitFor(b.messages, (m) => m.t === 'lobby' && !m.votes[aId]);

    // re-vote; when everyone has voted the most-voted game starts
    send(a.ws, { t: 'voteGame', gameId: 'hangman' });
    await waitFor(b.messages, (m) => m.t === 'lobby' && m.votes[aId] === 'hangman');
    send(b.ws, { t: 'voteGame', gameId: 'hangman' });

    const startA = await waitFor(a.messages, (m) => m.t === 'gameStart');
    assert.equal(startA.game, 'hangman');
    await waitFor(b.messages, (m) => m.t === 'gameStart');

    // per-player views: exactly one master, phase setup, no word anywhere
    const viewA = lastView(a.messages);
    const viewB = lastView(b.messages);
    assert.equal(viewA.phase, 'setup');
    assert.equal(viewB.phase, 'setup');
    assert.equal(viewA.game, 'hangman');
    const roles = [viewA.role, viewB.role].sort();
    assert.deepEqual(roles, ['guesser', 'master']);
    assert.equal('word' in viewA, false);
    assert.equal('word' in viewB, false);
    assert.equal(viewA.turn, null);
  } finally {
    await shutdown(s);
  }
});

test('hangman: word stays private, turn order rotates, wrong/right guesses, loss reveals', async () => {
  const s = await startServer({ port: 0, log: false, allowedOrigins: [] });
  const url = `ws://127.0.0.1:${s.server.address().port}`;
  try {
    const a = await join(url, 'Ann');
    const b = await join(url, 'Bob');
    const c = await join(url, 'Cara');
    const clients = [a, b, c];
    await startHangman(url, clients);

    const views = clients.map((cl) => lastView(cl.messages));
    const masterIdx = views.findIndex((v) => v.role === 'master');
    assert.notEqual(masterIdx, -1);
    const master = clients[masterIdx];
    const guessers = clients.filter((_, i) => i !== masterIdx);
    const ids = clients.map((cl) => cl.messages.find((m) => m.t === 'welcome').you);
    const masterId = ids[masterIdx];
    const guesserIds = ids.filter((id) => id !== masterId);

    // setup views hide the word from everyone (incl. master — not set yet)
    for (const v of views) assert.equal('word' in v, false);

    master.ws.send(JSON.stringify({ t: 'gameAction', action: 'setWord', word: 'Silver Lining' }));
    for (const cl of clients) await waitFor(cl.messages, (m) => m.t === 'game' && m.state.phase === 'guess');

    const masterView = lastView(master.messages);
    assert.equal(masterView.word, 'SILVER LINING');
    assert.equal(masterView.masked, '______ ______');
    assert.equal(masterView.master, masterId);

    // guesser views: masked only, never the word
    const g0View = lastView(guessers[0].messages);
    assert.equal(g0View.word, undefined);
    assert.equal(g0View.masked, '______ ______');
    assert.equal(g0View.isTurn, true, 'first guesser has the turn');
    assert.equal(g0View.turn, guesserIds[0]);
    assert.equal(lastView(guessers[1].messages).isTurn, false);

    const missesOf = (cl) => lastView(cl.messages).misses;

    // wrong letter: miss + turn advances
    send(guessers[0].ws, { t: 'gameAction', action: 'guessLetter', letter: 'x' });
    await waitFor(guessers[1].messages, (m) => m.t === 'game' && m.state.misses === 1);
    assert.equal(lastView(guessers[1].messages).turn, guesserIds[1]);
    assert.equal(lastView(guessers[1].messages).isTurn, true);

    // right letter: revealed, same player continues
    send(guessers[1].ws, { t: 'gameAction', action: 'guessLetter', letter: 'S' });
    await waitFor(guessers[0].messages, (m) => m.t === 'game' && m.state.masked === 'S_____ ______');
    assert.equal(lastView(guessers[0].messages).turn, guesserIds[1], 'correct guess keeps the turn');
    assert.equal(missesOf(guessers[0]), 1);

    // duplicate letter ignored
    const countGame = (cl) => cl.messages.filter((m) => m.t === 'game').length;
    const dupBefore = countGame(guessers[0]);
    send(guessers[1].ws, { t: 'gameAction', action: 'guessLetter', letter: 's' });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(countGame(guessers[0]), dupBefore);

    // wrong again → wraps to first guesser
    send(guessers[1].ws, { t: 'gameAction', action: 'guessLetter', letter: 'Z' });
    await waitFor(guessers[0].messages, (m) => m.t === 'game' && m.state.misses === 2);
    assert.equal(lastView(guessers[0].messages).turn, guesserIds[0]);

    // only the current player may act: other guesser's guess ignored
    const idleBefore = countGame(guessers[1]);
    send(guessers[1].ws, { t: 'gameAction', action: 'guessLetter', letter: 'Q' });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(countGame(guessers[1]), idleBefore);

    // whole-word guess that is wrong counts as a miss
    send(guessers[0].ws, { t: 'gameAction', action: 'guessWord', word: 'Not The Word' });
    await waitFor(guessers[1].messages, (m) => m.t === 'game' && m.state.misses === 3);
    assert.equal(lastView(guessers[1].messages).turn, guesserIds[1]);

    // burn the remaining misses → loss, word revealed to everyone
    send(guessers[1].ws, { t: 'gameAction', action: 'guessLetter', letter: 'B' });
    await waitFor(guessers[0].messages, (m) => m.t === 'game' && m.state.misses === 4);
    send(guessers[0].ws, { t: 'gameAction', action: 'guessLetter', letter: 'D' });
    await waitFor(guessers[1].messages, (m) => m.t === 'game' && m.state.misses === 5);
    send(guessers[1].ws, { t: 'gameAction', action: 'guessLetter', letter: 'F' });

    for (const cl of clients) {
      const over = await waitFor(cl.messages, (m) => m.t === 'game' && m.state.phase === 'over');
      assert.equal(over.state.result.win, false);
      assert.equal(over.state.result.word, 'SILVER LINING');
      assert.equal(over.state.word, 'SILVER LINING');
      assert.equal(over.state.turn, null);
    }
    // results screen: everyone gets the ended state with an empty end-vote
    for (const cl of clients) {
      const ended = await waitFor(cl.messages, (m) => m.t === 'ended');
      assert.equal(ended.game, 'hangman');
      assert.deepEqual(ended.votes, {});
    }
  } finally {
    await shutdown(s);
  }
});

test('hangman: guessing the whole word wins the round', async () => {
  const s = await startServer({ port: 0, log: false, allowedOrigins: [] });
  const url = `ws://127.0.0.1:${s.server.address().port}`;
  try {
    const a = await join(url, 'Ann');
    const b = await join(url, 'Bob');
    await startHangman(url, [a, b]);

    const master = lastView(a.messages).role === 'master' ? a : b;
    const guesser = master === a ? b : a;

    send(master.ws, { t: 'gameAction', action: 'setWord', word: 'CAT' });
    await waitFor(guesser.messages, (m) => m.t === 'game' && m.state.phase === 'guess');

    send(guesser.ws, { t: 'gameAction', action: 'guessWord', word: 'cat' });
    const over = await waitFor(guesser.messages, (m) => m.t === 'game' && m.state.phase === 'over');
    assert.equal(over.state.result.win, true);
    await waitFor(master.messages, (m) => m.t === 'game' && m.state.phase === 'over' && m.state.result.win);
  } finally {
    await shutdown(s);
  }
});

test('hangman: invalid word is rejected with a warn, phase unchanged', async () => {
  const s = await startServer({ port: 0, log: false, allowedOrigins: [] });
  const url = `ws://127.0.0.1:${s.server.address().port}`;
  try {
    const a = await join(url, 'Ann');
    const b = await join(url, 'Bob');
    await startHangman(url, [a, b]);

    const master = lastView(a.messages).role === 'master' ? a : b;
    const guesser = master === a ? b : a;

    send(master.ws, { t: 'gameAction', action: 'setWord', word: 'X' });
    const warn = await waitFor(master.messages, (m) => m.t === 'warn');
    assert.match(warn.message, /letters/i);
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(lastView(master.messages).phase, 'setup');
    assert.equal(lastView(guesser.messages).phase, 'setup');
  } finally {
    await shutdown(s);
  }
});

test('hangman: master leaving during setup aborts with gameOver + lobby', async () => {
  const s = await startServer({ port: 0, log: false, allowedOrigins: [] });
  const url = `ws://127.0.0.1:${s.server.address().port}`;
  try {
    const a = await join(url, 'Ann');
    const b = await join(url, 'Bob');
    await startHangman(url, [a, b]);

    const master = lastView(a.messages).role === 'master' ? a : b;
    const other = master === a ? b : a;

    const closed = new Promise((r) => master.ws.on('close', r));
    master.ws.close();
    await closed;

    const over = await waitFor(other.messages, (m) => m.t === 'gameOver');
    assert.equal(over.aborted, true);
    assert.ok(other.messages.some((m) => m.t === 'system' && /cancelled/.test(m.text)));
    const lobby = await waitFor(other.messages, (m) => m.t === 'lobby');
    assert.deepEqual(lobby.votes, {});
  } finally {
    await shutdown(s);
  }
});

test('hangman: guesser leaving advances the turn; last guesser leaving aborts', async () => {
  const s = await startServer({ port: 0, log: false, allowedOrigins: [] });
  const url = `ws://127.0.0.1:${s.server.address().port}`;
  try {
    const a = await join(url, 'Ann');
    const b = await join(url, 'Bob');
    const c = await join(url, 'Cara');
    await startHangman(url, [a, b, c]);

    const views = [lastView(a.messages), lastView(b.messages), lastView(c.messages)];
    const clients = [a, b, c];
    const masterIdx = views.findIndex((v) => v.role === 'master');
    const master = clients[masterIdx];
    const guessers = clients.filter((_, i) => i !== masterIdx);
    const ids = clients.map((cl) => cl.messages.find((m) => m.t === 'welcome').you);
    const guesserIds = ids.filter((_, i) => i !== masterIdx);

    send(master.ws, { t: 'gameAction', action: 'setWord', word: 'HELLO' });
    await waitFor(guessers[1].messages, (m) => m.t === 'game' && m.state.phase === 'guess');
    assert.equal(lastView(guessers[0].messages).turn, guesserIds[0]);

    // first guesser leaves → turn passes to the remaining guesser
    guessers[0].ws.close();
    await waitFor(guessers[1].messages, (m) => m.t === 'game' && m.state.turn === guesserIds[1]);

    // last guesser leaves → abort
    guessers[1].ws.close();
    const over = await waitFor(master.messages, (m) => m.t === 'gameOver');
    assert.equal(over.aborted, true);
  } finally {
    await shutdown(s);
  }
});

test('end vote: unanimous Play again starts a fresh round', async () => {
  const s = await startServer({ port: 0, log: false, allowedOrigins: [] });
  const url = `ws://127.0.0.1:${s.server.address().port}`;
  try {
    const a = await join(url, 'Ann');
    const b = await join(url, 'Bob');
    await startHangman(url, [a, b]);
    await playOutRound([a, b], 'CAT');

    const aId = choice(a);
    const startsBefore = a.messages.filter((m) => m.t === 'gameStart').length;
    send(a.ws, { t: 'voteEnd', choice: 'again' });
    await waitFor(b.messages, (m) => m.t === 'ended' && m.votes[aId] === 'again');
    // one vote short: no rematch yet
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(a.messages.filter((m) => m.t === 'gameStart').length, startsBefore);

    send(b.ws, { t: 'voteEnd', choice: 'again' });
    await waitFor(a.messages, (m) => m.t === 'gameStart' && m.game === 'hangman');
    await waitFor(b.messages, (m) => m.t === 'gameStart');
    // fresh round: setup phase, roles reassigned
    await waitForView(a, (v) => v.phase === 'setup');
    await waitForView(b, (v) => v.phase === 'setup');
  } finally {
    await shutdown(s);
  }
});

test('end vote: different-game majority returns everyone to the lobby; votes toggle', async () => {
  const s = await startServer({ port: 0, log: false, allowedOrigins: [] });
  const url = `ws://127.0.0.1:${s.server.address().port}`;
  try {
    const a = await join(url, 'Ann');
    const b = await join(url, 'Bob');
    const c = await join(url, 'Cara');
    const clients = [a, b, c];
    await startHangman(url, clients);
    await playOutRound(clients, 'HEY');

    // toggle on and back off
    send(a.ws, { t: 'voteEnd', choice: 'different' });
    await waitFor(b.messages, (m) => m.t === 'ended' && m.votes[choice(a)] === 'different');
    send(a.ws, { t: 'voteEnd', choice: 'different' });
    await waitFor(b.messages, (m) => m.t === 'ended' && Object.keys(m.votes).length === 0);

    // two of three want a different game (Cara holds out for again) → lobby
    send(a.ws, { t: 'voteEnd', choice: 'different' });
    await waitFor(b.messages, (m) => m.t === 'ended' && m.votes[choice(a)] === 'different');
    send(b.ws, { t: 'voteEnd', choice: 'different' });
    send(c.ws, { t: 'voteEnd', choice: 'again' });
    for (const cl of clients) {
      const over = await waitFor(cl.messages, (m) => m.t === 'gameOver' && m.aborted === true);
      assert.ok(over);
      const lobby = await waitFor(cl.messages, (m) => m.t === 'lobby');
      assert.deepEqual(lobby.votes, {});
    }
    assert.equal(s.room.count, 3);
  } finally {
    await shutdown(s);
  }
});

test('end vote: tie goes to the lobby', async () => {
  const s = await startServer({ port: 0, log: false, allowedOrigins: [] });
  const url = `ws://127.0.0.1:${s.server.address().port}`;
  try {
    const a = await join(url, 'Ann');
    const b = await join(url, 'Bob');
    await startHangman(url, [a, b]);
    await playOutRound([a, b], 'CAT');

    send(a.ws, { t: 'voteEnd', choice: 'again' });
    await waitFor(b.messages, (m) => m.t === 'ended' && m.votes[choice(a)] === 'again');
    send(b.ws, { t: 'voteEnd', choice: 'different' });
    for (const cl of [a, b]) {
      await waitFor(cl.messages, (m) => m.t === 'gameOver' && m.aborted === true);
      await waitFor(cl.messages, (m) => m.t === 'lobby');
    }
  } finally {
    await shutdown(s);
  }
});

test('end vote: late joiner during results receives ended state and can vote', async () => {
  const s = await startServer({ port: 0, log: false, allowedOrigins: [] });
  const url = `ws://127.0.0.1:${s.server.address().port}`;
  try {
    const a = await join(url, 'Ann');
    const b = await join(url, 'Bob');
    await startHangman(url, [a, b]);
    await playOutRound([a, b], 'CAT');

    const c = await join(url, 'Cara');
    const endedC = await waitFor(c.messages, (m) => m.t === 'ended');
    assert.equal(endedC.game, 'hangman');
    assert.deepEqual(endedC.votes, {});

    // 3 players must all vote again before the rematch fires
    const startsBefore = a.messages.filter((m) => m.t === 'gameStart').length;
    send(c.ws, { t: 'voteEnd', choice: 'again' });
    await waitFor(a.messages, (m) => m.t === 'ended' && m.votes[choice(c)] === 'again');
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(a.messages.filter((m) => m.t === 'gameStart').length, startsBefore);

    send(a.ws, { t: 'voteEnd', choice: 'again' });
    send(b.ws, { t: 'voteEnd', choice: 'again' });
    await waitFor(c.messages, (m) => m.t === 'gameStart');
    await waitForView(c, (v) => v.phase === 'setup');
  } finally {
    await shutdown(s);
  }
});

test('lobby: vote survives a player leaving and rejoining', async () => {
  const s = await startServer({ port: 0, log: false, allowedOrigins: [] });
  const url = `ws://127.0.0.1:${s.server.address().port}`;
  try {
    const a = await join(url, 'Ann');
    const b = await join(url, 'Bob');
    const c = await join(url, 'Cara');
    const aId = choice(a);

    send(a.ws, { t: 'voteGame', gameId: 'hangman' });
    send(b.ws, { t: 'voteGame', gameId: 'hangman' });
    await waitFor(c.messages, (m) => m.t === 'lobby' && Object.keys(m.votes).length === 2);

    // Bob (voted) drops; his vote is parked, the lobby updates for the others.
    const closed = new Promise((r) => b.ws.on('close', r));
    b.ws.close();
    await closed;
    const afterLeave = await waitFor(a.messages, (m) => m.t === 'lobby' && Object.keys(m.votes).length === 1);
    assert.deepEqual(afterLeave.votes, { [aId]: 'hangman' });

    // Bob rejoins (fresh connection, same name): his vote comes back and is
    // visible to everyone — no round starts while Cara still has to vote.
    const b2 = await join(url, 'Bob');
    const b2Id = choice(b2);
    const restored = await waitFor(a.messages, (m) => m.t === 'lobby' && m.votes[b2Id] === 'hangman');
    assert.deepEqual(restored.votes, { [aId]: 'hangman', [b2Id]: 'hangman' });
    const lobbyB2 = await waitFor(b2.messages, (m) => m.t === 'lobby' && m.votes[b2Id] === 'hangman');
    assert.deepEqual(lobbyB2.votes, { [aId]: 'hangman', [b2Id]: 'hangman' });

    const startsBefore = a.messages.filter((m) => m.t === 'gameStart').length;
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(a.messages.filter((m) => m.t === 'gameStart').length, startsBefore, 'no early start');

    // Cara's vote completes the set → round starts
    send(c.ws, { t: 'voteGame', gameId: 'hangman' });
    await waitFor(a.messages, (m) => m.t === 'gameStart');
    await waitFor(b2.messages, (m) => m.t === 'gameStart');
  } finally {
    await shutdown(s);
  }
});

test('end vote: choice survives a player leaving and rejoining', async () => {
  const s = await startServer({ port: 0, log: false, allowedOrigins: [] });
  const url = `ws://127.0.0.1:${s.server.address().port}`;
  try {
    const a = await join(url, 'Ann');
    const b = await join(url, 'Bob');
    const c = await join(url, 'Cara');
    const clients = [a, b, c];
    await startHangman(url, clients);
    await playOutRound(clients, 'HEY');

    // Two of three vote "again"; the round must not resolve yet.
    send(a.ws, { t: 'voteEnd', choice: 'again' });
    send(b.ws, { t: 'voteEnd', choice: 'again' });
    await waitFor(c.messages, (m) => m.t === 'ended' && Object.keys(m.votes).length === 2);

    // Bob drops mid-results; his choice is parked, Ann still sees her vote.
    const closed = new Promise((r) => b.ws.on('close', r));
    b.ws.close();
    await closed;
    const aId = choice(a);
    const afterLeave = await waitFor(a.messages, (m) => m.t === 'ended' && Object.keys(m.votes).length === 1);
    assert.deepEqual(afterLeave.votes, { [aId]: 'again' });

    // Bob rejoins: his "again" is restored for everyone, still no rematch.
    const b2 = await join(url, 'Bob');
    const b2Id = choice(b2);
    const restored = await waitFor(a.messages, (m) => m.t === 'ended' && m.votes[b2Id] === 'again');
    assert.deepEqual(restored.votes, { [aId]: 'again', [b2Id]: 'again' });
    const endedB2 = await waitFor(b2.messages, (m) => m.t === 'ended' && m.votes[b2Id] === 'again');
    assert.deepEqual(endedB2.votes, { [aId]: 'again', [b2Id]: 'again' });

    const startsBefore = a.messages.filter((m) => m.t === 'gameStart').length;
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(a.messages.filter((m) => m.t === 'gameStart').length, startsBefore, 'no early rematch');

    // Cara completes the vote → rematch
    send(c.ws, { t: 'voteEnd', choice: 'again' });
    await waitFor(a.messages, (m) => m.t === 'gameStart');
    await waitFor(b2.messages, (m) => m.t === 'gameStart');
  } finally {
    await shutdown(s);
  }
});

test('identity: same clientId rejoins as the same player (id kept, color kept or reassigned)', async () => {
  const s = await startServer({ port: 0, log: false, allowedOrigins: [] });
  const url = `ws://127.0.0.1:${s.server.address().port}`;
  try {
    const a = await join(url, 'Ann', 'client-ann-00000001');
    const aId = choice(a);
    const aColor = colorOfId(a, aId);

    const closed = new Promise((r) => a.ws.on('close', r));
    a.ws.close();
    await closed;

    // A different client may claim the same name but gets a different player.
    const stranger = await join(url, 'Ann', 'client-stranger-0001');
    assert.notEqual(choice(stranger), aId);

    // Someone takes Ann's color while she is away.
    send(stranger.ws, { t: 'color', color: aColor });
    await waitFor(stranger.messages, (m) => m.t === 'update' && m.player.color === aColor);

    // Ann rejoins with her original clientId: same player id, fresh name is
    // honored, color reassigned because it was taken.
    const a2 = await join(url, 'Amanda', 'client-ann-00000001');
    assert.equal(choice(a2), aId, 'same player id after rejoin');
    assert.notEqual(colorOfId(a2, aId), aColor, 'taken color was reassigned');

    // A brand-new clientId is a brand-new player.
    const a3 = await join(url, 'Ann', 'client-ann-00000002');
    assert.notEqual(choice(a3), aId);

    // A clientId still held by a LIVE player is not reattached to another
    // connection (e.g. the same browser opened twice).
    const a4 = await join(url, 'Ann2', 'client-ann-00000001');
    assert.notEqual(choice(a4), aId);
    assert.equal(s.room.count, 4);
  } finally {
    await shutdown(s);
  }
});

test('identity: parked lobby vote follows the client across a rename', async () => {
  const s = await startServer({ port: 0, log: false, allowedOrigins: [] });
  const url = `ws://127.0.0.1:${s.server.address().port}`;
  try {
    const a = await join(url, 'Ann', 'client-a-0000000001');
    const b = await join(url, 'Bob', 'client-b-0000000001');
    const c = await join(url, 'Cara', 'client-c-0000000001');

    send(a.ws, { t: 'voteGame', gameId: 'hangman' });
    send(b.ws, { t: 'voteGame', gameId: 'hangman' });
    await waitFor(c.messages, (m) => m.t === 'lobby' && Object.keys(m.votes).length === 2);

    const closed = new Promise((r) => b.ws.on('close', r));
    b.ws.close();
    await closed;
    await waitFor(a.messages, (m) => m.t === 'lobby' && Object.keys(m.votes).length === 1);

    // Bob rejoins renamed — the vote must come back because it is parked by
    // clientId, not by name.
    const b2 = await join(url, 'Robert', 'client-b-0000000001');
    const b2Id = choice(b2);
    assert.equal(b2Id, choice(b), 'same player id after rename rejoin');
    const restored = await waitFor(a.messages, (m) => m.t === 'lobby' && m.votes[b2Id] === 'hangman');
    assert.deepEqual(restored.votes, { [choice(a)]: 'hangman', [b2Id]: 'hangman' });

    // The parked vote is consumed by the restore: another connection with the
    // same clientId (live duplicate) must NOT inherit it or start the round.
    const b3 = await join(url, 'Robert2', 'client-b-0000000001');
    assert.notEqual(choice(b3), b2Id, 'live clientId is not reattached');
    await waitFor(a.messages, (m) => m.t === 'lobby' && m.votes[choice(b3)] === undefined);
    const startsBefore = a.messages.filter((m) => m.t === 'gameStart').length;
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(a.messages.filter((m) => m.t === 'gameStart').length, startsBefore, 'no phantom vote');
  } finally {
    await shutdown(s);
  }
});

// Poll the LATEST quitVotes message (they accumulate: gameStart broadcasts an
// empty one, so first-match helpers would hit stale states).
async function waitForQuitVotes(cl, pred, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = lastOf(cl.messages, (m) => m.t === 'quitVotes')?.votes ?? null;
    if (v && pred(v)) return v;
    if (Date.now() > deadline) throw new Error('waitForQuitVotes: timeout');
    await new Promise((r) => setTimeout(r, 10));
  }
}

test('quit vote: unanimous quit aborts the round back to the lobby', async () => {
  const s = await startServer({ port: 0, log: false, allowedOrigins: [] });
  const url = `ws://127.0.0.1:${s.server.address().port}`;
  try {
    const a = await join(url, 'Ann');
    const b = await join(url, 'Bob');
    const c = await join(url, 'Cara');
    const clients = [a, b, c];
    await startHangman(url, clients);

    // gameStart is followed by an empty quitVotes broadcast (button shows 0/N)
    assert.deepEqual(await waitForQuitVotes(a, () => true), {});

    // One of three votes: broadcast, but not unanimous — the round stays on.
    const aId = choice(a);
    send(a.ws, { t: 'voteQuit' });
    assert.deepEqual(await waitForQuitVotes(b, (v) => v[aId]), { [aId]: true });

    // Voting again takes the vote back.
    send(a.ws, { t: 'voteQuit' });
    assert.deepEqual(await waitForQuitVotes(b, (v) => Object.keys(v).length === 0), {});
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(a.messages.filter((m) => m.t === 'gameOver').length, 0, 'no abort without unanimity');

    // Two of three is still not enough.
    send(a.ws, { t: 'voteQuit' });
    await waitForQuitVotes(c, (v) => v[aId]);
    send(b.ws, { t: 'voteQuit' });
    await waitForQuitVotes(c, (v) => v[choice(b)]);
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(a.messages.filter((m) => m.t === 'gameOver').length, 0, 'no abort on 2 of 3');

    // The last vote completes unanimity → abort to lobby.
    send(c.ws, { t: 'voteQuit' });
    for (const cl of clients) {
      await waitFor(cl.messages, (m) => m.t === 'gameOver' && m.aborted === true);
      const lobby = await waitFor(cl.messages, (m) => m.t === 'lobby');
      assert.deepEqual(lobby.votes, {}, 'lobby votes cleared after abort');
    }
    await waitFor(a.messages, (m) => m.t === 'system' && /Quit vote passed/.test(m.text));
  } finally {
    await shutdown(s);
  }
});

test('quit vote: unanimity required; leaver vote dropped; late joiner sees state', async () => {
  const s = await startServer({ port: 0, log: false, allowedOrigins: [] });
  const url = `ws://127.0.0.1:${s.server.address().port}`;
  try {
    const a = await join(url, 'Ann');
    const b = await join(url, 'Bob');
    const c = await join(url, 'Cara');
    await startHangman(url, [a, b, c]);

    // The word master must stay (hangman aborts when they leave): drop a guesser.
    const masterId = lastView(a.messages).master;
    const guessers = [a, b, c].filter((cl) => choice(cl) !== masterId);
    const leaver = guessers[0];
    const stayers = [a, b, c].filter((cl) => cl !== leaver);

    // A guesser votes (1 of 3 — no majority), then leaves: the vote is dropped.
    // (The watcher must be a stayer — the leaver's socket goes quiet.)
    const leaverId = choice(leaver);
    const watcher = stayers[0];
    send(leaver.ws, { t: 'voteQuit' });
    await waitForQuitVotes(watcher, (v) => v[leaverId]);
    const closed = new Promise((r) => leaver.ws.on('close', r));
    leaver.ws.close();
    await closed;
    assert.deepEqual(await waitForQuitVotes(watcher, (v) => Object.keys(v).length === 0), {});
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(watcher.messages.filter((m) => m.t === 'gameOver').length, 0, 'leaver vote dropped, no abort');

    // A late joiner receives the live (empty) quit vote state…
    const d = await join(url, 'Dana');
    assert.deepEqual(await waitForQuitVotes(d, () => true), {});

    // …and with three players in the room, two votes are not unanimous…
    send(stayers[0].ws, { t: 'voteQuit' });
    await waitForQuitVotes(d, (v) => Object.keys(v).length === 1);
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(watcher.messages.filter((m) => m.t === 'gameOver').length, 0, 'one vote is not enough');
    send(stayers[1].ws, { t: 'voteQuit' });
    await waitForQuitVotes(d, (v) => Object.keys(v).length === 2);
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(watcher.messages.filter((m) => m.t === 'gameOver').length, 0, 'two of three is not enough');

    // …but when the last player also votes, unanimity aborts the round for everyone.
    send(d.ws, { t: 'voteQuit' });
    for (const cl of [...stayers, d]) {
      await waitFor(cl.messages, (m) => m.t === 'gameOver' && m.aborted === true);
    }
  } finally {
    await shutdown(s);
  }
});
