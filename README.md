# GamesNight

Multiplayer party-games platform (Jackbox / Codenames inspired).

**Current status: game framework + first game (Hangman).** Players vote on what to play in the lobby, then the winning game starts automatically. See [PLAN.md](PLAN.md).

- **Client** — static site on GitHub Pages: enter your name + the host's invite code, see everyone's cursor live, chat.
- **Server** — small Node WebSocket server run by the party host on their own machine. Star topology: all traffic goes through the host, no peer-to-peer.

```
Player A (browser, GitHub Pages) ──┐
Player B (browser, GitHub Pages) ──┼── wss://host ──> Host machine (Node WS server)
Player C (browser, GitHub Pages) ──┘
```

## Play

**Host**

1. Install Node.js 18+.
2. `cd server && npm install`
3. `npm start` — the server prints your **invite code**. Port and other settings live in `server/config.json` (copy `config.example.json`); see [Configuration](#configuration).
4. Friends on the same Wi-Fi: no port forwarding — see [HOSTING.md](HOSTING.md) §3. Internet friends need the TLS setup in [HOSTING.md](HOSTING.md) §4 (GitHub Pages is HTTPS, so `ws://` is blocked — the host needs a tiny Caddy reverse proxy).

**Players**

1. Open the site: `https://<user>.github.io/<repo>/`
2. Enter your name + the host's invite code. Done.

## Development

```bash
cd server
npm install
npm run dev          # starts server + serves the client at http://localhost:<port>
npm test             # unit + integration tests

# `npm run dev` prints a LOCAL invite code automatically (or: npm run code -- --local)
```

Open http://localhost:8080 in two windows, join with the local code, move your mouse, chat.

Or serve the client separately (e.g. `npx serve client`) and connect it to `ws://localhost:8080` — plain http pages are allowed to open `ws://`.

## Configuration

Copy `server/config.example.json` to `server/config.json` and edit. Precedence:
built-in defaults < `config.json` < env vars < CLI flags. `config.json` is gitignored.

| Key | Default | Meaning |
|---|---|---|
| `port` | `8080` | Port the server listens on locally |
| `publicPort` | *(falls back to `port`)* | Port embedded in invite codes — set to your **external** forwarded port (e.g. `443` behind Caddy) |
| `publicIp` | auto-detect | Your public IP for invite-code printing — must be a valid IPv4 or empty; `0.0.0.0` is treated as "auto" |
| `maxPlayers` | `12` | Room capacity |
| `serveClient` | `false` | Also serve the client over http (local play) |
| `allowedOrigin` | *(empty = any)* | Comma-separated exact origins that may connect (e.g. your GitHub Pages URL). Include your local/LAN client URLs too |

Privacy: the client never displays the IP decoded from an invite code — it only uses it to connect.

## Deploy the client (GitHub Pages)

The client deploys automatically via `.github/workflows/deploy.yml`:

1. Push to `main`.
2. Repo **Settings → Pages → Build and deployment → Source: GitHub Actions** (one time).
3. The site goes live at `https://<user>.github.io/<repo>/`.

## Games

The board starts in a **game-selection lobby**: every player votes for a game (click a card to vote, click again to take the vote back). When everyone has voted, the most-voted game starts.

**Hangman** — one player is the word master and picks a secret word; the others take turns guessing letters. A correct guess keeps your turn; 6 wrong guesses and the master wins. The secret word is only ever sent to the word master (and revealed to everyone when the round ends).

**Boggle** — everyone hunts words on the same shared 4×4 letter grid, rolled from the classic dice (Qu plays as one tile worth two letters). Click adjacent tiles to spell a word — no tile twice in one word — and submit it before the 3-minute clock runs out; you see your own words as you find them and everyone else as live word counts. Words are checked against a built-in word list (~370k English words, compiled from the Oxford 3000, Google's top-10k list and the dwyl english-words list — `server/src/data/dictionary.txt`); a submission that walks the grid but isn't a real word bounces back with a warning toast. Longer words score more (3–4 letters = 1, 5 = 2, 6 = 3, 7 = 5, 8+ = 11), and any word found by two or more players scores nothing for anyone — the reveal on the results screen shows every player's full list with the shared words struck out. The server validates that each submission really walks the grid (adjacency, tile reuse, length) and reads the word off the tiles itself — clients only ever send tile paths.

**Blackjack** — everyone plays their own hand against the dealer with chips. On launch a table-settings page lets any player configure starting chips, bet limits, decks, the dealer rule, the blackjack payout, round count and a per-turn timer; the first deal starts once everyone is ready. Bet, hit, stand, double and split (split aces get one card each); the dealer peeks for blackjack, and most chips after the final round wins. Late joiners slide in at the next round, AFK players auto-stand when their timer runs out, and the results screen votes on what's next.

**Texas Hold 'em** — proper no-limit-style hold 'em with chips. The same style of settings page configures starting chips, the small/big blind, blind escalation (blinds double every N hands), the hand limit (or play until one player remains) and the turn timer. Hole cards are private — each player's view contains only their own cards until a showdown reveals them. Rotating dealer button (heads-up: the button is the small blind), automatic blind posting, check/call/bet/raise with min-raise tracking, side pots for all-ins, odd chips to the first winner left of the button; the dealer button, SB/BB and ALL-IN badges render on each seat. Leaving mid-hand folds your cards; joiners seat up at the next hand. Bust and you're out — last stack standing (or the biggest after the final hand) wins.

**Go Fish** — the classic ask-and-draw game on the same card-table UI. The settings page picks the book size (four-of-a-kind classic or pairs for a quick game), the hand size and the turn timer. Hands are private — opponents show face-down stacks with a card count — while books and the ocean are public. On your turn pick a rank you hold and an opponent: a hit hands you every card of that rank and you go again; a miss means you go fish (catch the card you asked for and you go again too). Completed books lay down automatically; most books when every book is made (or the ocean runs dry and a full round of asks moves nothing) wins. Leavers' cards shuffle back into the ocean so every book stays completable; joiners spectate until the next game.

**Uno** — the classic shedding game on the same card-table UI, with a proper 108-card deck (numbers, Skips, Reverses, +2s, Wilds and Wild +4s). The settings page picks the draw rule (official draw-one or the house draw-until-playable), whether the UNO call is enforced and the turn timer. Match the top of the discard pile by color or symbol (+2 may land on another +2); Wilds open a color picker, Skips and +2s skip the next player (+2/+4 always deal exactly two/four cards — official rules have no stacking), a Reverse flips the direction (it acts as a Skip in a two-player duel) and a Wild +4 is only legal while you hold no card of the color in force. Hands are private — opponents are face-down stacks with counts, while the discard top, the active color after a Wild and the deck size are public. With the UNO call enforced, dropping to one card opens a short catch window: call UNO in time, or anyone can catch you for the official two-card penalty — the window closes harmlessly once the next player takes their turn. First to shed their whole hand wins; the rest are ranked by leftover cards, and leavers' cards shuffle back into the deck (a lone survivor takes the win).

**Bomber** — a real-time bomberman-style grid battle, and the first game that isn't turn-based: the server runs the whole simulation on a 100 ms tick and clients only send input (WASD to steer, spacebar to drop a bomb). Hard pillars never break, soft blocks hide bomb/blast/speed power-ups, bombs explode in a cross and chain-react, and sudden death walls start closing the arena in after two minutes — from that point on, surviving players can offer a mutual draw (everyone alive must agree) so a stand-off can't drag on forever. Late joiners spectate until the next round; last player standing wins.

**Grid Rush** — a real-time reflex free-for-all built on the shared-cursors feature: tiles light up on a 14×9 grid worth 1 point (3 for the rarer, shorter-lived gold tiles) and the first player to click a lit tile claims it before it decays — everyone's cursors stay visible over the board while they scramble. Same simulation style as Bomber (100 ms tick, clients only report clicks): claims land in server-received order, +1/+3 popups splash in the claimer's color, a live leaderboard and a 90-second clock run in the header, and most points when the clock runs out wins. Mid-round joiners spectate; a lone survivor takes the round.

**Spyfall** — social deduction, and the first game in a new **Social Deduction games** lobby group. Everyone is dealt the same location card (Casino, Subway, Space Station…) except the spy, who gets nothing. Take turns asking each other questions about the place in the room chat — an optional per-player question timer rotates the asker — and when someone is confident they've spotted the spy, they call the vote: every player picks a suspect, most votes wins, a tie lets the spy escape. A caught spy gets one last chance to name the location from the public pack and steal the win. The location card never reaches the spy's view, the spy list is revealed only on the results screen, and mid-round reconnects get their seat (and role) back. Settings cover the round timer, the spy count (1–2 for big groups) and the question timer.

**Mafia** — the classic social deduction game in the same lobby group. The town sleeps while the Mafia secretly pick a victim; the Doctor (optional) protects one player per night and the Detective (optional) secretly learns whether a suspect is Mafia. By day everyone debates in the room chat and votes to lynch a suspect — most votes wins, a tie lynches nobody. The town wins by hanging every Mafia; the Mafia win once they match the number of living townsfolk. Night choices happen in the game board (never in chat), the Mafia teammates list reaches only Mafia members, the Doctor's save and the Detective's findings stay private to their owners, and deaths are announced in the day log — with roles revealed on death if the table wants. Settings cover the Mafia count (auto by player count or 1–3), the Doctor and Detective, the night timer, the day discussion timer and role reveals. Leaving mid-game counts as a death; a fleeing Mafia hands the town the win.

**Imposter** — the third social deduction game. Every player is dealt a secret word — except the imposter, whose word is different. Easy mode deals a near-identical pair (Coffee/Tea, Crocodile/Alligator, ~290 curated pairs bundled in the server); medium deals any two words of one category, hard any two words of the whole pack. Which side of the deal the crew gets is randomized each round. Everyone submits ONE word clue for their own word; clues stay hidden until all are in (or the clue timer ends), then come out either all at once or one at a time (anyone can reveal the next early, otherwise a short timer auto-reveals). Discuss in the room chat, call the vote, and pick the imposter — most votes wins, a tie lets the imposter escape. A caught imposter gets one last chance to name the crew's word and steal the win. The imposter's word lives only in their own view; with "imposter knows: no" even the imposter can't tell they have the odd word. Settings cover the round timer, the clue timer, the clue reveal style and whether the imposter knows.

**Free Draw** — the first game in a new **Drawing games** lobby group, and the only one with no winner: a shared whiteboard. Everyone draws on the same canvas in real time — pick a color (your player color is preselected, plus pure black, a white paint-over that doubles as an eraser, and a custom color picker), drag the brush-thickness slider (with a live width preview), and doodle together. Strokes are drawn locally the instant your pointer moves and relayed as small incremental updates, so drawing never waits on the network; joiners mid-session get the full canvas. Undo removes your own last stroke, and Clear is a vote — when every player has voted, the canvas wipes for everyone (voter pips and a live count sit next to the button), so one player can't nuke the shared art. The canvas rolls: once it holds 5,000 points the oldest strokes fall off, so a session can run forever. There's no timer and no results screen — leave via the unanimous vote-quit button in the top bar.

**Guess the pic** — skribbl-style drawing & guessing, the second **Drawing games** entry. Players take turns as the artist: they pick one of the offered words (from the bundled 3,691-word skribbl.io community list) and draw it on a live canvas — brush, flood fill, line, square and circle tools, the same stroke engine as Free Draw — while everyone else types guesses into the game's own guess box. Wrong guesses appear in the guess feed, near misses get a private-ish "is close!" nudge (the guess text stays hidden), and hint letters reveal themselves over time. Guessing ignores case and punctuation ("HotDog" matches "hot dog"), the first correct guess scores the most, each later one scores 20% less, and the artist earns the average of their guessers — when everyone has guessed (or time runs out) the word is revealed with a points breakdown. Everyone draws once per round; most points after the configured rounds wins. The word lives only in the artist's view (and correct guessers') until the reveal, and the canvas wipes for every turn. Settings cover the draw time, the number of rounds, how many words the artist picks from and how many hint letters are shown.

When a round ends, the results screen carries a **what's-next vote**: "Play again" rematches the same game, "Play a different game" returns everyone to the lobby menu. Majority decides; ties go to the menu. Rematches keep the table settings from the previous round (per game, for the room's lifetime — the settings screen is pre-filled, change whatever you like before readying up). Voter pips (player colors) show live on both the lobby cards and the results-screen buttons.

During any game, a **Vote quit** button sits in the top bar (left of the connection status). Click to vote (click again to take it back); when everyone in the room has voted, the round ends and everyone returns to the lobby. Voter pips and a live count show next to the button.

**Adding a game** (server + client both have a registry):

1. `server/src/games/<id>.js` — export `meta` ({ id, name, desc, minPlayers, maxPlayers }) and `create(ctx)` returning a session (`start`, `action`, `view(playerId)`, `playerJoined`, `playerLeft`). See `hangman.js` for the reference implementation. The session owns per-player views: each player gets their own `view(id)` payload, so private info (a secret word, a hand of cards) simply isn't included in other players' views.
2. Register it in `server/src/games/registry.js`.
3. `client/js/games/<id>.js` — export a UI class extending `TableUi` (from `client/js/games/shared.js`) with a `build(state)` method; register in `client/js/games/registry.js`. Reusable pieces live in `client/js/games/shared.js`: the DOM helper, letter grid and word tiles for hangman, plus the table-game toolkit shared by blackjack and poker — playing-card rendering, the settings screen (grid of controls + ready gate), the standings list, result badges and the `TableUi` base class (settings-input parking + timer badge).

Server-side, `server/src/games/shared.js` holds the pieces the table games share: deck building/shuffling, settings clamping, the ready gate, the phase-safe game timer and the end-of-game standings computation. Card rendering and hand evaluation are game-specific (blackjack totals vs poker's 7-card evaluator) and stay in each game's file.

Turn indicator and role badges in the player list are driven by the game state's `turn` / `master` fields — games get them for free.

## Layout

```
client/   static web app (vanilla JS, no build) — deployed to GitHub Pages
  js/
    main.js        screens, roster (turn badges), chat, lobby/game routing
    lobby.js       game-selection vote menu
    games/         per-game UI modules + shared UI helpers + registry
server/   Node + ws server: room state, validation, rate limits, invite-code codec
  src/
    games/         GameManager (lobby/votes/views) + per-game modules + registry
```

## Docs

- [PLAN.md](PLAN.md) — architecture, protocol spec, milestones
- [HOSTING.md](HOSTING.md) — host setup: port forwarding, TLS, troubleshooting
