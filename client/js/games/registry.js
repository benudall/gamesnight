// Client-side game UI registry: game id -> UI class. Must stay in sync with
// server/src/games/registry.js, which is the source of truth for the lobby list.
import { HangmanUi } from './hangman.js';
import { BlackjackUi } from './blackjack.js';
import { PokerUi } from './poker.js';
import { GoFishUi } from './gofish.js';
import { BomberUi } from './bomber.js';

export const GAME_UIS = {
  hangman: HangmanUi,
  blackjack: BlackjackUi,
  poker: PokerUi,
  gofish: GoFishUi,
  bomber: BomberUi,
};
