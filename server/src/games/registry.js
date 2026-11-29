// Server-side game registry: id -> module. Add a game by creating a file that
// exports `meta` ({ id, name, desc, minPlayers, maxPlayers }) and `create(ctx)`,
// then listing it here. gameMetas() feeds the client's lobby menu.
import * as hangman from './hangman.js';
import * as blackjack from './blackjack.js';
import * as poker from './poker.js';

const modules = [hangman, blackjack, poker];

export const GAMES = new Map(modules.map((m) => [m.meta.id, m]));

export function gameMetas() {
  return modules.map((m) => ({ ...m.meta }));
}
