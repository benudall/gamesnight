// Reusable building blocks for game UIs (client side). Rendering is strictly
// textContent/DOM APIs — remote strings never touch innerHTML.

// Tiny DOM helper: el('div', 'cls', 'text')
export function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}

// A–Z keyboard grid. usedCorrect/usedWrong: Sets for coloring; disabled turns
// every key off (e.g. not your turn). onPick(letter) fires on click.
export function letterGrid({ usedCorrect = new Set(), usedWrong = new Set(), disabled = false, onPick }) {
  const grid = el('div', 'letter-grid');
  grid.setAttribute('aria-label', 'Letter keyboard');
  for (let i = 0; i < 26; i++) {
    const letter = String.fromCharCode(65 + i);
    const btn = el('button', 'key', letter);
    btn.type = 'button';
    if (usedCorrect.has(letter)) btn.classList.add('hit');
    else if (usedWrong.has(letter)) btn.classList.add('miss');
    btn.disabled = disabled || usedCorrect.has(letter) || usedWrong.has(letter);
    btn.addEventListener('click', () => onPick(letter));
    grid.appendChild(btn);
  }
  return grid;
}

// Big word display: '_' → blank tiles, spaces → gaps.
export function wordDisplay(masked) {
  const wrap = el('div', 'word-display');
  for (const ch of masked) {
    if (ch === ' ') wrap.appendChild(el('span', 'word-gap'));
    else wrap.appendChild(el('span', ch === '_' ? 'tile blank' : 'tile', ch));
  }
  return wrap;
}

// Row of small colored dots, one per player id (votes, turn orders, ...).
export function pipsRow(ids, { colorOf, nameOf }) {
  const row = el('div', 'game-card-pips');
  for (const id of ids) {
    const pip = el('span', 'pip');
    pip.style.background = (colorOf && colorOf(id)) || '#5b6474';
    pip.title = (nameOf && nameOf(id)) || 'Player';
    row.appendChild(pip);
  }
  return row;
}

// Keep only the characters a secret word may contain, uppercased, capped.
export function filterWordInput(value, max = 24) {
  return value.toUpperCase().replace(/[^A-Z '\-]/g, '').slice(0, max);
}
