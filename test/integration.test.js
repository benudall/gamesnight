import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PLAYER_PALETTE } from '../client/js/host/room.js';
import { makeRoom, connect, join, waitFor, send, shutdown } from './helpers.js';

test('pasted chat image relays, lands in history, invalid ones refused', async () => {
  const s = await makeRoom();
  try {
    const a = await join(s, 'Ann');
    const b = await join(s, 'Bob');
    await waitFor(a.messages, (m) => m.t === 'join' && m.player.name === 'Bob');

    const png = 'data:image/png;base64,iVBORw0KGgo=';
    send(b, { t: 'chat', text: 'look', image: png });
    const img = await waitFor(a.messages, (m) => m.t === 'chat' && m.image);
    assert.equal(img.image, png);
    assert.equal(img.text, 'look');
    assert.equal(img.name, 'Bob');

    // image-only message (no caption)
    send(b, { t: 'chat', image: png });
    const img2 = await waitFor(a.messages, (m) => m.t === 'chat' && m.image && !m.text);
    assert.equal(img2.image, png);

    // text-only still works after image path landed
    send(b, { t: 'chat', text: 'plain' });
    await waitFor(a.messages, (m) => m.t === 'chat' && m.text === 'plain');

    // history replay includes images
    const c = await join(s, 'Cara');
    const wC = await waitFor(c.messages, (m) => m.t === 'welcome');
    assert.equal(wC.chat.filter((e) => e.image === png).length, 2);

    // invalid payloads refused: SVG, junk base64, oversize, wrong type
    const bad = [
      'data:image/svg+xml;base64,PHN2Zy8+',
      'data:image/png;base64,not base64!!',
      'data:image/png;base64,' + 'A'.repeat(200_000),
      'https://example.com/pic.png',
      42,
    ];
    const before = a.messages.filter((m) => m.t === 'chat').length;
    for (const image of bad) send(b, { t: 'chat', image });
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(a.messages.filter((m) => m.t === 'chat').length, before, 'no relay for invalid images');

    // empty message (no text, no image) also ignored
    send(b, { t: 'chat', text: '   ' });
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(a.messages.filter((m) => m.t === 'chat').length, before);
  } finally {
    shutdown(s);
  }
});

test('room strips oldest images once history payload budget is exceeded', async () => {
  const { Room } = await import('../client/js/host/room.js');
  const room = new Room({ imageBudget: 100 });
  const big = (n) => 'data:image/png;base64,' + 'A'.repeat(n);
  room.addChat({ id: 'p1', name: 'A', text: 'one', image: big(60), ts: 1 });
  room.addChat({ id: 'p1', name: 'A', text: 'two', image: big(60), ts: 2 });
  // 120 > 100 budget -> first image stripped, caption kept
  assert.equal(room.chat[0].image, undefined);
  assert.equal(room.chat[0].text, 'one');
  assert.equal(room.chat[1].image, big(60));
  room.addChat({ id: 'p1', name: 'A', text: 'plain', ts: 3 });
  assert.equal(room.chat[2].image, undefined);
  assert.equal(room.chat[2].text, 'plain');
});

