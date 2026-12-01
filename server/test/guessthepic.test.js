import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WebSocket } from 'ws';
import { meta, create as createGuess, clampSettings, normalizeGuess, guessDistance } from '../src/games/guessthepic.js';
import { startServer } from '../src/index.js';

const P = (id) => ({ id, name: id.toUpperCase(), color: '#fff' });

// Deterministic session: ctx.noTimer keeps every timer off (tests drive
// endTurn/nextTurn by hand) and ctx.words replaces the bundled word pool.
function makeSession(playerIds, { words = [
  'banana', 'camel', 'sunset', 'harbor', 'kite', 'planet',
  'tiger', 'crown', 'bridge', 'galaxy', 'pepper', 'anchor',
] } = {}) {
  let ended = false;
  let aborted = null;
  const events = [];
  const roster = [...playerIds];
  const views = [];
  const ctx = {
    players: () => roster.map(P),
    sendTo: () => {},
    broadcast: (msg) => { if (msg.t === 'gameEvent') events.push(msg.ev); },
    sendViews: () => { views.push(roster.map((p) => p.id)); },
    end: () => { ended = true; },
    abort: (text) => { ended = true; aborted = text; },
    noTimer: true,
    words,
  };
  const s = createGuess(ctx);
  s.start();
  return {
    s,
    events,
    ended: () => ended,
    aborted: () => aborted,
    views,
    lastEvent: () => events[events.length - 1],
    removePlayer: (id) => roster.splice(roster.indexOf(id), 1),
  };
}

const ready = (h, id) => assert.equal(h.s.action(P(id), { action: 'ready' }), true);
const settings = (h, id, patch) => assert.equal(h.s.action(P(id), { action: 'setSettings', settings: patch }), true);
const guess = (h, id, text) => h.s.action(P(id), { action: 'guess', text });

// Prime the injected word pool and settings BEFORE readying up, so the turn's
// pickChoices() deals from them (choices offered are then deterministic).
const prime = (h, { words, choices, hints, rounds } = {}) => {
  if (words) {
    h.s.wordPool = words;
    h.s.usedWords.clear();
  }
  if (choices !== undefined) h.s.settings.choices = choices;
  if (hints !== undefined) h.s.settings.hints = hints;
  if (rounds !== undefined) h.s.settings.rounds = rounds;
};

// Ready everyone up and return the first turn's artist id.
function firstDrawer(h, playerIds) {
  for (const id of playerIds) ready(h, id);
  return playerIds.find((id) => h.s.view(id).drawer === id);
}

test('meta: a 2-12 player drawing game', () => {
  assert.equal(meta.id, 'guessthepic');
  assert.equal(meta.name, 'Guess the pic');
  assert.equal(meta.category, 'drawing');
  assert.equal(meta.minPlayers, 2);
  assert.equal(meta.maxPlayers, 12);
});

test('clampSettings: clamps every knob into range', () => {
  assert.deepEqual(clampSettings({ drawTime: 1, rounds: 99, choices: 0, hints: 50 }), {
    drawTime: 20, rounds: 10, choices: 1, hints: 8,
  });
  // Junk values fall back to the current defaults.
  assert.deepEqual(clampSettings({ drawTime: 'nope' }), { drawTime: 80 });
  assert.deepEqual(clampSettings(null), {});
});

test('normalizeGuess ignores case and punctuation; guessDistance is small', () => {
  assert.equal(normalizeGuess('Hot Dog!'), 'hotdog');
  assert.equal(normalizeGuess('  Mr. Bean '), 'mrbean');
  assert.equal(guessDistance('house', 'houses'), 1);
  assert.equal(guessDistance('cat', 'cat'), 0);
});

