import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WebSocket } from 'ws';
import { startServer } from '../src/index.js';
import { PALETTE } from '../src/room.js';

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

const nextClose = (ws, ms = 2000) =>
  new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('close timeout')), ms);
    ws.once('close', () => {
      clearTimeout(t);
      resolve();
    });
  });

async function shutdown({ server, wss }) {
  for (const ws of [...wss.clients]) ws.terminate();
  await new Promise((r) => wss.close(r));
  await new Promise((r) => server.close(r));
}

test('two players join, chat relays, late joiner gets history, leave broadcasts', async () => {
  const s = await startServer({ port: 0, log: false, allowedOrigins: [] });
  const url = `ws://127.0.0.1:${s.server.address().port}`;
  try {
    const a = connect(url);
    await a.open;
    a.ws.send(JSON.stringify({ t: 'hello', name: 'Ann' }));
    const wA = await waitFor(a.messages, (m) => m.t === 'welcome');
    assert.equal(typeof wA.you, 'string');
    assert.deepEqual(wA.players.map((p) => p.name), ['Ann']);
    assert.deepEqual(wA.chat, []);
    assert.match(wA.players[0].color, /^#[0-9a-f]{6}$/);

    const b = connect(url);
    await b.open;
    b.ws.send(JSON.stringify({ t: 'hello', name: 'Bob' }));
    const wB = await waitFor(b.messages, (m) => m.t === 'welcome');
    assert.equal(wB.players.length, 2);

    const joinA = await waitFor(a.messages, (m) => m.t === 'join' && m.player.name === 'Bob');
    assert.ok(joinA.player.id);
    assert.ok(a.messages.some((m) => m.t === 'system' && m.text === 'Bob joined'));

    // chat: server assigns id/ts, broadcasts to everyone incl. sender
    b.ws.send(JSON.stringify({ t: 'chat', text: 'hi there' }));
    const chatA = await waitFor(a.messages, (m) => m.t === 'chat');
    assert.equal(chatA.text, 'hi there');
    assert.equal(chatA.name, 'Bob');
    assert.equal(chatA.id, joinA.player.id);
    assert.equal(typeof chatA.ts, 'number');
    await waitFor(b.messages, (m) => m.t === 'chat' && m.text === 'hi there');

    // late joiner receives chat history
    const c = connect(url);
    await c.open;
    c.ws.send(JSON.stringify({ t: 'hello', name: 'Cara' }));
    const wC = await waitFor(c.messages, (m) => m.t === 'welcome');
    assert.equal(wC.chat.length, 1);
    assert.equal(wC.chat[0].text, 'hi there');

    // cursor relay + clamping; sender must NOT receive own cursor
    a.ws.send(JSON.stringify({ t: 'cursor', x: 5, y: -1 }));
    const cur = await waitFor(b.messages, (m) => m.t === 'cursors');
    assert.equal(cur.moves[0].x, 1);
    assert.equal(cur.moves[0].y, 0);
    assert.equal(cur.moves[0].id, wA.you);
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(a.messages.some((m) => m.t === 'cursors'), false, 'no own-cursor echo');

    // leave
    b.ws.close();
    await waitFor(a.messages, (m) => m.t === 'leave' && m.id === joinA.player.id);
    assert.ok(a.messages.some((m) => m.t === 'system' && m.text === 'Bob left'));
    assert.equal(s.room.count, 2);
  } finally {
    await shutdown(s);
  }
});

test('room full rejects with error and closes', async () => {
  const s = await startServer({ port: 0, log: false, allowedOrigins: [], maxPlayers: 1 });
  const url = `ws://127.0.0.1:${s.server.address().port}`;
  try {
    const a = connect(url);
    await a.open;
    a.ws.send(JSON.stringify({ t: 'hello', name: 'Ann' }));
    await waitFor(a.messages, (m) => m.t === 'welcome');

    const b = connect(url);
    await b.open;
    const closed = nextClose(b.ws); // register before hello: error + close arrive back-to-back
    b.ws.send(JSON.stringify({ t: 'hello', name: 'Bob' }));
    const err = await waitFor(b.messages, (m) => m.t === 'error');
    assert.equal(err.message, 'Room is full.');
    await closed;
  } finally {
    await shutdown(s);
  }
});

test('invalid hello is rejected and socket closed', async () => {
  const s = await startServer({ port: 0, log: false, allowedOrigins: [] });
  const url = `ws://127.0.0.1:${s.server.address().port}`;
  try {
    const a = connect(url);
    await a.open;
    const closed = nextClose(a.ws); // register before hello: error + close arrive back-to-back
    a.ws.send(JSON.stringify({ t: 'hello', name: '   ' }));
    const err = await waitFor(a.messages, (m) => m.t === 'error');
    assert.equal(err.message, 'Invalid name.');
    await closed;
  } finally {
    await shutdown(s);
  }
});

test('hello timeout closes silent connections', async () => {
  const s = await startServer({ port: 0, log: false, allowedOrigins: [], helloTimeoutMs: 100 });
  const url = `ws://127.0.0.1:${s.server.address().port}`;
  try {
    const a = connect(url);
    await a.open;
    await nextClose(a.ws, 1500);
  } finally {
    await shutdown(s);
  }
});

test('chat rate limit: 5 per 10s, excess dropped with warn', async () => {
  const s = await startServer({ port: 0, log: false, allowedOrigins: [] });
  const url = `ws://127.0.0.1:${s.server.address().port}`;
  try {
    const a = connect(url);
    await a.open;
    a.ws.send(JSON.stringify({ t: 'hello', name: 'Ann' }));
    const b = connect(url);
    await b.open;
    b.ws.send(JSON.stringify({ t: 'hello', name: 'Bob' }));
    await waitFor(b.messages, (m) => m.t === 'welcome');

    for (let i = 0; i < 7; i++) {
      b.ws.send(JSON.stringify({ t: 'chat', text: 'm' + i }));
    }
    await waitFor(a.messages, (m) => m.t === 'chat' && m.text === 'm4');
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(a.messages.filter((m) => m.t === 'chat').length, 5);
    const warn = await waitFor(b.messages, (m) => m.t === 'warn');
    assert.ok(warn.message);
  } finally {
    await shutdown(s);
  }
});

test('pings broadcast includes measured RTT for every player', async () => {
  const s = await startServer({ port: 0, log: false, allowedOrigins: [], pingIntervalMs: 50, pingBroadcastMs: 120 });
  const url = `ws://127.0.0.1:${s.server.address().port}`;
  try {
    const a = connect(url);
    await a.open;
    a.ws.send(JSON.stringify({ t: 'hello', name: 'Ann' }));
    const wA = await waitFor(a.messages, (m) => m.t === 'welcome');

    const b = connect(url);
    await b.open;
    b.ws.send(JSON.stringify({ t: 'hello', name: 'Bob' }));
    const wB = await waitFor(b.messages, (m) => m.t === 'welcome');
    const joinA = await waitFor(a.messages, (m) => m.t === 'join' && m.player.name === 'Bob');

    // measured RTTs arrive for both players once heartbeat has run
    const pingsA = await waitFor(
      a.messages,
      (m) => m.t === 'pings' && Number.isFinite(m.pings[wA.you]) && Number.isFinite(m.pings[joinA.player.id]),
      3000,
    );
    assert.ok(pingsA.pings[wA.you] >= 0);
    assert.ok(pingsA.pings[joinA.player.id] >= 0);

    // every player id in the roster appears in the pings map
    const ids = new Set(wA.players.map((p) => p.id));
    ids.add(joinA.player.id);
    for (const id of ids) assert.ok(Object.hasOwn(pingsA.pings, id));
  } finally {
    await shutdown(s);
  }
});

test('rename and color change broadcast updates; taken color rejected', async () => {
  const s = await startServer({ port: 0, log: false, allowedOrigins: [] });
  const url = `ws://127.0.0.1:${s.server.address().port}`;
  try {
    const a = connect(url);
    await a.open;
    a.ws.send(JSON.stringify({ t: 'hello', name: 'Ann' }));
    const wA = await waitFor(a.messages, (m) => m.t === 'welcome');

    const b = connect(url);
    await b.open;
    b.ws.send(JSON.stringify({ t: 'hello', name: 'Bob' }));
    await waitFor(b.messages, (m) => m.t === 'welcome');

    // rename: everyone incl. sender gets update with sanitized name
    a.ws.send(JSON.stringify({ t: 'rename', name: '  Annie  ' }));
    const updA = await waitFor(a.messages, (m) => m.t === 'update');
    assert.equal(updA.player.id, wA.you);
    assert.equal(updA.player.name, 'Annie');
    await waitFor(b.messages, (m) => m.t === 'update' && m.player.name === 'Annie');

    // invalid rename ignored (no update)
    const before = a.messages.length;
    a.ws.send(JSON.stringify({ t: 'rename', name: '   ' }));
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(a.messages.length, before);

    // color: valid unused color applies (free = not held by Ann or Bob)
    const usedColors = new Set([...wA.players.map((p) => p.color), ...b.messages.find((m) => m.t === 'welcome').players.map((p) => p.color)]);
    const free = PALETTE.find((c) => !usedColors.has(c));
    a.ws.send(JSON.stringify({ t: 'color', color: free }));
    const updC = await waitFor(a.messages, (m) => m.t === 'update' && m.player.color === free);
    assert.equal(updC.player.id, wA.you);

    // color: taken color → warn, no update
    await waitFor(b.messages, (m) => m.t === 'update' && m.player.color === free);
    const bUpdatesBefore = b.messages.filter((m) => m.t === 'update').length;
    b.ws.send(JSON.stringify({ t: 'color', color: free }));
    const warn = await waitFor(b.messages, (m) => m.t === 'warn');
    assert.match(warn.message, /taken/i);
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(b.messages.filter((m) => m.t === 'update').length, bUpdatesBefore);
  } finally {
    await shutdown(s);
  }
});

test('origin allowlist blocks other origins and missing origin', async () => {
  const s = await startServer({
    port: 0,
    log: false,
    // Explicit override so a local config.json allowlist can't skew the test.
    allowedOrigins: ['https://me.github.io', 'http://localhost:8080'],
  });
  const url = `ws://127.0.0.1:${s.server.address().port}`;
  try {
    // Allowed origin passes the full handshake + hello
    const good = new WebSocket(url, { headers: { origin: 'https://me.github.io' } });
    const goodOpen = new Promise((resolve, reject) => { good.on('open', resolve); good.on('error', reject); });
    await goodOpen;
    good.send(JSON.stringify({ t: 'hello', name: 'Ann' }));
    const goodMsgs = [];
    good.on('message', (d) => goodMsgs.push(JSON.parse(d.toString())));
    await waitFor(goodMsgs, (m) => m.t === 'welcome');

    // Wrong origin: closed with 1008, never welcomed
    const bad = new WebSocket(url, { headers: { origin: 'https://evil.example' } });
    const badClose = new Promise((resolve) => bad.on('close', (code) => resolve(code)));
    const badCode = await badClose;
    assert.equal(badCode, 1008);

    // Missing origin (non-browser client): also rejected when allowlist is on
    const none = new WebSocket(url);
    const noneClose = new Promise((resolve) => none.on('close', (code) => resolve(code)));
    const noneCode = await noneClose;
    assert.equal(noneCode, 1008);
  } finally {
    await shutdown(s);
  }
});

test('cursor rate limit: 40/s bucket', async () => {
  const s = await startServer({ port: 0, log: false, allowedOrigins: [] });
  const url = `ws://127.0.0.1:${s.server.address().port}`;
  try {
    const a = connect(url);
    await a.open;
    a.ws.send(JSON.stringify({ t: 'hello', name: 'Ann' }));
    const b = connect(url);
    await b.open;
    b.ws.send(JSON.stringify({ t: 'hello', name: 'Bob' }));
    await waitFor(b.messages, (m) => m.t === 'welcome');

    for (let i = 0; i < 50; i++) {
      a.ws.send(JSON.stringify({ t: 'cursor', x: i / 50, y: 0.5 }));
    }
    await waitFor(b.messages, (m) => m.t === 'cursors');
    await new Promise((r) => setTimeout(r, 100));
    const relayed = b.messages.filter((m) => m.t === 'cursors').length;
    assert.equal(relayed, 40);
  } finally {
    await shutdown(s);
  }
});
