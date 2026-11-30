import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GameManager } from '../src/games/manager.js';

// Fake room: just enough for GameManager to run real sessions headless.
function makeRoom(ids) {
  const players = new Map();
  for (const id of ids) {
    players.set(id, { id, name: id.toUpperCase(), color: '#fff', ws: { readyState: 1, send: () => {} } });
  }
  return { players, count: players.size, broadcast: () => {} };
}

test('settings carryover: play again keeps the previous round settings', () => {
  const gm = new GameManager({ room: makeRoom(['p1', 'p2', 'p3']) });
  gm.start('imposter');
  assert.equal(gm.session.view('p1').settings.revealMode, 'all', 'defaults on the first round');

  // The table configures the round.
  gm.action({ id: 'p1' }, { action: 'setSettings', settings: { revealMode: 'one', imposterKnows: false, clueSeconds: 30 } });
  assert.equal(gm.session.view('p1').settings.revealMode, 'one');

  // Round ends naturally → "play again" keeps the settings.
  gm.endGame();
  assert.equal(gm.phase, 'ended');
  gm.start('imposter'); // the rematch path (maybeResolveEnd → start)
  assert.equal(gm.session.view('p1').settings.revealMode, 'one', 'reveal mode carried over');
  assert.equal(gm.session.view('p1').settings.imposterKnows, false, 'imposterKnows carried over');
  assert.equal(gm.session.view('p1').settings.clueSeconds, 30, 'clue timer carried over');
  assert.equal(gm.session.view('p1').settings.roundMinutes, 8, 'untouched keys keep their defaults');
  assert.equal(gm.session.view('p1').phase, 'settings', 'the fresh round still starts at the settings screen');
});

test('settings carryover: survives the lobby, other games unaffected, aborts keep config', () => {
  const gm = new GameManager({ room: makeRoom(['p1', 'p2', 'p3']) });
  gm.start('spyfall');
  gm.action({ id: 'p1' }, { action: 'setSettings', settings: { spyCount: 2, askSeconds: 20 } });
  gm.endGame();

  // A different game does not inherit another game's settings.
  gm.start('imposter');
  assert.equal(gm.session.view('p1').settings.revealMode, 'all', 'imposter starts from defaults');

  // Back to the lobby, then re-vote the SAME game: config still there.
  gm.action({ id: 'p1' }, { action: 'setSettings', settings: { revealMode: 'one' } });
  gm.endGame();
  gm.toLobby();
  assert.equal(gm.phase, 'lobby');
  gm.start('spyfall');
  assert.equal(gm.session.view('p1').settings.spyCount, 2, 'spyfall keeps its own settings');
  assert.equal(gm.session.view('p1').settings.askSeconds, 20);

  // Aborted rounds (quit vote, leavers) keep the config too.
  gm.action({ id: 'p1' }, { action: 'setSettings', settings: { roundMinutes: 5 } });
  gm.abortGame('Quit vote passed.');
  assert.equal(gm.phase, 'lobby');
  gm.start('spyfall');
  assert.equal(gm.session.view('p1').settings.roundMinutes, 5, 'settings survive an abort');
  assert.equal(gm.session.view('p1').settings.spyCount, 2);
});

test('settings carryover: saved values are re-clamped, garbage keys dropped', () => {
  const gm = new GameManager({ room: makeRoom(['p1', 'p2', 'p3']) });
  // Simulate stale/corrupt saved state (e.g. from an older version).
  gm.lastSettings.set('imposter', { revealMode: 'bogus', nonsense: 1, roundMinutes: 99, imposterKnows: 'no' });
  gm.start('imposter');
  const s = gm.session.view('p1').settings;
  assert.equal(s.revealMode, 'all', 'invalid reveal mode falls back');
  assert.equal(s.roundMinutes, 30, 'out-of-range values clamped');
  assert.equal(s.imposterKnows, false, 'valid values still applied');
  assert.equal('nonsense' in s, false, 'unknown keys dropped');
});