test('settings phase: patches apply, all-ready deals the first turn to one artist', () => {
  const h = makeSession(['p1', 'p2', 'p3']);
  assert.equal(h.s.phase, 'settings');
  const v = h.s.view('p1');
  assert.equal(v.phase, 'settings');
  assert.deepEqual(v.settings, { drawTime: 80, rounds: 3, choices: 3, hints: 2 });
  assert.deepEqual(v.ready, {});

  settings(h, 'p1', { drawTime: 40, hints: 1, bogus: 'x' });
  assert.deepEqual(h.s.view('p1').settings, { drawTime: 40, rounds: 3, choices: 3, hints: 1 });

  ready(h, 'p1');
  assert.equal(h.s.phase, 'settings');
  ready(h, 'p2');
  assert.equal(h.s.phase, 'settings');
  ready(h, 'p3');
  assert.equal(h.s.phase, 'choosing');

  const drawers = ['p1', 'p2', 'p3'].filter((id) => h.s.view(id).drawer === id);
  assert.equal(drawers.length, 1, 'exactly one artist');
  const drawerId = drawers[0];
  const dv = h.s.view(drawerId);
  assert.equal(dv.choices.length, 3, 'artist is offered 3 words');
  assert.ok(new Set(dv.choices).size === 3, 'choices are distinct');
  assert.equal(dv.word, undefined, 'no word before picking');
  for (const id of ['p1', 'p2', 'p3']) {
    if (id === drawerId) continue;
    const v = h.s.view(id);
    assert.equal(v.choices, undefined, 'guessers never see the choices');
    assert.equal(v.word, undefined);
  }
});

test('settings phase: ready toggles back off; solo room cannot start', () => {
  const h = makeSession(['p1', 'p2']);
  ready(h, 'p1');
  ready(h, 'p1'); // toggle back off
  assert.equal(h.s.phase, 'settings');
  assert.deepEqual(h.s.view('p1').ready, {});

  const solo = makeSession(['p1']);
  ready(solo, 'p1');
  assert.ok(solo.aborted(), 'a room of one aborts instead of starting');
});

test('word pick: only the artist, only from the offered choices', () => {
  const h = makeSession(['p1', 'p2', 'p3']);
  for (const id of ['p1', 'p2', 'p3']) ready(h, id);
  const drawerId = ['p1', 'p2', 'p3'].find((id) => h.s.view(id).drawer === id);
  const other = ['p1', 'p2', 'p3'].find((id) => id !== drawerId);
  const choices = h.s.view(drawerId).choices;

  assert.equal(h.s.action(P(other), { action: 'pickWord', word: choices[0] }), false, 'not the artist');
  assert.equal(h.s.action(P(drawerId), { action: 'pickWord', word: 'not-offered' }), false, 'not an offered word');
  assert.equal(h.s.phase, 'choosing');

  assert.equal(h.s.action(P(drawerId), { action: 'pickWord', word: choices[0] }), true);
  assert.equal(h.s.phase, 'drawing');

  const dv = h.s.view(drawerId);
  assert.equal(dv.word, choices[0], 'artist sees the word');
  assert.equal(dv.masked, null);
  for (const id of ['p1', 'p2', 'p3']) {
    if (id === drawerId) continue;
    const v = h.s.view(id);
    assert.equal(v.word, undefined, 'guessers never see the word');
    assert.ok(/^[A-Za-z _-]*$/.test(v.masked), 'guessers see a masked word');
    assert.equal(v.masked.replace(/[^A-Za-z]/g, '').length, 0, 'no letters revealed before hints');
  }
});

test('guessing: wrong guesses broadcast as events, close ones as a nudge, correct ones score', () => {
  const h = makeSession(['p1', 'p2', 'p3']);
  prime(h, { words: ['banana'], choices: 1 });
  const drawerId = firstDrawer(h, ['p1', 'p2', 'p3']);
  const guessers = ['p1', 'p2', 'p3'].filter((id) => id !== drawerId);
  const word = h.s.view(drawerId).choices[0];
  assert.equal(word, 'banana');

  assert.equal(h.s.action(P(drawerId), { action: 'pickWord', word }), true);

  // The artist cannot guess.
  assert.equal(guess(h, drawerId, word), false);

  // Wrong guess → event with the text, no view-level change, returns false.
  assert.equal(guess(h, guessers[0], 'zebra'), false);
  assert.equal(h.lastEvent().type, 'guessed');
  assert.equal(h.lastEvent().text, 'zebra');
  assert.equal(h.lastEvent().id, guessers[0]);

  // Close guess (distance 1) → no text broadcast, just the nudge.
  assert.equal(guess(h, guessers[0], word + 's'), false);
  assert.equal(h.lastEvent().type, 'close');
  assert.equal(h.lastEvent().text, undefined);

  // Correct guess → event + true (views resented), points recorded.
  assert.equal(guess(h, guessers[0], word.toUpperCase()), true);
  assert.equal(h.lastEvent().type, 'correct');
  assert.ok(h.lastEvent().pts >= 10);
  assert.ok(h.s.view(guessers[0]).guessedIds.includes(guessers[0]));
  assert.equal(h.s.view(guessers[0]).word, word, 'a correct guesser sees the word');

  // Same player cannot guess again; phase still drawing (p3 has not guessed).
  const evCount = h.events.length;
  assert.equal(guess(h, guessers[0], 'whatever'), false);
  assert.equal(h.events.length, evCount, 'repeat guesses are ignored silently');

  // Second correct guesser scores less than the first.
  assert.equal(guess(h, guessers[1], word), true);
  const pts = [...h.s.guessed.values()];
  assert.ok(pts[1] < pts[0], 'later guessers score less');

  // Everyone has guessed → the turn ends by itself.
  assert.equal(h.s.phase, 'turnEnd');
  assert.equal(h.s.view('p1').word, word, 'word revealed to everyone');
  const gains = h.s.view('p1').gains;
  assert.ok(gains[guessers[0]] > 0 && gains[guessers[1]] > 0);
  assert.equal(gains[drawerId], Math.round((gains[guessers[0]] + gains[guessers[1]]) / 2),
    'the artist earns the average of the guessers');
});