test('two players join, chat relays, late joiner gets history, leave broadcasts', async () => {
  const s = await makeRoom();
  try {
    const a = await join(s, 'Ann');
    const wA = await waitFor(a.messages, (m) => m.t === 'welcome');
    assert.equal(typeof wA.you, 'string');
    assert.deepEqual(wA.players.map((p) => p.name), ['Ann']);
    assert.deepEqual(wA.chat, []);
    assert.match(wA.players[0].color, /^#[0-9a-f]{6}$/);

    const b = await join(s, 'Bob');
    const wB = await waitFor(b.messages, (m) => m.t === 'welcome');
    assert.equal(wB.players.length, 2);

    const joinA = await waitFor(a.messages, (m) => m.t === 'join' && m.player.name === 'Bob');
    assert.ok(joinA.player.id);
    assert.ok(a.messages.some((m) => m.t === 'system' && m.text === 'Bob joined'));

    // host assigns id/ts, broadcasts to everyone incl. sender
    send(b, { t: 'chat', text: 'hi there' });
    const chatA = await waitFor(a.messages, (m) => m.t === 'chat');
    assert.equal(chatA.text, 'hi there');
    assert.equal(chatA.name, 'Bob');
    assert.equal(chatA.id, joinA.player.id);
    assert.equal(typeof chatA.ts, 'number');
    await waitFor(b.messages, (m) => m.t === 'chat' && m.text === 'hi there');

    // late joiner receives chat history
    const c = await join(s, 'Cara');
    const wC = await waitFor(c.messages, (m) => m.t === 'welcome');
    assert.equal(wC.chat.length, 1);
    assert.equal(wC.chat[0].text, 'hi there');

    // cursor relay + clamping; sender must NOT receive own cursor
    send(a, { t: 'cursor', x: 5, y: -1 });
    const cur = await waitFor(b.messages, (m) => m.t === 'cursors');
    assert.equal(cur.moves[0].x, 1);
    assert.equal(cur.moves[0].y, 0);
    assert.equal(cur.moves[0].id, wA.you);
    assert.equal(a.messages.some((m) => m.t === 'cursors'), false, 'no own-cursor echo');

    // leave
    b.close();
    await waitFor(a.messages, (m) => m.t === 'leave' && m.id === joinA.player.id);
    assert.ok(a.messages.some((m) => m.t === 'system' && m.text === 'Bob left'));
    assert.equal(s.room.count, 2);
  } finally {
    await shutdown(s);
  }
});

test('room full rejects with error', async () => {
  const s = await makeRoom({ maxPlayers: 1 });
  try {
    const a = await join(s, 'Ann');
    await waitFor(a.messages, (m) => m.t === 'welcome');

    const b = connect(s, 'Bob');
    const err = await waitFor(b.messages, (m) => m.t === 'error');
    assert.equal(err.message, 'Room is full.');
  } finally {
    await shutdown(s);
  }
});

test('invalid hello is rejected with an error', async () => {
  const s = await makeRoom();
  try {
    const a = connect(s, '   ');
    const err = await waitFor(a.messages, (m) => m.t === 'error');
    assert.equal(err.message, 'Invalid name.');
  } finally {
    await shutdown(s);
  }
});

test('chat rate limit: 5 per 10s, excess dropped with warn', async () => {
  const s = await makeRoom();
  try {
    const a = await join(s, 'Ann');
    const b = await join(s, 'Bob');
    await waitFor(b.messages, (m) => m.t === 'welcome');

    for (let i = 0; i < 7; i++) {
      send(b, { t: 'chat', text: 'm' + i });
    }
    await waitFor(a.messages, (m) => m.t === 'chat' && m.text === 'm4');
    assert.equal(a.messages.filter((m) => m.t === 'chat').length, 5);
    const warn = await waitFor(b.messages, (m) => m.t === 'warn');
    assert.ok(warn.message);
  } finally {
    await shutdown(s);
  }
});

test('pings broadcast covers every player, dead peers are evicted', async () => {
  let failBob = false;
  let bobPeerId = null;
  const s = await makeRoom({
    pingPeer: async (peerId) => {
      if (failBob && peerId === bobPeerId) throw new Error('dead');
      return 5;
    },
  });
  try {
    const a = await join(s, 'Ann');
    const wA = await waitFor(a.messages, (m) => m.t === 'welcome');

    const b = await join(s, 'Bob');
    bobPeerId = b.peerId;
    const joinA = await waitFor(a.messages, (m) => m.t === 'join' && m.player.name === 'Bob');

    await s.core.tick();
    const pingsA = await waitFor(
      a.messages,
      (m) => m.t === 'pings' && Number.isFinite(m.pings[wA.you]) && Number.isFinite(m.pings[joinA.player.id]),
    );
    assert.ok(pingsA.pings[wA.you] >= 0);
    assert.ok(pingsA.pings[joinA.player.id] >= 0);
    const ids = new Set(wA.players.map((p) => p.id));
    ids.add(joinA.player.id);
    for (const id of ids) assert.ok(Object.hasOwn(pingsA.pings, id));

    // Three consecutive failed pings evict the player (leave broadcast etc.)
    failBob = true;
    await s.core.tick();
    await s.core.tick();
    await s.core.tick();
    await waitFor(a.messages, (m) => m.t === 'leave' && m.id === joinA.player.id);
    assert.ok(a.messages.some((m) => m.t === 'system' && m.text === 'Bob left'));
    assert.equal(s.room.count, 1);
  } finally {
    await shutdown(s);
  }
});

test('rename and color change broadcast updates; taken color rejected', async () => {
  const s = await makeRoom();
  try {
    const a = await join(s, 'Ann');
    const wA = await waitFor(a.messages, (m) => m.t === 'welcome');

    const b = await join(s, 'Bob');
    await waitFor(b.messages, (m) => m.t === 'welcome');

    // rename: everyone incl. sender gets update with sanitized name
    send(a, { t: 'rename', name: '  Annie  ' });
    const updA = await waitFor(a.messages, (m) => m.t === 'update');
    assert.equal(updA.player.id, wA.you);
    assert.equal(updA.player.name, 'Annie');
    await waitFor(b.messages, (m) => m.t === 'update' && m.player.name === 'Annie');

    // invalid rename ignored (no update)
    const before = a.messages.length;
    send(a, { t: 'rename', name: '   ' });
    assert.equal(a.messages.length, before);

    // color: valid unused color applies (free = not held by Ann or Bob)
    const usedColors = new Set([...wA.players.map((p) => p.color), ...b.messages.find((m) => m.t === 'welcome').players.map((p) => p.color)]);
    const free = PLAYER_PALETTE.find((c) => !usedColors.has(c));
    send(a, { t: 'color', color: free });
    const updC = await waitFor(a.messages, (m) => m.t === 'update' && m.player.color === free);
    assert.equal(updC.player.id, wA.you);

    // color: taken color → warn, no update
    await waitFor(b.messages, (m) => m.t === 'update' && m.player.color === free);
    const bUpdatesBefore = b.messages.filter((m) => m.t === 'update').length;
    send(b, { t: 'color', color: free });
    const warn = await waitFor(b.messages, (m) => m.t === 'warn');
    assert.match(warn.message, /taken/i);
    assert.equal(b.messages.filter((m) => m.t === 'update').length, bUpdatesBefore);

    // color: custom #rrggbb hex applies (visibility-checked by the host)
    send(a, { t: 'color', color: '#20B2AA' });
    await waitFor(a.messages, (m) => m.t === 'update' && m.player.color === '#20b2aa');

    // color: illegal custom colors refused (near-black, near-white, garbage)
    const aUpdatesBefore = a.messages.filter((m) => m.t === 'update').length;
    for (const bad of ['#000000', '#ffffff', '#0a0a0a', '#fafafa', '#20b2', 'red']) {
      send(a, { t: 'color', color: bad });
    }
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(a.messages.filter((m) => m.t === 'update').length, aUpdatesBefore, 'no update for illegal colors');
  } finally {
    await shutdown(s);
  }
});

test('cursor rate limit: 40/s bucket', async () => {
  const s = await makeRoom();
  try {
    const a = await join(s, 'Ann');
    const b = await join(s, 'Bob');
    await waitFor(b.messages, (m) => m.t === 'welcome');

    for (let i = 0; i < 50; i++) {
      send(a, { t: 'cursor', x: i / 50, y: 0.5 });
    }
    await waitFor(b.messages, (m) => m.t === 'cursors');
    const relayed = b.messages.filter((m) => m.t === 'cursors').length;
    assert.equal(relayed, 40);
  } finally {
    await shutdown(s);
  }
});
