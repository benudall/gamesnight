import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig, codePort } from '../src/config.js';

function tmpConfig(json) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gn-config-'));
  const file = path.join(dir, 'config.json');
  if (json !== undefined) {
    fs.writeFileSync(file, typeof json === 'string' ? json : JSON.stringify(json));
  }
  return file;
}

test('defaults when config file missing or invalid', () => {
  const missing = loadConfig({}, path.join(os.tmpdir(), 'gn-does-not-exist.json'));
  assert.equal(missing.port, 8080);
  assert.equal(missing.publicPort, 0);
  assert.equal(missing.publicIp, '');
  assert.equal(missing.maxPlayers, 12);
  assert.equal(missing.serveClient, false);

  const bad = loadConfig({}, tmpConfig('{ not valid json'));
  assert.equal(bad.port, 8080);
  assert.equal(bad.maxPlayers, 12);
});

test('config file overrides defaults, env overrides file', () => {
  const file = tmpConfig({
    port: 9000,
    publicPort: 443,
    publicIp: '203.0.113.7',
    maxPlayers: 5,
    serveClient: true,
  });

  const fromFile = loadConfig({}, file);
  assert.equal(fromFile.port, 9000);
  assert.equal(fromFile.publicPort, 443);
  assert.equal(fromFile.publicIp, '203.0.113.7');
  assert.equal(fromFile.maxPlayers, 5);
  assert.equal(fromFile.serveClient, true);

  const fromEnv = loadConfig(
    { PORT: '7777', PUBLIC_PORT: '8443', MAX_PLAYERS: '3', PUBLIC_IP: '9.9.9.9' },
    file
  );
  assert.equal(fromEnv.port, 7777);
  assert.equal(fromEnv.publicPort, 8443);
  assert.equal(fromEnv.maxPlayers, 3);
  assert.equal(fromEnv.publicIp, '9.9.9.9');
  assert.equal(fromEnv.serveClient, true); // still on from file
});

test('codePort: publicPort wins, else listen port', () => {
  assert.equal(codePort(loadConfig({}, tmpConfig({ port: 9000 }))), 9000);
  assert.equal(codePort(loadConfig({}, tmpConfig({ port: 9000, publicPort: 443 }))), 443);
  assert.equal(codePort(loadConfig({ PUBLIC_PORT: '8443' }, tmpConfig({ port: 9000 }))), 8443);
});

test('invalid numeric values fall back to defaults', () => {
  const file = tmpConfig({ port: 'abc', publicPort: -5, maxPlayers: 0 });
  const cfg = loadConfig({}, file);
  assert.equal(cfg.port, 8080);
  assert.equal(cfg.publicPort, 0);
  assert.equal(cfg.maxPlayers, 12);
});

test('bogus publicIp falls back to auto-detect', () => {
  assert.equal(loadConfig({}, tmpConfig({ publicIp: '0.0.0.0' })).publicIp, '');
  assert.equal(loadConfig({}, tmpConfig({ publicIp: '999.1.1.1' })).publicIp, '');
  assert.equal(loadConfig({}, tmpConfig({ publicIp: '203.0.113.7' })).publicIp, '203.0.113.7');
  assert.equal(loadConfig({ PUBLIC_IP: '0.0.0.0' }, tmpConfig()).publicIp, '');
});

test('allowedOrigin parses into a normalized origin list', () => {
  const cfg = loadConfig(
    { ALLOWED_ORIGIN: 'https://A.GitHub.io, https://b.example ,http://localhost:8080' },
    tmpConfig()
  );
  assert.deepEqual(cfg.allowedOrigins, ['https://a.github.io', 'https://b.example', 'http://localhost:8080']);
  assert.deepEqual(loadConfig({}, tmpConfig()).allowedOrigins, []);
  assert.deepEqual(loadConfig({}, tmpConfig({ allowedOrigin: 'https://x.example' })).allowedOrigins, ['https://x.example']);
});
