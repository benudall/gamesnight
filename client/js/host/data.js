// Game data (dictionary, drawing word packs) for the host's browser.
//
// Loaded once at host start, before the room opens. In the browser the files
// are fetched relative to this module (GitHub Pages serves client/data/);
// under Node (unit tests) fetch() can't read file:// URLs, so we fall back to
// fs — that keeps the game modules themselves environment-agnostic.

let dictionary = null;
let drawWords = null;

const EMPTY = new Set();

export async function loadAll() {
  if (dictionary && drawWords) return;
  const [dictText, wordsJson] = await Promise.all([
    readData('dictionary.txt'),
    readData('draw-words.json'),
  ]);
  dictionary = new Set(
    dictText.split('\n').map((line) => line.trim()).filter(Boolean),
  );
  drawWords = JSON.parse(wordsJson).filter(
    (w) => typeof w === 'string' && /^[A-Za-z][A-Za-z .&'-]{1,31}$/.test(w),
  );
}

// Set accessors used by game modules — empty collections until loadAll()
// resolves, so a game that somehow starts early fails closed instead of
// throwing (the host boot always awaits loadAll() first anyway).
export function dictionarySet() {
  return dictionary ?? EMPTY;
}

export function drawWordList() {
  return drawWords ?? [];
}

async function readData(name) {
  const url = new URL(`../../data/${name}`, import.meta.url);
  try {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.text();
  } catch (err) {
    // Browser fetch failed (e.g. opened via file://) or we're under Node —
    // try the filesystem before giving up.
    try {
      const { readFileSync } = await import('node:fs');
      return readFileSync(url, 'utf8');
    } catch {
      throw new Error(`Could not load game data "${name}": ${err.message}`);
    }
  }
}
