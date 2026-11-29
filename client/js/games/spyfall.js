// Spyfall client UI. Renders the per-player view sent by the server — the
// location only ever reaches crew members, the spy list only the final reveal.
// Questions happen in the room chat; the board shows the role card, the ask
// rotation, the vote and the caught-spy's last-chance guess.
import { el, pipsRow, selectControl, settingsScreen, TableUi } from './shared.js';

export class SpyfallUi extends TableUi {
  build(state) {
    switch (state.phase) {
      case 'settings': return this.buildSettings(state);
      case 'vote': return this.buildVote(state);
      case 'spyGuess': return this.buildSpyGuess(state);
      case 'over': return this.buildOver(state);
      default: return this.buildPlay(state);
    }
  }

  // ---------- settings phase ----------

  buildSettings(state) {
    const s = state.settings;
    const send = (key) => (value) => this.api.send('setSettings', { settings: { [key]: value } });
    const rows = [
      { label: 'Round timer', control: selectControl([
        { v: 0, label: 'Off' }, { v: 5, label: '5 minutes' },
        { v: 8, label: '8 minutes' }, { v: 10, label: '10 minutes' },
      ], s.roundMinutes, send('roundMinutes')) },
      { label: 'Spies', control: selectControl([
        { v: 1, label: '1 spy' }, { v: 2, label: '2 spies (big groups)' },
      ], s.spyCount, send('spyCount')) },
      { label: 'Question timer', control: selectControl([
        { v: 0, label: 'Off — free discussion' }, { v: 20, label: '20 seconds each' },
        { v: 30, label: '30 seconds each' }, { v: 45, label: '45 seconds each' },
        { v: 60, label: '60 seconds each' },
      ], s.askSeconds, send('askSeconds')) },
    ];
    return settingsScreen({
      title: '🤫 Spyfall — table settings',
      subtitle: 'Everyone gets the same location card except the spy. Questions happen in the room chat.',
      rows,
      ready: {
        ids: Object.keys(state.ready || {}),
        players: state.players,
        amReady: !!state.ready[this.api.me],
        onToggle: () => this.api.send('ready'),
        lookups: this.lookups(),
      },
    });
  }

  // ---------- play phase ----------

  buildPlay(state) {
    const box = el('div', 'tbl table spyfall');
    const head = el('div', 'tbl-head');
    head.appendChild(el('h2', 'tbl-title', '🤫 Spyfall'));
    head.appendChild(this.timerNode(state));
    box.appendChild(head);

    box.appendChild(this.roleCard(state));

    if (state.role === 'spectator') {
      box.appendChild(el('p', 'tbl-note', 'Spectating — you join the next round.'));
      return box;
    }
    const turnLine = el('p', 'tbl-note' + (state.isTurn ? ' turn-note' : ''));
    if (state.isTurn) turnLine.textContent = 'Your turn to ask a question — pick someone in chat!';
    else if (state.turn) turnLine.textContent = `${this.api.nameOf(state.turn) || 'Someone'} is asking a question…`;
    else turnLine.textContent = 'Take turns asking each other questions in the chat.';
    box.appendChild(turnLine);

    if (state.role === 'spy') {
      box.appendChild(el('p', 'sf-tip', 'Blend in: ask questions that would make sense almost anywhere — and listen hard.'));
    }
    const actions = el('div', 'tbl-actions');
    const accuse = el('button', 'tbl-act-alt', '🔔 Call the vote');
    accuse.type = 'button';
    accuse.addEventListener('click', () => this.api.send('accuse'));
    actions.appendChild(accuse);
    box.appendChild(actions);
    box.appendChild(el('p', 'sf-hint',
      "Sure you've spotted the spy? Call the vote — everyone picks a suspect. Most votes wins; a tie lets the spy escape."));
    return box;
  }

  roleCard(state) {
    if (state.role === 'spectator') {
      const card = el('div', 'sf-card');
      card.appendChild(el('div', 'sf-card-role', 'Spectator'));
      card.appendChild(el('p', 'sf-card-sub', 'You joined mid-round — next game you get a role.'));
      return card;
    }
    if (state.role === 'spy') {
      const card = el('div', 'sf-card spy');
      card.appendChild(el('div', 'sf-card-role', 'YOU ARE THE SPY'));
      card.appendChild(el('p', 'sf-card-sub',
        'You do NOT know the location. Figure it out from the questions — and muddle through when it is your turn.'));
      return card;
    }
    const card = el('div', 'sf-card crew');
    card.appendChild(el('div', 'sf-card-kicker', 'The location is'));
    card.appendChild(el('div', 'sf-card-location', state.location));
    const roles = el('div', 'sf-roles');
    for (const r of state.roles || []) roles.appendChild(el('span', 'sf-role', r));
    card.appendChild(roles);
    card.appendChild(el('p', 'sf-card-sub',
      'Ask each other questions about this place — the spy is listening and does not know where you are.'));
    return card;
  }

  // ---------- vote phase ----------

