import { test } from 'node:test';
import assert from 'node:assert/strict';
import { encodeInvite, decodeInvite } from '../src/invite.js';

test('roundtrip ip + port', () => {
  const code = encodeInvite('203.0.113.7', 8080);
  assert.deepEqual(decodeInvite(code), { ip: '203.0.113.7', port: 8080 });
});

test('format: 4-4-4-3 dashed groups, Crockford alphabet', () => {
  const code = encodeInvite('1.2.3.4', 443);
  assert.match(code, /^(.{4}-){3}.{3}$/);
  assert.doesNotMatch(code, /[ILOU]/);
});

test('case, dashes, spaces and look-alikes are normalized', () => {
  const code = encodeInvite('1.2.3.4', 9000);
  const sloppy = ' ' + code.toLowerCase().replaceAll('-', ' ') + ' ';
  assert.deepEqual(decodeInvite(sloppy), { ip: '1.2.3.4', port: 9000 });

  const oVersion = code.replaceAll('0', 'O').replaceAll('1', 'I');
  assert.deepEqual(decodeInvite(oVersion), { ip: '1.2.3.4', port: 9000 });
});

test('rejects tampered checksum', () => {
  const code = encodeInvite('1.2.3.4', 9000);
  const chars = [...code.replaceAll('-', '')];
  chars[14] = chars[14] === 'A' ? 'B' : 'A';
  assert.equal(decodeInvite(chars.join('')), null);
});

test('rejects unknown version, garbage, empty', () => {
  assert.equal(decodeInvite('AAAA-AAAA-AAAA-AAA'), null); // version 0
  assert.equal(decodeInvite(''), null);
  assert.equal(decodeInvite('!!!!'), null);
  assert.equal(decodeInvite(123), null);
  assert.equal(decodeInvite('AAAA-AAAA-AAAA-AAU'), null); // U not in alphabet
});

test('port + ip boundaries', () => {
  assert.deepEqual(decodeInvite(encodeInvite('255.255.255.255', 65535)), { ip: '255.255.255.255', port: 65535 });
  assert.deepEqual(decodeInvite(encodeInvite('0.0.0.0', 1)), { ip: '0.0.0.0', port: 1 });
});

test('encode rejects bad input', () => {
  assert.throws(() => encodeInvite('1.2.3.4', 0));
  assert.throws(() => encodeInvite('1.2.3.4', 70000));
  assert.throws(() => encodeInvite('1.2.3.4', 1.5));
  assert.throws(() => encodeInvite('999.1.1.1', 80));
  assert.throws(() => encodeInvite('nope', 80));
  assert.throws(() => encodeInvite(null, 80));
});