test('hints: revealHint uncovers letters (never spaces) up to the setting', () => {
  const h = makeSession(['p1', 'p2']);
  prime(h, { words: ['hot dog'], choices: 1, hints: 5 });
  const drawerId = firstDrawer(h, ['p1', 'p2']);
  const word = h.s.view(drawerId).choices[0];
  assert.equal(word, 'hot dog');
  assert.equal(h.s.action(P(drawerId), { action: 'pickWord', word }), true);
  const guesserId = ['p1', 'p2'].find((id) => id !== drawerId);

  // The word has 6 letters (spaces are always visible): at most letters-1 hints.
  for (let i = 0; i < 10; i++) h.s.revealHint();
  const masked = h.s.view(guesserId).masked;
  assert.equal(masked, h.s.maskedWord());
  const revealed = [...masked].filter((ch) => /[A-Za-z]/.test(ch)).length;
  assert.equal(revealed, 5, 'letters-1 cap');
  assert.ok(masked.includes(' '), 'spaces stay visible');
  assert.notEqual(masked, word, 'at least one letter stays hidden');
  const ev = h.lastEvent();
  assert.equal(ev.type, 'hint');
  assert.equal(ev.masked, masked, 'hints broadcast the masked string only');
});

test('turn rotation: nextTurn walks the order, wraps rounds, ends the game', () => {
  const h = makeSession(['p1', 'p2', 'p3']);
  prime(h, { rounds: 2 });
  const firstDrawerId = firstDrawer(h, ['p1', 'p2', 'p3']);

  const playedDrawers = [];
  const seenWords = new Set();
  for (let turn = 0; turn < 6; turn++) {
    assert.equal(h.s.phase, 'choosing');
    const drawerId = h.s.view('p1').drawer;
    playedDrawers.push(drawerId);
    const choices = h.s.view(drawerId).choices;
    assert.ok(choices.every((w) => !seenWords.has(w)), 'no word repeats within the game');
    assert.equal(h.s.action(P(drawerId), { action: 'pickWord', word: choices[0] }), true);
    seenWords.add(choices[0]);
    // One guesser scores each turn so the standings have a top score.
    const g = ['p1', 'p2', 'p3'].find((id) => id !== drawerId);
    assert.equal(guess(h, g, choices[0]), true);
    h.s.endTurn();
    assert.equal(h.s.phase, 'turnEnd');
    h.s.nextTurn();
  }
  assert.equal(h.s.phase, 'over', '6 turns over 2 rounds = game over');
  assert.ok(h.ended(), 'the session ended itself');
  const result = h.s.view('p1').result;
  assert.ok(result.entries.length === 3);
  assert.ok(result.winners.length >= 1);
  // Every player drew exactly twice across the two rounds.
  for (const id of ['p1', 'p2', 'p3']) {
    assert.equal(playedDrawers.filter((d) => d === id).length, 2);
  }
  assert.equal(firstDrawerId, playedDrawers[0]);
});