  buildVote(state) {
    const box = el('div', 'tbl table spyfall');
    const head = el('div', 'tbl-head');
    head.appendChild(el('h2', 'tbl-title', 'Who is the spy?'));
    head.appendChild(this.timerNode(state));
    box.appendChild(head);

    if (state.role === 'spectator') {
      box.appendChild(el('p', 'tbl-note', 'A vote is running — spectators watch.'));
      return box;
    }
    const lookups = this.lookups();
    const grid = el('div', 'sf-suspects');
    for (const p of state.players || []) {
      if (p.id === this.api.me) continue;
      const btn = el('button', 'sf-suspect' + (state.myVote === p.id ? ' selected' : ''));
      btn.type = 'button';
      const dot = el('span', 'pip');
      dot.style.background = lookups.colorOf(p.id) || '#5b6474';
      btn.append(dot, el('span', 'tbl-name', lookups.nameOf(p.id) || p.name || '?'));
      btn.addEventListener('click', () => this.api.send('vote', { suspect: p.id }));
      grid.appendChild(btn);
    }
    box.appendChild(grid);
    box.appendChild(el('p', 'tbl-note', state.myVote
      ? 'Vote in — click another suspect to change it.'
      : 'Pick who you think the spy is.'));
    const wrap = el('div', 'sf-voted');
    wrap.appendChild(pipsRow(state.voted || [], lookups));
    const count = (state.players || []).length;
    wrap.appendChild(el('span', 'tbl-ready-status', `${(state.voted || []).length}/${count} voted`));
    box.appendChild(wrap);
    return box;
  }

  // ---------- spy guess phase ----------

  buildSpyGuess(state) {
    const box = el('div', 'tbl table spyfall');
    const caughtMe = state.accused === this.api.me;
    const head = el('div', 'tbl-head');
    head.appendChild(el('h2', 'tbl-title', caughtMe ? 'Caught! One guess…' : 'The spy has been caught!'));
    head.appendChild(this.timerNode(state));
    box.appendChild(head);

    if (caughtMe) {
      box.appendChild(el('p', 'tbl-note', 'Name the location and steal the win — or give up.'));
      const grid = el('div', 'sf-pack');
      for (const name of state.pack || []) {
        const btn = el('button', 'sf-suspect', name);
        btn.type = 'button';
        btn.addEventListener('click', () => this.api.send('spyGuess', { location: name }));
        grid.appendChild(btn);
      }
      box.appendChild(grid);
      const actions = el('div', 'tbl-actions');
      const give = el('button', 'tbl-act-alt', 'Give up');
      give.type = 'button';
      give.addEventListener('click', () => this.api.send('giveUp'));
      actions.appendChild(give);
      box.appendChild(actions);
    } else {
      box.appendChild(el('p', 'tbl-note',
        `${this.api.nameOf(state.accused) || 'The spy'} gets one guess at the location — a correct guess steals the win.`));
      box.appendChild(el('div', 'sf-waiting', '⏳'));
    }
    return box;
  }

  // ---------- over ----------

  buildOver(state) {
    const r = state.result || {};
    const box = el('div', 'tbl over spyfall');
    const title = el('h2', 'tbl-title ' + (r.spyWon ? 'lose' : 'win'));
    title.textContent = r.spyWon
      ? (r.spyCaught ? '💀 Caught — but the spy guessed it!' : '💀 The spy got away')
      : '🎉 The spy was caught!';
    box.appendChild(title);

    if (r.spyCaught) {
      const line = el('p', 'tbl-sub');
      line.textContent = r.spyWon
        ? `The spy nailed it — the location was indeed ${r.location}.`
        : r.spyGuess
          ? `The spy guessed “${r.spyGuess}” — wrong. The location was ${r.location}.`
          : `The spy gave up. The location was ${r.location}.`;
      box.appendChild(line);
    } else {
      box.appendChild(el('p', 'tbl-sub', 'The vote (or the clock) never found the spy.'));
    }

    const lookups = this.lookups();
    const loc = el('div', 'sf-reveal');
    loc.appendChild(el('div', 'sf-card-kicker', 'The location was'));
    loc.appendChild(el('div', 'sf-card-location', r.location));
    box.appendChild(loc);

    const spyRow = el('div', 'sf-reveal-row');
    spyRow.appendChild(el('span', 'sf-kicker', (r.spies || []).length === 2 ? 'The spies:' : 'The spy:'));
    spyRow.appendChild(pipsRow(r.spies || [], lookups));
    for (const id of r.spies || []) spyRow.appendChild(el('span', 'sf-reveal-name', lookups.nameOf(id) || '?'));
    box.appendChild(spyRow);

    const winRow = el('div', 'sf-reveal-row');
    winRow.appendChild(el('span', 'sf-kicker', r.spyWon ? 'Winners (spies):' : 'Winners (crew):'));
    winRow.appendChild(pipsRow(r.winners || [], lookups));
    box.appendChild(winRow);

    box.appendChild(el('p', 'hm-hint', 'Vote below on what happens next.'));
    return box;
  }
}
