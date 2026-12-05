import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  meta, create as createScattergories, clampSettings,
  normalizeAnswer, sanitizeAnswer, answerWordsInDictionary,
  LETTERS, CATEGORY_POOL,
} from '../client/js/host/games/scattergories.js';
import { makeRoom, join, send, waitFor, lastView, waitForView, shutdown } from './helpers.js';
import { loadAll } from '../client/js/host/data.js';

await loadAll(); // word lists for the host-side game modules

// Deterministic session: ctx.noTimer keeps every timer off (tests drive the
// phases by hand) and a constant rng always picks the first unused
// letter/category — 'A' in round 1, 'B' in round 2, and so on.
const P = (id) => ({ id, name: id.toUpperCase(), color: '#fff' });

function makeSession(playerIds, settingsPatch = {}) {
  let ended = false;
  let aborted = null;
  const sent = [];
  const roster = [...playerIds]; // mutable mirror of the room roster
  const ctx = {
    players: () => roster.map(P),
    sendTo: (id, obj) => sent.push({ id, obj }),
    broadcast: () => {},
    sendViews: () => {},
    end: () => { ended = true; },
    abort: (text) => { ended = true; aborted = text; },
    noTimer: true,
    rng: () => 0,
  };
  const s = createScattergories(ctx);
  if (Object.keys(settingsPatch).length) {
    s.action(P('p1'), { action: 'setSettings', settings: settingsPatch });
  }
  s.start();
  return { s, roster, ended: () => ended, aborted: () => aborted, sent };
}

const ready = (s, ids) => {
  for (const id of ids) s.action(P(id), { action: 'ready' });
};
const submit = (s, id, answers) => s.action(P(id), { action: 'submit', answers });
const warnsFor = (sent, id) => sent.filter((m) => m.id === id && m.obj.t === 'warn').map((m) => m.obj.message);

// Fill the sheet: the given word on every category, blanks elsewhere.
const sheetOf = (s, word) => s.categories.map((c, i) => (i === 0 ? word : ''));

test('scattergories: meta exposes a word-category game for 2-12 players', () => {
  assert.equal(meta.id, 'scattergories');
  assert.equal(meta.name, 'Scattergories');
  assert.equal(meta.category, 'word');
  assert.equal(meta.minPlayers, 2);
  assert.equal(meta.maxPlayers, 12);
});

test('scattergories: settings are clamped, garbage is dropped', () => {
  assert.deepEqual(clampSettings(null), {});
  assert.deepEqual(clampSettings({ nope: 1 }), {});
  assert.deepEqual(clampSettings({ rounds: 99, answerSeconds: -5, categories: 2, strictWords: 'yes' }),
    { rounds: 5, answerSeconds: 0, categories: 4, strictWords: true });
  const prev = { rounds: 3, answerSeconds: 90, categories: 6, strictWords: false };
  assert.deepEqual(clampSettings({ rounds: 'x' }, prev), { rounds: 3 }, 'non-numeric falls back to the previous value');
  assert.deepEqual(clampSettings({ strictWords: 'no' }, prev), { strictWords: false });
});

test('scattergories: answer helpers (normalize, sanitize, strict dictionary)', () => {
  assert.equal(normalizeAnswer('Hot-Dog!'), 'hotdog');
  assert.equal(normalizeAnswer('  A  B '), 'ab');
  assert.equal(sanitizeAnswer('  café <script>\u0007 '), 'CAF SCRIPT');
  assert.equal(sanitizeAnswer('A'.repeat(50)), 'A'.repeat(40), 'capped at 40');
  assert.equal(sanitizeAnswer(42), '');

  assert.equal(answerWordsInDictionary('APPLE PIE'), true);
  assert.equal(answerWordsInDictionary("A BUG'S LIFE"), true, 'articles and possessives pass');
  assert.equal(answerWordsInDictionary('APPLE ZZZQ'), false);
});

