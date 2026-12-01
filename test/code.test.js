import { test } from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';

// Node < 19 has no global crypto; the browser always does.
if (!globalThis.crypto) globalThis.crypto = webcrypto;

import { newRoomCode, normalizeCode, isValidCode, formatCodeInput } from '../client/js/invite.js';

test('newRoomCode: 6 Crockford characters', () => {
  for (let i = 0; i < 50; i++) {
    const code = newRoomCode();
    assert.match(code, /^[0-9ABCDEFGHJKMNPQRSTVWXYZ]{6}$/);
  }
  // randomness: 50 draws never all identical
  const set = new Set(Array.from({ length: 50 }, () => newRoomCode()));
  assert.ok(set.size > 10);
});

test('normalizeCode: case, separators, look-alikes, length cap', () => {
  assert.equal(normalizeCode('abc-def'), 'ABCDEF');
  assert.equal(normalizeCode(' ab cd '), 'ABCD');
  assert.equal(normalizeCode('OIL'), '011'); // O→0, I→1, L→1
  assert.equal(normalizeCode('ABCDEFGH'), 'ABCDEF'); // capped at 6
  assert.equal(normalizeCode(''), '');
  assert.equal(normalizeCode(null), '');
});

test('isValidCode: exactly 6 normalized Crockford chars', () => {
  assert.equal(isValidCode('ABCDEF'), true);
  assert.equal(isValidCode('AB1DE0'), true);
  assert.equal(isValidCode('ABCDE'), false); // too short
  assert.equal(isValidCode('ABCDEFG'), false); // too long
  assert.equal(isValidCode('ABCDEI'), false); // I is not in the alphabet
  assert.equal(isValidCode(normalizeCode('abc-def')), true);
});

test('formatCodeInput: dashed XXX-XXX', () => {
  assert.equal(formatCodeInput('abcdef'), 'ABC-DEF');
  assert.equal(formatCodeInput('abc'), 'ABC');
  assert.equal(formatCodeInput('ab'), 'AB');
  assert.equal(formatCodeInput(''), '');
  assert.equal(formatCodeInput('abcdefgh'), 'ABC-DEF');
});
