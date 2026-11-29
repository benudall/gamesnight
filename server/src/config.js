// Server configuration.
// Precedence: built-in defaults < server/config.json < env vars < CLI flags.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ipToBytes } from './invite.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CONFIG_FILE = path.join(__dirname, '..', 'config.json');

function intVal(v, def) {
  const n = parseInt(v, 10);
  return Number.isFinite(n) && n > 0 ? n : def;
}

export function loadConfig(env = process.env, configFile = CONFIG_FILE) {
  let file = {};
  try {
    file = JSON.parse(fs.readFileSync(configFile, 'utf8'));
  } catch {
    // missing or invalid config.json → defaults / env only
  }

  const cfg = {
    // Port the server listens on locally.
    port: intVal(file.port, 8080),
    // Port that goes into invite codes: the EXTERNAL forwarded port
    // (e.g. 443 when Caddy terminates TLS). Falls back to `port`.
    publicPort: intVal(file.publicPort, 0),
    // Public IP for invite-code printing. Empty = auto-detect.
    publicIp: typeof file.publicIp === 'string' ? file.publicIp.trim() : '',
    maxPlayers: intVal(file.maxPlayers, 12),
    chatHistoryLimit: 50,
    maxFrameBytes: 1024,
    pingIntervalMs: 30000,
    pingBroadcastMs: 5000,
    helloTimeoutMs: 5000,
    serveClient: file.serveClient === true,
    allowedOrigin: typeof file.allowedOrigin === 'string' ? file.allowedOrigin.trim() : '',
  };

  // Env overrides.
  cfg.port = intVal(env.PORT, cfg.port);
  cfg.publicPort = intVal(env.PUBLIC_PORT, cfg.publicPort);
  cfg.publicIp = env.PUBLIC_IP || cfg.publicIp;
  cfg.maxPlayers = intVal(env.MAX_PLAYERS, cfg.maxPlayers);
  cfg.pingIntervalMs = intVal(env.PING_INTERVAL_MS, cfg.pingIntervalMs);
  cfg.pingBroadcastMs = intVal(env.PING_BROADCAST_MS, cfg.pingBroadcastMs);
  cfg.helloTimeoutMs = intVal(env.HELLO_TIMEOUT_MS, cfg.helloTimeoutMs);
  if (env.SERVE_CLIENT === '1') cfg.serveClient = true;

  // Origin allowlist: comma-separated list of exact origins (scheme + host + port)
  // that WebSocket clients may connect from. Empty = allow any.
  cfg.allowedOrigins = String(env.ALLOWED_ORIGIN || cfg.allowedOrigin || '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

  // A bogus publicIp (e.g. "0.0.0.0" meaning "auto" to some people, or a typo)
  // must never leak into invite codes — fall back to auto-detection.
  if (cfg.publicIp === '0.0.0.0') cfg.publicIp = '';
  if (cfg.publicIp) {
    try {
      ipToBytes(cfg.publicIp);
    } catch {
      cfg.publicIp = '';
    }
  }

  return cfg;
}

// The port that belongs in invite codes (external port when behind a TLS proxy).
export function codePort(cfg) {
  return cfg.publicPort || cfg.port;
}

export const config = loadConfig();
