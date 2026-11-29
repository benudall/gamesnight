// GamesNight server: one WebSocket room for shared cursors + chat.
// Run `npm start` (or `npm run dev` to also serve the client on http://localhost:PORT).

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { config, codePort } from './config.js';
import { Room, PALETTE } from './room.js';
import { GameManager } from './games/manager.js';
import { sanitizeName, sanitizeChat, sanitizeClientId, clampCoord, TokenBucket, SlidingWindow } from './protocol.js';
import { encodeInvite } from './invite.js';
import { detectPublicIp, lanIp } from './net-info.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLIENT_DIR = path.resolve(__dirname, '..', '..', 'client');

// --- CLI flags (cross-platform convenience; env vars still win for port via config) ---
for (const arg of process.argv.slice(2)) {
  if (arg === '--serve-client') config.serveClient = true;
  else if (arg.startsWith('--port=')) {
    const p = parseInt(arg.slice(7), 10);
    if (Number.isFinite(p) && p > 0) config.port = p;
  }
}

let logEnabled = true;
function log(msg) {
  if (logEnabled) console.log(`[gamesnight] ${msg}`);
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function serveStatic(req, res) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405).end();
    return;
  }
  let urlPath;
  try {
    urlPath = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  } catch {
    res.writeHead(400).end();
    return;
  }
  if (urlPath === '/') urlPath = '/index.html';
  const filePath = path.normalize(path.join(CLIENT_DIR, urlPath));
  if (filePath !== CLIENT_DIR && !filePath.startsWith(CLIENT_DIR + path.sep)) {
    res.writeHead(403).end();
    return;
  }
  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not found');
      return;
    }
    // ETag lets the browser revalidate (Cache-Control: no-cache) instead of
    // serving stale modules after a redeploy.
    const etag = `"${crypto.createHash('sha1').update(data).digest('hex').slice(0, 16)}"`;
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, { ETag: etag });
      res.end();
      return;
    }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream',
      // Dev server: tiny files, always serve fresh (no stale modules after edits).
      'Cache-Control': 'no-store',
      ETag: etag,
    });
    res.end(data);
  });
}

// Latest measured RTT per player id (ms), null when not yet measured.
function pingsSnapshot(room) {
  const pings = {};
  for (const p of room.players.values()) {
    pings[p.id] = Number.isFinite(p.ws.rtt) ? p.ws.rtt : null;
  }
  return pings;
}