test('drawing: only the artist draws, strokes broadcast as events, undo ghosts', () => {
  const h = makeSession(['p1', 'p2']);
  prime(h, { words: ['cat'], choices: 1 });
  const drawerId = firstDrawer(h, ['p1', 'p2']);
  const other = ['p1', 'p2'].find((id) => id !== drawerId);
  const word = h.s.view(drawerId).choices[0];
  assert.equal(h.s.action(P(drawerId), { action: 'pickWord', word }), true);
  assert.equal(h.s.phase, 'drawing');

  const pts = [[0.1, 0.5], [0.2, 0.5]];
  assert.equal(h.s.action(P(other), { action: 'stroke', id: 'x1', color: '#e63946', size: 6, points: pts }), false);
  assert.equal(h.events.length, 0, 'a non-artist cannot draw');

  assert.equal(h.s.action(P(drawerId), { action: 'stroke', id: 'd1', color: '#e63946', size: 6, points: pts }), false);
  assert.equal(h.lastEvent().type, 'stroke');
  assert.equal(h.lastEvent().stroke.id, 'd1');
  assert.equal(h.s.view(other).strokes.length, 1, 'the canvas is shared via views');

  assert.equal(h.s.action(P(drawerId), { action: 'stroke', id: 'd1', points: [[0.3, 0.5]] }), false);
  assert.equal(h.lastEvent().type, 'points', 'appends ride the same stroke');

  assert.equal(h.s.action(P(drawerId), { action: 'undo' }), false);
  assert.equal(h.lastEvent().type, 'undo');
  assert.equal(h.s.view(other).strokes[0].ghost, true, 'undone strokes ghost out');

  // The turn ends: drawing is over.
  h.s.endTurn();
  assert.equal(h.s.action(P(drawerId), { action: 'stroke', id: 'd2', color: '#000000', size: 6, points: pts }), false);
  assert.equal(h.events.length, 3, 'no strokes accepted outside the drawing phase');
});

test('roster: artist leaving mid-draw ends the turn; down to one player aborts', () => {
  const h = makeSession(['p1', 'p2', 'p3']);
  prime(h, { words: ['cat'], choices: 1 });
  const drawerId = firstDrawer(h, ['p1', 'p2', 'p3']);
  const guessers = ['p1', 'p2', 'p3'].filter((id) => id !== drawerId);
  const word = h.s.view(drawerId).choices[0];
  assert.equal(h.s.action(P(drawerId), { action: 'pickWord', word }), true);
  assert.equal(h.s.phase, 'drawing');

  // The artist leaving ends the turn (reveal for the rest).
  h.removePlayer(drawerId);
  h.s.playerLeft(drawerId);
  assert.equal(h.s.phase, 'turnEnd');
  const survivor = ['p1', 'p2', 'p3'].filter((id) => id !== drawerId)[0];
  assert.equal(h.s.view(survivor).word, word);

  // The reveal passes, the next artist takes over (two players left).
  h.s.nextTurn();
  assert.equal(h.s.phase, 'choosing');

  // Down to a single player, the game cannot continue.
  h.removePlayer(survivor);
  h.s.playerLeft(survivor);
  assert.ok(h.aborted()?.includes('not enough players'));
});

test('roster: artist leaving while choosing hands the pick to the next artist', () => {
  const h = makeSession(['p1', 'p2', 'p3']);
  for (const id of ['p1', 'p2', 'p3']) ready(h, id);
  const drawerId = ['p1', 'p2', 'p3'].find((id) => h.s.view(id).drawer === id);
  assert.equal(h.s.phase, 'choosing');

  h.removePlayer(drawerId);
  h.s.playerLeft(drawerId);
  assert.equal(h.s.phase, 'choosing', 'still choosing, with a new artist');
  const newDrawer = ['p1', 'p2', 'p3'].filter((id) => id !== drawerId).find((id) => h.s.view(id).drawer === id);
  assert.ok(newDrawer, 'a new artist was picked');
  assert.ok(h.s.view(newDrawer).choices.length > 0);
});

