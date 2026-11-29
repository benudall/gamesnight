// Shared helpers for game modules (server side). Keep game-specific logic in
// the game's own file; only genuinely reusable pieces go here.

// Normalize a secret word/phrase: uppercase A-Z, spaces, hyphens, apostrophes.
// Collapses whitespace, strips everything else. Returns null unless the result
// is 2–24 chars with at least two letters.
export function sanitizeSecretWord(raw) {
  if (typeof raw !== 'string') return null;
  const word = raw
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .toUpperCase()
    .replace(/[^A-Z '\-]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (word.length < 2 || word.length > 24) return null;
  if ((word.match(/[A-Z]/g) || []).length < 2) return null;
  return word;
}

export function pickRandom(arr) {
  return arr[Math.floor(Math.random() * arr.length)];
}
