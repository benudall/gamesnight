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
let selfId = null;

const cursors = new CursorLayer($('cursor-layer'));
attachCursorSender(board, (msg) => net.send(msg));

const chat = new ChatUi({
  logEl: $('chat-log'),
  formEl: $('chat-form'),
  inputEl: $('chat-input'),
  colorOf: (id) => players.get(id)?.color,
  onSend: (text) => net.send({ t: 'chat', text }),
});

const net = new Net({ onMessage, onStatus });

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
  } else {
    const parsed = decodeInvite(raw);
    if (!parsed) {
      joinError("That invite code doesn't look right.");
      return;
    }
    url = deriveUrl(parsed.ip, parsed.port);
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
  selfId = null;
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
    name.textContent = p.name + (p.id === selfId ? ' (you)' : '');
    li.append(dot, name);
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
