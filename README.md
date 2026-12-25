# Poker

Play-money poker for friends. Share a table link, pick a name, play. Chips have no value and can't be cashed out.

**Games:** hold'em, red river, PLO (single, double board, cross), 3-card and 5-card pineapple, six-card split, dealer's choice.
**Options:** bomb pots, straddle, 2-7 bounty, nit game, ghost.

## Run it

Needs Node 22.18 or newer.

    npm install
    npm run dev      # play locally at the address it prints
    npm test         # rules engine and table simulations
    HANDS=20000 npm test
    npm run deploy   # puts it on your Cloudflare account (npx wrangler login first)

## Discord login (optional)

Without this, everyone plays as a guest. With it, only signed-in people can create tables; guests can still join from a link.

1. Create an app at discord.com/developers/applications. Under OAuth2, add these redirects:
   `http://localhost:8787/api/auth/callback` and `https://YOUR-SITE.workers.dev/api/auth/callback`
2. Put the client ID in `wrangler.jsonc`.
3. Put the client secret in a file called `.dev.vars` (ignored by git): `DISCORD_CLIENT_SECRET=...`
4. For the live site: `npx wrangler secret put DISCORD_CLIENT_SECRET`
5. To make yourself the owner, who can turn on ranked play and clear lifetime stats, set `OWNER_DISCORD_ID`
   to your Discord user ID the same two ways (`.dev.vars` and `wrangler secret put`). Nobody else can do either.

## Layout

| File | What it does |
|---|---|
| `src/games.ts` | The variants. Add a new one here. |
| `src/cards.ts` | Shuffle and hand ranking |
| `src/pots.ts` | Side pots and splits |
| `src/hand.ts` | One hand, start to finish |
| `src/table.ts` | Seats, ledger, timers, nit game, and `view()`, which decides what each player may see |
| `src/history.ts` | 24-hour replays and running stats |
| `src/bots.ts` | Practice opponents. Tune how each type plays here. |
| `src/practice.ts` | Practice mode. Runs in the browser and stands in for the server |
| `src/server.ts` | Cloudflare Worker and one Durable Object per table |
| `src/auth.ts` | Discord sign-in and the signed session cookie |
| `src/leaderboard.ts` | Lifetime stats for signed-in players |
| `public/` | The page. `equity.js` works out win percentages for replays |
| `test/reference.ts` | A separate, slow implementation the engine is checked against |

## House rules

- **Button** moves to the next seated player each hand. There are no dead blinds.
- **Folding** is always allowed, even when checking is free.
- **Names:** signed-in players always go by their Discord name. Everyone else is marked as a guest.
- **Timing out** checks if free, otherwise folds, then sits you out.
- **Pineapple** is always a bomb pot. 3-card discards before the flop; 5-card before the flop, turn and river. Discards turn face up once everyone has chosen.
- **Red river:** hold'em, but a red river means another river, with betting after each, until one is black. Best five of everything.
- **Cross:** the center flop card is on both boards. Each board has its own turn and river and plays for half the pot.
- **Six-card split** is always a bomb pot. Pair your six cards into three hands (four cards, two hands with 8 or 9 players). The ante and every bet are per hand. Each turn, keep as many hands as you like and play them all for the same amount. All in is split evenly across the hands you keep.
- **Ghost** never bets. At showdown it competes for every contested pot. To win its whole stack you have to scoop: every board of every contested pot, with no ties.
- **2-7 bounty** is for hold'em and red river. Win the main pot alone with 2-7 and everyone dealt in pays you. Your hand is shown.
- **Nit game:** win a pot and show your hand to lose your nit button. Reaching showdown counts as showing. The last holder pays everyone else in the round.
- **Run it twice** is offered on all-ins in one-board games, except red river. Everyone still in has to agree within 12 seconds. Each board plays for half of every pot. The first board is finished before the second.
- **Rebuys** can be any amount up to the table's buy-in. The host approves them, and they arrive between hands. Leaving and sitting back down counts as a rebuy. Once the first hand is dealt, newcomers need the host's approval too.
- **Rabbit hunting** shows the cards that would have come after everyone folds. Anyone dealt in can ask, and the host can turn it off.
- **Watching all cards** needs a Discord sign-in, no seat, and the host's approval. It starts on the next hand, and everyone sees who is watching.
- **Odd chips** go to the first winner left of the button, and to the first board.

## Security

The server holds the deck and never sends a card you shouldn't see. `test/table.test.ts` checks this by swapping
hidden cards around and confirming that nobody's view changes. Keep secrets in `.dev.vars` or `wrangler secret`, never in the repo.