export async function startServer(overrides = {}) {
  if (overrides.log === false) logEnabled = false;
  const cfg = { ...config, ...overrides };

  const room = new Room({ maxPlayers: cfg.maxPlayers, chatHistoryLimit: cfg.chatHistoryLimit });
  const games = new GameManager({ room });

  const server = http.createServer((req, res) => {
    if (req.url === '/healthz') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, players: room.count }));
      return;
    }
    if (cfg.serveClient) return serveStatic(req, res);
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('GamesNight WebSocket server. Start with --serve-client to serve the client here.');
  });

  const wss = new WebSocketServer({ server, maxPayload: cfg.maxFrameBytes });
  wss.on('error', () => {}); // don't crash on socket errors

  wss.on('connection', (ws, req) => {
    // Origin allowlist: browsers always send Origin on WebSocket handshakes; a
    // missing Origin means a non-browser client. When configured, both must match.
    if (cfg.allowedOrigins.length && !cfg.allowedOrigins.includes((req.headers.origin || '').toLowerCase())) {
      ws.close(1008, 'Origin not allowed');
      return;
    }

    ws.isAlive = true;
    ws.on('pong', () => {
      ws.isAlive = true;
      if (ws.pingSentAt) ws.rtt = Date.now() - ws.pingSentAt; // measured RTT for the ping display
    });
    ws.on('error', () => {});

    let player = null;
    const cursorBucket = new TokenBucket(40, 40, Date.now());
    const chatWindow = new SlidingWindow(5, 10_000);
    const profileWindow = new SlidingWindow(10, 10_000); // renames + color changes
    const gameBucket = new TokenBucket(15, 15, Date.now()); // in-game actions
    const helloTimer = setTimeout(() => {
      if (!player) ws.close(1008, 'Hello timeout');
    }, cfg.helloTimeoutMs);

    ws.on('message', (data) => {
      ws.isAlive = true;
      let msg;
      try {
        msg = JSON.parse(data.toString());
      } catch {
        return;
      }
      if (!msg || typeof msg !== 'object' || typeof msg.t !== 'string') return;

      // Before hello: nothing but a valid hello is accepted.
      if (!player) {
        if (msg.t !== 'hello') return;
        const name = sanitizeName(msg.name);
        if (!name) {
          ws.send(JSON.stringify({ t: 'error', message: 'Invalid name.' }));
          ws.close();
          return;
        }
        if (room.isFull()) {
          ws.send(JSON.stringify({ t: 'error', message: 'Room is full.' }));
          ws.close();
          return;
        }
        clearTimeout(helloTimer);
        player = room.add(name, ws, sanitizeClientId(msg.clientId));
        ws.send(JSON.stringify({ t: 'welcome', you: player.id, players: room.roster(), chat: room.chat }));
        ws.send(JSON.stringify({ t: 'pings', pings: pingsSnapshot(room) }));
        room.broadcast({ t: 'join', player: room.publicPlayer(player) }, { except: ws });
        room.broadcast({ t: 'system', text: `${player.name} joined` }, { except: ws });
        games.onPlayerJoined(player); // lobby state, or slot into a running game
        log(`join: ${player.name} (${player.id}) — ${room.count} online`);
        return;
      }

      switch (msg.t) {
        case 'cursor': {
          const x = clampCoord(msg.x);
          const y = clampCoord(msg.y);
          if (x === null || y === null) return;
          if (!cursorBucket.tryTake(Date.now())) return;
          room.broadcast({ t: 'cursors', moves: [{ id: player.id, x, y }] }, { except: ws });
          break;
        }
        case 'chat': {
          const text = sanitizeChat(msg.text);
          if (!text) return;
          if (!chatWindow.tryTake(Date.now())) {
            ws.send(JSON.stringify({ t: 'warn', message: 'Slow down a little.' }));
            return;
          }
          const entry = { id: player.id, name: player.name, text, ts: Date.now() };
          room.addChat(entry);
          room.broadcast({ t: 'chat', ...entry });
          break;
        }
        case 'rename': {
          if (!profileWindow.tryTake(Date.now())) return;
          const name = sanitizeName(msg.name);
          if (!name || name === player.name) return;
          player.name = name;
          room.broadcast({ t: 'update', player: room.publicPlayer(player) });
          log(`rename: ${player.id} → ${name}`);
          break;
        }
        case 'color': {
          if (!profileWindow.tryTake(Date.now())) return;
          const color = msg.color;
          if (typeof color !== 'string' || !PALETTE.includes(color)) return;
          const taken = [...room.players.values()].some((p) => p !== player && p.color === color);
          if (taken) {
            ws.send(JSON.stringify({ t: 'warn', message: 'That color is already taken.' }));
            return;
          }
          player.color = color;
          room.broadcast({ t: 'update', player: room.publicPlayer(player) });
          break;
        }
        case 'voteGame': {
          if (!profileWindow.tryTake(Date.now())) return;
          games.vote(player, msg.gameId);
          break;
        }
        case 'voteEnd': {
          if (!profileWindow.tryTake(Date.now())) return;
          games.voteEnd(player, msg.choice);
          break;
        }
        case 'voteQuit': {
          if (!profileWindow.tryTake(Date.now())) return;
          games.voteQuit(player);
          break;
        }
        case 'gameAction': {
          if (!gameBucket.tryTake(Date.now())) return;
          games.action(player, msg);
          break;
        }
        default:
          break; // unknown types ignored
      }
    });

    ws.on('close', () => {
      clearTimeout(helloTimer);
      if (!player) return;
      room.remove(player.id);
      room.broadcast({ t: 'leave', id: player.id });
      room.broadcast({ t: 'system', text: `${player.name} left` });
      games.onPlayerLeft(player);
      log(`leave: ${player.name} (${player.id}) — ${room.count} online`);
    });
  });

  // Heartbeat: drop dead connections. Pong RTT doubles as the ping stat.
  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (ws.isAlive === false) {
        ws.terminate();
        continue;
      }
      ws.isAlive = false;
      ws.pingSentAt = Date.now();
      ws.ping();
    }
  }, cfg.pingIntervalMs);

  // Periodic ping broadcast for the players-list latency display.
  const pingBroadcast = setInterval(() => {
    if (room.count === 0) return;
    room.broadcast({ t: 'pings', pings: pingsSnapshot(room) });
  }, cfg.pingBroadcastMs);
  wss.on('close', () => {
    clearInterval(heartbeat);
    clearInterval(pingBroadcast);
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(cfg.port, resolve);
  });

  return { server, wss, room, cfg };
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase();

if (isMain) {
  const { server } = await startServer();
  const port = server.address().port;
  console.log('');
  console.log('GamesNight server is up.');
  console.log(`  Listening on port ${port}.`);
  console.log('');

  const ip = await detectPublicIp(config.publicIp);
  const lan = lanIp();

  if (config.serveClient) {
    try {
      console.log(`  Invite code for LOCAL testing:  ${encodeInvite('127.0.0.1', port)}`);
      console.log(`    → open http://localhost:${port} and enter this code.`);
    } catch {
      // port already validated by the listen() call
    }
    if (lan && lan !== ip) {
      try {
        console.log(`  Invite code for your Wi-Fi/LAN (${lan}:${port}):  ${encodeInvite(lan, port)}`);
        console.log(`    → on the other device open http://${lan}:${port} and enter this code.`);
      } catch {
        // lanIp() returns a valid IPv4
      }
    }
  }

  const externalPort = codePort(config);
  if (ip) {
    try {
      console.log(`  Invite code for the INTERNET (${ip}:${externalPort}):  ${encodeInvite(ip, externalPort)}`);
      if (!config.publicPort) {
        console.log('    ^ Raw server port — works only over plain http. Players on GitHub Pages need the');
        console.log('      TLS setup in HOSTING.md, then set "publicPort" in server/config.json.');
      } else if (externalPort !== port) {
        console.log('    ^ Requires the TLS proxy (HOSTING.md) running and your router forwarding it.');
      }
    } catch (e) {
      console.log(`  Could not build invite code: ${e.message}`);
      console.log('  Fix publicIp in server/config.json or run: npm run code -- <public-ip> <port>');
    }
  } else {
    console.log('  Could not auto-detect public IP (offline?). Set publicIp in server/config.json or run:');
    console.log('      npm run code -- <public-ip> <port>');
  }
  console.log('');
}
