// Chat UI: plain-text rendering (textContent only — never innerHTML for remote data).

export class ChatUi {
  constructor({ logEl, formEl, inputEl, colorOf, onSend }) {
    this.log = logEl;
    this.input = inputEl;
    this.sendBtn = formEl.querySelector('button');
    this.colorOf = colorOf;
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
    this.log.textContent = '';
    for (const e of entries) this.append(e);
  }

  clear() {
    this.log.textContent = '';
  }

  append(entry) {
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
      name.textContent = entry.name;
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
    if (nearBottom) this.log.scrollTop = this.log.scrollHeight;
  }

  setEnabled(on) {
    this.input.disabled = !on;
    this.sendBtn.disabled = !on;
  }
}
