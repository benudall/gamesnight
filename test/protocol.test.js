import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sanitizeName, sanitizeChat, clampCoord, TokenBucket, SlidingWindow } from '../client/js/host/protocol.js';
import { makeRoom, connect, join, waitFor, lastOf, lastView, waitForView, waitForQuitVotes, choice, endVotesOf, rosterOf, colorOfId, send, shutdown } from './helpers.js';

test('sanitizeName trims, collapses whitespace, caps length', () => {
  assert.equal(sanitizeName('  Ben  '), 'Ben');
  assert.equal(sanitizeName('a   b'), 'a b');
  assert.equal(sanitizeName('x'.repeat(20)), 'x'.repeat(16));
  assert.equal(sanitizeName('bad\u0000name'), 'bad name');
  assert.equal(sanitizeName('   '), null);
  assert.equal(sanitizeName(''), null);
  assert.equal(sanitizeName(42), null);
  assert.equal(sanitizeName(undefined), null);
});

test('sanitizeChat strips control chars, caps 300, drops empty', () => {
  assert.equal(sanitizeChat(' hello\nworld '), 'hello world');
  assert.equal(sanitizeChat('x'.repeat(400)), 'x'.repeat(300));
  assert.equal(sanitizeChat('   '), null);
  assert.equal(sanitizeChat(7), null);
});

test('clampCoord clamps to 0..1 and rejects non-numbers', () => {
  assert.equal(clampCoord(0.5), 0.5);
  assert.equal(clampCoord(0), 0);
  assert.equal(clampCoord(1), 1);
  assert.equal(clampCoord(-1), 0);
  assert.equal(clampCoord(2), 1);
  assert.equal(clampCoord('x'), null);
  assert.equal(clampCoord(NaN), null);
  assert.equal(clampCoord(Infinity), null);
});

test('TokenBucket bursts then refills over time', () => {
  const b = new TokenBucket(2, 10, 0); // 2 burst, 10 tokens/sec
  assert.equal(b.tryTake(0), true);
  assert.equal(b.tryTake(0), true);
  assert.equal(b.tryTake(0), false);
  assert.equal(b.tryTake(50), false); // 0.5 accrued
  assert.equal(b.tryTake(100), true); // 1.0 accrued
  assert.equal(b.tryTake(100), false);
});

test('SlidingWindow limits within window and lets it slide', () => {
  const w = new SlidingWindow(3, 1000);
  assert.equal(w.tryTake(0), true);
  assert.equal(w.tryTake(1), true);
  assert.equal(w.tryTake(2), true);
  assert.equal(w.tryTake(3), false);
  assert.equal(w.tryTake(1000), true); // t=0 expired (1000-0 >= 1000)
  assert.equal(w.tryTake(1001), true);
  assert.equal(w.tryTake(1002), true);
  assert.equal(w.tryTake(1003), false); // 1000,1001,1002 all in window
});
