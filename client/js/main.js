import { decodeInvite, deriveUrl, formatCodeInput } from './invite.js';
import { Net } from './net.js';
import { CursorLayer, attachCursorSender } from './cursors.js';
import { ChatUi } from './chat.js';

const $ = (id) => document.getElementById(id);

const joinScreen = $('join-screen');
const gameScreen = $('game-screen');
const nameInput = $('name-input');
const codeInput = $('code-input');
const joinStatus = $('join-status');
const connDot = $('conn-dot');
const connText = $('conn-text');
const playersList = $('players-list');
const playerCount = $('player-count');
const board = $('board');

const players = new Map(); // id -> { id, name, color }
const pings = new Map(); // id -> measured RTT in ms (from server 'pings' broadcasts)
let selfId = null;
let roomCode = '';

// Duplicated from server/src/room.js on purpose (no build step). Keep in sync.
const PALETTE = [
  '#e63946', '#f77f00', '#ffd166', '#06d6a0', '#118ab2', '#3a86ff',
  '#9b5de5', '#f15bb5', '#8d6e63', '#64748b', '#00bbf9', '#2b9348',
];

const cursors = new CursorLayer($('cursor-layer'));
attachCursorSender(board, (msg) => net.send(msg), cursors);

const chat = new ChatUi({
  logEl: $('chat-log'),
  formEl: $('chat-form'),
  inputEl: $('chat-input'),
  nameOf: (id) => players.get(id)?.name,
  colorOf: (id) => players.get(id)?.color,
  onSend: (text) => net.send({ t: 'chat', text }),
});

const net = new Net({ onMessage, onStatus });

// ---------- settings popover ----------

const settingsBtn = $('settings-btn');
const settingsPop = $('settings-pop');
const settingsCode = $('settings-code');
const settingsName = $('settings-name');
const settingsColors = $('settings-colors');

function settingsOpen() {
  return !settingsPop.classList.contains('hidden');
}

function setSettingsOpen(open) {
  settingsPop.classList.toggle('hidden', !open);
  settingsBtn.setAttribute('aria-expanded', String(open));
  if (open) renderSettings();
}

function renderSettings() {
  settingsCode.value = roomCode || '—';
  const me = players.get(selfId);
  settingsName.value = me ? me.name : '';
  renderColorSwatches();
}

function renderColorSwatches() {
  const me = players.get(selfId);
  const taken = new Set();
  for (const p of players.values()) {
    if (p.id !== selfId) taken.add(p.color);
  }
  settingsColors.textContent = '';
  for (const color of PALETTE) {
    const swatch = document.createElement('button');
    swatch.type = 'button';
    swatch.className = 'swatch' + (me && me.color === color ? ' selected' : '');
    swatch.style.background = color;
    swatch.disabled = taken.has(color);
    swatch.title = taken.has(color) ? 'Taken' : 'Use this color';
    swatch.setAttribute('aria-label', 'Player color ' + color);
    swatch.addEventListener('click', () => {
      if (me && me.color !== color) net.send({ t: 'color', color });
    });
    settingsColors.appendChild(swatch);
  }
}

settingsBtn.addEventListener('click', () => {
  setSettingsOpen(!settingsOpen());
});

document.addEventListener('click', (e) => {
  if (!settingsOpen()) return;
  if (settingsPop.contains(e.target) || settingsBtn.contains(e.target)) return;
  setSettingsOpen(false);
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && settingsOpen()) setSettingsOpen(false);
});

function saveName() {
  const name = settingsName.value.trim().slice(0, 16);
  if (!name) {
    toast('Enter a name.');
    return;
  }
  net.send({ t: 'rename', name });
  setSettingsOpen(false);
}

$('settings-name-save').addEventListener('click', saveName);
settingsName.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    saveName();
  }
});

$('leave-btn').addEventListener('click', () => {
  setSettingsOpen(false);
  net.close();
  resetSession();
  showJoin('');
});

// ---------- join flow ----------

$('join-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const name = nameInput.value.trim().slice(0, 16);
  if (!name) {
    joinError('Enter a name.');
    return;
  }
  const raw = codeInput.value.trim();

  // Power-user escape hatch: a full wss:// URL connects directly.
  // The decoded invite-code address (which contains the host's IP) is never
  // displayed — it is only used to connect.
  let url;
  if (/^wss?:\/\//i.test(raw)) {
    url = raw;
    roomCode = '';
  } else {
    const parsed = decodeInvite(raw);
    if (!parsed) {
      joinError("That invite code doesn't look right.");
      return;
    }
    url = deriveUrl(parsed.ip, parsed.port);
    roomCode = formatCodeInput(raw);
  }

  resetSession();
  showGame();
  net.connect(url, name);
});