test('scattergories: readying up starts round 1 with a letter and a sheet', () => {
  const { s } = makeSession(['p1', 'p2']);
  assert.equal(s.phase, 'settings');
  ready(s, ['p1', 'p2']);

  assert.equal(s.phase, 'play');
  assert.equal(s.round, 1);
  assert.ok(LETTERS.includes(s.letter));
  assert.equal(s.categories.length, 6);
  assert.ok(new Set(s.categories).size === 6, 'categories are distinct');
  for (const c of s.categories) assert.ok(CATEGORY_POOL.includes(c));

  const v = s.view('p1');
  assert.equal(v.game, 'scattergories');
  assert.equal(v.phase, 'play');
  assert.equal(v.letter, s.letter);
  assert.deepEqual(v.categories, s.categories);
  assert.equal(v.answers, null, 'no sheet submitted yet');
  assert.deepEqual(v.submitted, []);
  assert.equal(v.deadline, 0, 'noTimer → no deadline');
  assert.deepEqual(v.scores, { p1: 0, p2: 0 });
});

test('scattergories: sheets are validated (letter, length, repeats, strict list)', () => {
  const { s, sent } = makeSession(['p1', 'p2'], { strictWords: true });
  ready(s, ['p1', 'p2']);
  const L = s.letter; // 'A' with the deterministic rng

  assert.equal(submit(s, 'p1', ['ZZZ']), false, 'wrong starting letter');
  assert.match(warnsFor(sent, 'p1')[0], new RegExp(`^ZZZ doesn't start with ${L} \\(`));

  assert.equal(submit(s, 'p1', [L]), false, 'a single letter is not an answer');
  assert.match(warnsFor(sent, 'p1')[1], /too short/);

  const double = s.categories.map((c, i) => (i < 2 ? `${L}PPLE` : ''));
  assert.equal(submit(s, 'p1', double), false, 'same word twice on one sheet');
  assert.match(warnsFor(sent, 'p1')[2], /can't use/);

  assert.equal(submit(s, 'p1', [`${L}QZZ`]), false, 'strict list: not a word');
  assert.match(warnsFor(sent, 'p1')[3], /not in the word list/);

  // A valid sheet lands, and a re-submission replaces it wholesale.
  const good = s.categories.map((c, i) => (i === 0 ? 'APPLE' : i === 1 ? 'ANT' : ''));
  assert.equal(submit(s, 'p1', good), true);
  assert.deepEqual(s.view('p1').answers, good);
  assert.deepEqual(s.view('p1').submitted, ['p1']);
  assert.deepEqual(s.view('p2').answers, null, 'my sheet is mine alone');

  const better = s.categories.map((c, i) => (i === 0 ? 'ANT' : ''));
  assert.equal(submit(s, 'p1', better), true);
  assert.deepEqual(s.view('p1').answers, better, 'later submissions replace earlier ones');
  assert.deepEqual(s.view('p1').answers.map((a) => (a ? a : '')), better);
});

test('scattergories: matching answers score zero, unique answers score one', () => {
  const { s } = makeSession(['p1', 'p2', 'p3']);
  ready(s, ['p1', 'p2', 'p3']);

  const shared = s.letter + 'PPLE';
  submit(s, 'p1', sheetOf(s, shared));
  submit(s, 'p2', sheetOf(s, shared)); // same word on the same category as p1
  submit(s, 'p3', ['ARM', 'ANT', 'AXE'].map((w, i) => (i < 3 ? w : ''))); // three uniques

  assert.equal(s.phase, 'roundEnd', 'all sheets in → the round ends at once');
  const byId = new Map(s.roundResult.map((e) => [e.id, e]));
  assert.equal(byId.get('p1').score, 0, 'shared word → zero');
  assert.equal(byId.get('p2').score, 0);
  assert.equal(byId.get('p3').score, 3);
  assert.deepEqual(byId.get('p3').answers[0], { text: 'ARM', pts: 1, dup: false, vetoed: false, vetoes: 0 });
  assert.deepEqual(byId.get('p1').answers[0], { text: shared.toUpperCase(), pts: 0, dup: true, vetoed: false, vetoes: 0 });

  // Reveal view: results (with my veto flags) plus running standings.
  const v = s.view('p1');
  assert.equal(v.phase, 'roundEnd');
  assert.deepEqual(v.results.map((e) => e.id), s.roundResult.map((e) => e.id));
  assert.equal(v.results[0].answers[0].mine, false, 'no self-vetoes, so nothing is mine');
  assert.equal(v.deadline, 0, 'no reveal timer — the vote continues the game');
  assert.deepEqual(v.standings.map((e) => e.id), ['p3', 'p1', 'p2']);
  assert.deepEqual(v.standings.map((e) => e.chips), [3, 0, 0]);
  assert.deepEqual(v.ready, {});
});

test('scattergories: readying through the reveal starts the next round', () => {
  const { s } = makeSession(['p1', 'p2']);
  ready(s, ['p1', 'p2']);
  const firstLetter = s.letter;
  submit(s, 'p1', sheetOf(s, firstLetter + 'PPLE'));
  submit(s, 'p2', sheetOf(s, firstLetter + 'NT'));
  assert.equal(s.phase, 'roundEnd');

  assert.equal(s.action(P('p1'), { action: 'ready' }), true);
  assert.equal(s.phase, 'roundEnd', 'one ready vote is not enough');
  ready(s, ['p2']);
  assert.equal(s.phase, 'play');
  assert.equal(s.round, 2);
  assert.notEqual(s.letter, firstLetter, 'letters do not repeat until the pool is dry');
  assert.deepEqual(s.view('p1').answers, null, 'fresh sheet for the new round');
  assert.deepEqual([...s.usedLetters].sort(), [firstLetter, s.letter].sort());
});

test('scattergories: final round flows into standings and ends the session', () => {
  const { s, ended } = makeSession(['p1', 'p2'], { rounds: 1 });
  ready(s, ['p1', 'p2']);
  submit(s, 'p1', sheetOf(s, s.letter + 'PPLE'));
  submit(s, 'p2', sheetOf(s, s.letter + 'PPLE')); // everything duplicates

  assert.equal(s.phase, 'roundEnd');
  ready(s, ['p1', 'p2']);
  assert.equal(s.phase, 'over');
  assert.equal(ended(), true, 'session ended itself');

  const v = s.view('p1');
  assert.equal(v.phase, 'over');
  assert.deepEqual(v.result.winners, [], 'everyone matched → no winner');
  assert.deepEqual(v.result.entries.map((e) => e.chips), [0, 0]);
  assert.deepEqual(s.winners, []);

  // The over view carries every played round for the answer table.
  assert.equal(v.history.length, 1);
  assert.equal(v.history[0].letter, s.letter);
  assert.deepEqual(v.history[0].categories, s.categories);
  assert.deepEqual(v.history[0].entries.map((e) => e.answers[0]),
    [
      { text: 'APPLE', pts: 0, dup: true, vetoed: false, vetoes: 0 },
      { text: 'APPLE', pts: 0, dup: true, vetoed: false, vetoes: 0 },
    ]);
});

test('scattergories: unique answers crown a winner with places', () => {
  const { s, ended } = makeSession(['p1', 'p2', 'p3'], { rounds: 1 });
  ready(s, ['p1', 'p2', 'p3']);
  submit(s, 'p1', sheetOf(s, s.letter + 'PPLE'));
  submit(s, 'p2', sheetOf(s, s.letter + 'PPLE'));
  submit(s, 'p3', ['APPLE', 'ANT'].map((w, i) => (i < 2 ? w : '')));

  ready(s, ['p1', 'p2', 'p3']);
  const v = s.view('p2');
  assert.deepEqual(v.result.winners, ['p3']);
  assert.deepEqual(v.result.entries.map((e) => e.id), ['p3', 'p1', 'p2']);
  assert.deepEqual(v.result.entries.map((e) => e.place), [1, 2, 2], 'ties share a place');
  assert.deepEqual(s.winners, ['p3']);
  assert.equal(ended(), true);
  assert.deepEqual(v.history[0].entries.map((e) => e.id), ['p1', 'p2', 'p3'], 'history keeps the roster (player list) order');
});

test('scattergories: joins and leaves mid-round', () => {
  const { s, roster, ended, aborted } = makeSession(['p1', 'p2']);
  ready(s, ['p1', 'p2']);
  submit(s, 'p1', sheetOf(s, s.letter + 'PPLE'));

  // Late joiner gets a blank sheet and can submit right away.
  s.playerJoined(P('p3'));
  assert.equal(s.view('p3').answers, null);
  assert.equal(submit(s, 'p3', sheetOf(s, s.letter + 'NT')), true);

  // Leaver's sheet leaves with them; the round continues.
  roster.splice(roster.indexOf('p3'), 1); // the room drops them first
  s.playerLeft('p3');
  assert.equal(s.answers.has('p3'), false);
  assert.equal(s.phase, 'play');

  // A leaver can be the missing sheet: the round ends without them.
  submit(s, 'p2', sheetOf(s, s.letter + 'PPLE'));
  assert.equal(s.phase, 'roundEnd');

  // Down to one player → cancelled.
  roster.splice(roster.indexOf('p2'), 1);
  s.playerLeft('p2');
  assert.equal(ended(), true);
  assert.match(aborted(), /cancelled/);
});

test('scattergories: submissions after the round are ignored', () => {
  const { s, sent } = makeSession(['p1', 'p2']);
  ready(s, ['p1', 'p2']);
  submit(s, 'p1', sheetOf(s, s.letter + 'PPLE'));
  submit(s, 'p2', sheetOf(s, s.letter + 'NT'));
  assert.equal(s.phase, 'roundEnd');
  const warnsBefore = warnsFor(sent, 'p1').length;
  assert.equal(submit(s, 'p1', sheetOf(s, s.letter + 'NT')), false, 'no late sheets');
  assert.equal(warnsFor(sent, 'p1').length, warnsBefore, 'late sheets are silent rejects');
  assert.equal(s.action(P('p1'), { action: 'submit', answers: [] }), false);
});

test('scattergories: the buzzer takes unsent drafts (invalid answers just score 0)', () => {
  const { s } = makeSession(['p1', 'p2']);
  ready(s, ['p1', 'p2']);

  // p1 types but never submits; one answer doesn't fit the letter.
  const draft = s.categories.map((c, i) => (i === 0 ? 'APPLE' : i === 1 ? 'ZZZ' : ''));
  assert.equal(s.action(P('p1'), { action: 'draft', answers: draft }), false, 'drafts are silent');
  assert.deepEqual(s.view('p1').answers, draft, 'the draft echoes back into my sheet');
  assert.deepEqual(s.view('p1').submitted, [], 'a draft is not a submission');
  assert.equal(s.allSubmitted(), false);

  // p2 submits properly; p1's sheet exists only as a draft. The buzzer ends it.
  submit(s, 'p2', sheetOf(s, 'ANT'));
  s.endRound(); // the timer path
  assert.equal(s.phase, 'roundEnd');
  assert.deepEqual([...s.answers.get('p1')], draft, 'the draft became the sheet');
  const byId = new Map(s.roundResult.map((e) => [e.id, e]));
  assert.deepEqual(byId.get('p1').answers[0], { text: 'APPLE', pts: 1, dup: false, vetoed: false, vetoes: 0 });
  assert.deepEqual(byId.get('p1').answers[1], { text: 'ZZZ', pts: 0, dup: false, vetoed: false, vetoes: 0 }, 'ZZZ doesn\'t start with the letter → red, no points');
  assert.equal(byId.get('p1').score, 1);
  assert.deepEqual(byId.get('p2').answers[0], { text: 'ANT', pts: 1, dup: false, vetoed: false, vetoes: 0 });

  // Drafts don't leak into the next round.
  ready(s, ['p1', 'p2']);
  assert.equal(s.phase, 'play');
  assert.equal(s.drafts.size, 0);
});

test('scattergories: the same word twice on one sheet scores nothing (drafts included)', () => {
  const { s } = makeSession(['p1', 'p2']);
  ready(s, ['p1', 'p2']);
  s.action(P('p1'), { action: 'draft', answers: s.categories.map((c, i) => (i < 2 ? 'ANT' : '')) });
  submit(s, 'p2', sheetOf(s, 'APE'));
  s.endRound();
  const byId = new Map(s.roundResult.map((e) => [e.id, e]));
  assert.equal(byId.get('p1').score, 0, 'ANT twice on one sheet → both invalid');
  assert.equal(byId.get('p2').score, 1, 'APE is unique and valid');
});

test('scattergories: the table can veto answers (never their own)', () => {
  const { s } = makeSession(['p1', 'p2', 'p3'], { rounds: 1 });
  ready(s, ['p1', 'p2', 'p3']);
  submit(s, 'p1', ['APPLE', 'ANT', '', '', '', '']);
  submit(s, 'p2', ['AVOCADO', '', '', '', '', '']);
  submit(s, 'p3', ['APPLE', '', '', '', '', '']); // dup with p1 → APPLE already zeroed
  assert.equal(s.phase, 'roundEnd', 'all sheets in');

  let byId = new Map(s.roundResult.map((e) => [e.id, e]));
  assert.deepEqual(byId.get('p1').answers[0], { text: 'APPLE', pts: 0, dup: true, vetoed: false, vetoes: 0 });
  assert.deepEqual(byId.get('p1').answers[1], { text: 'ANT', pts: 1, dup: false, vetoed: false, vetoes: 0 });

  // Duplicate answers need no veto — they already score nothing.
  assert.equal(s.action(P('p2'), { action: 'veto', target: 'p1', category: 0 }), false, 'no veto on dup answers');
  assert.equal(s.action(P('p3'), { action: 'veto', target: 'p1', category: 0 }), false);

  // p1 cannot veto their own word; p2 can veto the unique ANT.
  assert.equal(s.action(P('p1'), { action: 'veto', target: 'p1', category: 1 }), false, 'no self-vetoes');
  assert.equal(s.action(P('p2'), { action: 'veto', target: 'p1', category: 1 }), true);
  byId = new Map(s.roundResult.map((e) => [e.id, e]));
  assert.deepEqual(byId.get('p1').answers[1], { text: 'ANT', pts: 0, dup: false, vetoed: true, vetoes: 1 });
  assert.equal(s.totals.get('p1'), 0, 'totals recomputed — the vetoed ANT no longer scores');
  assert.equal(s.view('p2').results.find((e) => e.id === 'p1').answers[1].mine, true, 'the vetoer sees their veto');
  assert.equal(s.view('p1').results.find((e) => e.id === 'p1').answers[1].mine, false);

  // Vetoing again takes it back.
  assert.equal(s.action(P('p2'), { action: 'veto', target: 'p1', category: 1 }), true);
  byId = new Map(s.roundResult.map((e) => [e.id, e]));
  assert.deepEqual(byId.get('p1').answers[1], { text: 'ANT', pts: 1, dup: false, vetoed: false, vetoes: 0 });
  assert.equal(s.totals.get('p1'), 1);

  // Blank cells and unknown targets can't be vetoed.
  assert.equal(s.action(P('p2'), { action: 'veto', target: 'p1', category: 3 }), false);
  assert.equal(s.action(P('p2'), { action: 'veto', target: 'pX', category: 1 }), false);
  assert.equal(s.action(P('p2'), { action: 'veto', target: 'p1', category: 99 }), false);

  // The veto survives into the round history the over screen shows.
  assert.equal(s.action(P('p3'), { action: 'veto', target: 'p2', category: 0 }), true);
  ready(s, ['p1', 'p2', 'p3']);
  assert.equal(s.phase, 'over');
  const h = s.view('p1').history[0];
  assert.deepEqual(h.entries.find((e) => e.id === 'p2').answers[0],
    { text: 'AVOCADO', pts: 0, dup: false, vetoed: true, vetoes: 1 });
});

// ---------- over the wire ----------

test('scattergories over the wire: listed under word games, sheets validated, duplicates zeroed', async () => {
  const s = await makeRoom();

  try {
    const a = await join(s, 'Ann');
    const b = await join(s, 'Bob');
    const aId = a.messages.find((m) => m.t === 'welcome').you;

    // Lobby lists Scattergories in the word category.
    const lobby = await waitFor(a.messages, (m) => m.t === 'lobby' && m.games.some((g) => g.id === 'scattergories'));
    const metaScat = lobby.games.find((g) => g.id === 'scattergories');
    assert.equal(metaScat.category, 'word');
    assert.equal(metaScat.name, 'Scattergories');

    // Both vote → the settings table opens.
    send(a, { t: 'voteGame', gameId: 'scattergories' });
    send(b, { t: 'voteGame', gameId: 'scattergories' });
    await waitFor(a.messages, (m) => m.t === 'gameStart' && m.game === 'scattergories');
    await waitFor(b.messages, (m) => m.t === 'gameStart' && m.game === 'scattergories');
    await waitForView(a, (v) => v.phase === 'settings');

    // One round, live answer timer.
    send(a, { t: 'gameAction', action: 'setSettings', settings: { rounds: 1, answerSeconds: 60 } });
    send(a, { t: 'gameAction', action: 'ready' });
    send(b, { t: 'gameAction', action: 'ready' });
    const va = await waitForView(a, (v) => v.phase === 'play');
    assert.equal(va.game, 'scattergories');
    assert.ok(LETTERS.includes(va.letter));
    assert.ok(va.categories.length >= 4);
    assert.ok(va.deadline > Date.now(), 'a live deadline comes with the round');
    assert.deepEqual(va.submitted, []);

    // A sheet with a wrong-letter answer is rejected with a warn, no view.
    send(a, { t: 'gameAction', action: 'submit', answers: ['ZZZ'] });
    const warn = await waitFor(a.messages, (m) => m.t === 'warn');
    assert.match(warn.message, /doesn't start with/);
    assert.deepEqual(lastView(a.messages).submitted, [], 'no view resend for rejected sheets');

    // Both write the same answer for the first category; each alone on the second.
    const shared = `${va.letter}WORD`;
    const mine = va.categories.map((c, i) => (i === 0 ? shared : i === 1 ? `${va.letter}X` : ''));
    send(a, { t: 'gameAction', action: 'submit', answers: mine });
    send(b, { t: 'gameAction', action: 'submit', answers: va.categories.map((c, i) => (i === 0 ? shared : i === 1 ? `${va.letter}Y` : '')) });

    const reveal = await waitForView(a, (v) => v.phase === 'roundEnd');
    assert.equal(reveal.round, 1);
    assert.equal(reveal.deadline, 0, 'no reveal timer — the continue vote runs the reveal');
    const byId = new Map(reveal.results.map((e) => [e.id, e]));
    const sharedCell = byId.get(aId).answers[0];
    assert.equal(sharedCell.text, shared);
    assert.equal(sharedCell.pts, 0, 'matching answers zero out');
    assert.equal(sharedCell.dup, true);
    const aloneCell = byId.get(aId).answers[1];
    assert.equal(aloneCell.text, `${va.letter}X`);
    assert.equal(aloneCell.pts, 1);
    assert.equal(aloneCell.dup, false);
    assert.ok(reveal.standings.some((e) => e.id === aId && e.chips === 1), 'Ann tops the running standings');

    // Ann vetoes Bob's unique answer — dups need no veto, own words can't be vetoed.
    const bId = b.messages.find((m) => m.t === 'welcome').you;
    send(a, { t: 'gameAction', action: 'veto', target: bId, category: 0 }); // dup → rejected
    send(a, { t: 'gameAction', action: 'veto', target: bId, category: 1 });
    const vetoed = await waitForView(a, (v) => v.phase === 'roundEnd'
      && (v.results.find((e) => e.id === bId)?.answers[1]?.vetoes ?? 0) === 1);
    assert.equal(vetoed.results.find((e) => e.id === bId).answers[1].vetoed, true);

    // Everyone votes to continue → final results.
    send(a, { t: 'gameAction', action: 'ready' });
    send(b, { t: 'gameAction', action: 'ready' });
    const vo = await waitForView(a, (v) => v.phase === 'over');
    assert.deepEqual(vo.result.winners, [aId]);
    assert.deepEqual(vo.result.entries.map((e) => e.chips), [1, 0]);
    assert.equal(vo.history.length, 1, 'the over view carries the round for the answer table');
    assert.deepEqual(vo.history[0].entries.map((e) => e.answers[0].pts), [0, 0]);
  } finally {
    await shutdown(s);
  }
});