test('roster: mid-game joiner can guess right away and slots into the rotation', () => {
  const h = makeSession(['p1', 'p2']);
  prime(h, { words: ['cat'], choices: 1 });
  const drawerId = firstDrawer(h, ['p1', 'p2']);
  const word = h.s.view(drawerId).choices[0];
  assert.equal(h.s.action(P(drawerId), { action: 'pickWord', word }), true);

  h.s.playerJoined({ id: 'p9', name: 'P9', color: '#fff' });
  assert.equal(h.s.view('p9').scores['p9'], 0, 'joiner starts at zero');
  assert.equal(guess(h, 'p9', word), true, 'joiner guesses immediately');
  assert.equal(h.s.phase, 'drawing', 'the other guesser has not guessed yet');
  const other = ['p1', 'p2'].find((id) => id !== drawerId);
  assert.equal(guess(h, other, word), true);
  assert.equal(h.s.phase, 'turnEnd', 'all guessers in, so the turn ends');
  assert.ok(h.s.view('p1').scores['p9'] > 0, 'joiner earned points');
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
const lastView = (messages) => {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].t === 'game') return messages[i].state;
  }
  return null;
};

async function waitFor(messages, pred, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const found = messages.find(pred);
    if (found) return found;
    if (Date.now() > deadline) throw new Error('waitFor: timeout');
    await new Promise((r) => setTimeout(r, 10));
  }
}

async function shutdown({ server, wss }) {
  for (const ws of [...wss.clients]) ws.terminate();
  await new Promise((r) => wss.close(r));
  await new Promise((r) => server.close(r));
}

test('over the wire: lobby lists the game, then settings, ready, draw, guess, reveal', async () => {
  const s = await startServer({ port: 0, log: false, allowedOrigins: [] });
  const url = `ws://127.0.0.1:${s.server.address().port}`;
  try {
    const a = await (async () => { const c = connect(url); await c.open; send(c.ws, { t: 'hello', name: 'Ann' }); await waitFor(c.messages, (m) => m.t === 'welcome'); return c; })();
    const b = await (async () => { const c = connect(url); await c.open; send(c.ws, { t: 'hello', name: 'Bob' }); await waitFor(c.messages, (m) => m.t === 'welcome'); return c; })();

    const lobby = await waitFor(a.messages, (m) => m.t === 'lobby');
    const metaRow = lobby.games.find((g) => g.id === 'guessthepic');
    assert.ok(metaRow, 'listed in the lobby');
    assert.equal(metaRow.category, 'drawing');

    send(a.ws, { t: 'voteGame', gameId: 'guessthepic' });
    send(b.ws, { t: 'voteGame', gameId: 'guessthepic' });
    await waitFor(a.messages, (m) => m.t === 'gameStart' && m.game === 'guessthepic');
    await waitFor(b.messages, (m) => m.t === 'gameStart');

    const va = lastView(a.messages);
    assert.equal(va.phase, 'settings');
    send(a.ws, { t: 'gameAction', action: 'ready' });
    send(b.ws, { t: 'gameAction', action: 'ready' });
    await waitFor(a.messages, (m) => m.t === 'game' && m.state.phase === 'choosing');
    await waitFor(b.messages, (m) => m.t === 'game' && m.state.phase === 'choosing');

    const aId = a.messages.find((m) => m.t === 'welcome').you;
    const bId = b.messages.find((m) => m.t === 'welcome').you;
    const views = [lastView(a.messages), lastView(b.messages)];
    const artist = views[0].drawer === aId ? a : b;
    const guesser = artist === a ? b : a;
    const choices = lastView(artist.messages).choices;
    assert.ok(choices.length >= 1);
    send(artist.ws, { t: 'gameAction', action: 'pickWord', word: choices[0] });
    await waitFor(guesser.messages, (m) => m.t === 'game' && m.state.phase === 'drawing');

    // A stroke from the artist reaches the guesser as an event.
    send(artist.ws, { t: 'gameAction', action: 'stroke', id: 's1', color: '#e63946', size: 8, points: [[0.2, 0.2], [0.4, 0.4]] });
    await waitFor(guesser.messages, (m) => m.t === 'gameEvent' && m.ev.type === 'stroke' && m.ev.stroke.id === 's1');

    // The guesser wins the turn.
    send(guesser.ws, { t: 'gameAction', action: 'guess', text: choices[0] });
    const reveal = await waitFor(guesser.messages, (m) => m.t === 'game' && m.state.phase === 'turnEnd');
    assert.equal(reveal.state.word, choices[0]);
    await waitFor(artist.messages, (m) => m.t === 'game' && m.state.phase === 'turnEnd');
    const correct = await waitFor(guesser.messages, (m) => m.t === 'gameEvent' && m.ev.type === 'correct');
    assert.ok(correct.ev.pts >= 10);
  } finally {
    await shutdown(s);
  }
});