codeInput.addEventListener('input', () => {
  codeInput.value = formatCodeInput(codeInput.value);
});

$('leave-btn').addEventListener('click', () => {
  net.close();
  resetSession();
  showJoin('');
});

function joinError(message) {
  joinStatus.textContent = message;
  joinStatus.classList.add('error');
}

function showJoin(message) {
  gameScreen.classList.add('hidden');
  joinScreen.classList.remove('hidden');
  joinStatus.textContent = message || '';
  joinStatus.classList.toggle('error', Boolean(message));
}

function showGame() {
  joinScreen.classList.add('hidden');
  gameScreen.classList.remove('hidden');
}

function resetSession() {
  players.clear();
  pings.clear();
  selfId = null;
  setSettingsOpen(false);
  renderRoster();
  cursors.clear();
  chat.clear();
}

// ---------- server messages ----------

function onMessage(msg) {
  switch (msg.t) {
    case 'welcome': {
      selfId = msg.you;
      players.clear();
      for (const p of msg.players) players.set(p.id, p);
      renderRoster();
      cursors.clear();
      const me = players.get(selfId);
      if (me) cursors.setSelf(me.id, me.name, me.color);
      for (const p of msg.players) {
        if (p.id !== selfId) cursors.ensure(p.id, p.name, p.color);
      }
      chat.reset(msg.chat);
      break;
    }
    case 'join': {
      players.set(msg.player.id, msg.player);
      renderRoster();
      if (msg.player.id !== selfId) cursors.ensure(msg.player.id, msg.player.name, msg.player.color);
      break; // server sends a separate `system` message for the chat log
    }
    case 'leave': {
      const p = players.get(msg.id);
      if (!p) break;
      players.delete(msg.id);
      renderRoster();
      cursors.remove(msg.id);
      break; // server sends a separate `system` message for the chat log
    }
    case 'update': {
      const p = msg.player;
      if (!p || !players.has(p.id)) break; // stale update
      players.set(p.id, p);
      renderRoster();
      cursors.update(p.id, p.name, p.color);
      chat.refresh(); // past messages show the player's new name/color
      if (settingsOpen()) renderColorSwatches();
      break;
    }
    case 'pings': {
      for (const [id, ms] of Object.entries(msg.pings || {})) pings.set(id, ms);
      renderRoster();
      break;
    }
    case 'cursors':
      cursors.applyMoves(msg.moves);
      break;
    case 'chat':
      chat.append(msg);
      break;
    case 'system':
      chat.append({ system: true, text: msg.text });
      break;
    case 'warn':
      toast(msg.message);
      break;
    case 'error':
      net.close();
      resetSession();
      showJoin(msg.message || 'Disconnected.');
      break;
    default:
      break;
  }
}

// ---------- status & misc UI ----------

function onStatus(state, delay) {
  if (state === 'failed') {
    showJoin("Could not connect. Check the invite code and that the host's server is running. " +
      "Hosting on this machine? Use the LOCAL code from the server console.");
    return;
  }
  const label = {
    connecting: 'Connecting…',
    connected: 'Connected',
    reconnecting: delay ? `Reconnecting in ${Math.round(delay / 1000)}s…` : 'Reconnecting…',
    closed: 'Disconnected',
  }[state] || '';
  connText.textContent = label;
  connDot.className = 'dot ' + ({ connecting: 'warn', reconnecting: 'warn', connected: 'ok', closed: 'bad' }[state] || '');
  chat.setEnabled(state === 'connected');
}

function renderRoster() {
  playersList.textContent = '';
  for (const p of players.values()) {
    const li = document.createElement('li');
    const dot = document.createElement('span');
    dot.className = 'player-dot';
    dot.style.background = p.color;
    const name = document.createElement('span');
    name.className = 'player-name';
    name.textContent = p.name + (p.id === selfId ? ' (you)' : '');
    const ping = document.createElement('span');
    ping.className = 'player-ping';
    const rtt = pings.get(p.id);
    ping.textContent = Number.isFinite(rtt) ? `${rtt} ms` : '—';
    ping.title = 'Ping';
    li.append(dot, name, ping);
    playersList.appendChild(li);
  }
  playerCount.textContent = players.size ? `(${players.size})` : '';
}

let toastTimer = null;
function toast(text) {
  const el = $('toast');
  el.textContent = text;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2500);
}
