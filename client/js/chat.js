// Chat UI: plain-text rendering (textContent only — never innerHTML for remote data).

export class ChatUi {
  constructor({ logEl, formEl, inputEl, nameOf, colorOf, onSend }) {
    this.log = logEl;
    this.input = inputEl;
    this.sendBtn = formEl.querySelector('button');
    this.nameOf = nameOf || (() => null);
    this.colorOf = colorOf;
    this.entries = []; // chat history in render order, re-rendered on profile updates
    formEl.addEventListener('submit', (e) => {
      e.preventDefault();
      const text = inputEl.value.trim();
      if (!text) return;
      onSend(text);
      inputEl.value = '';
      inputEl.focus();
    });
  }

  reset(entries) {
    this.entries = [];
    this.log.textContent = '';
    for (const e of entries) this.append(e);
  }

  clear() {
    this.entries = [];
    this.log.textContent = '';
  }

  // Re-render all rows so renamed/recolored players update their past messages.
  refresh() {
    const atBottom = this.log.scrollHeight - this.log.scrollTop - this.log.clientHeight < 48;
    const scrollTop = this.log.scrollTop;
    this.log.textContent = '';
    for (const e of this.entries) this.renderRow(e, { keepScroll: true });
    if (atBottom) this.log.scrollTop = this.log.scrollHeight;
    else this.log.scrollTop = scrollTop;
  }

  append(entry) {
    this.entries.push(entry);
    this.renderRow(entry);
  }

  renderRow(entry, { keepScroll = false } = {}) {
    const nearBottom = this.log.scrollHeight - this.log.scrollTop - this.log.clientHeight < 48;
    const row = document.createElement('div');
    if (entry.system) {
      row.className = 'msg system';
      row.textContent = entry.text;
    } else {
      row.className = 'msg';
      const head = document.createElement('div');
      head.className = 'msg-head';
      const name = document.createElement('span');
      name.className = 'msg-name';
      // Prefer the player's current name; fall back to the snapshot for players who left.
      name.textContent = this.nameOf(entry.id) || entry.name;
      name.style.color = this.colorOf(entry.id) || '#9aa4b2';
      const time = document.createElement('span');
      time.className = 'msg-time';
      time.textContent = new Date(entry.ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      head.append(name, time);
      const body = document.createElement('div');
      body.className = 'msg-text';
      body.textContent = entry.text;
      row.append(head, body);
    }
    this.log.appendChild(row);
    if (!keepScroll && nearBottom) this.log.scrollTop = this.log.scrollHeight;
  }

  setEnabled(on) {
    this.input.disabled = !on;
    this.sendBtn.disabled = !on;
  }
}
