// To add a variant, add an entry here. Nothing else should need to change
// as long as it uses shared boards and high hands.
export interface Game {
  name: string;
  hole: number;            // cards dealt to each player
  omaha: boolean;          // true: must use exactly two hole cards
  limit: "no" | "pot";
  deal: [number, number, number]; // community cards dealt on flop, turn, river
  boards: number[][];      // which community cards make up each board
  discardBefore: number[]; // streets (1 flop, 2 turn, 3 river) preceded by one discard
  alwaysBomb: boolean;     // everyone antes, no preflop betting
  split?: boolean;         // cards are paired into separate two-card hands, each playing for the pot
  redRiver?: boolean;      // a red river means another river, with betting after each
}

const SINGLE = { deal: [3, 1, 1] as [number, number, number], boards: [[0, 1, 2, 3, 4]] };

export const GAMES = {
  holdem: { name: "Hold'em", hole: 2, omaha: false, limit: "no", ...SINGLE, discardBefore: [], alwaysBomb: false },
  redriver: { name: "Red river", hole: 2, omaha: false, limit: "no", ...SINGLE, discardBefore: [], alwaysBomb: false, redRiver: true },
  plo: { name: "PLO", hole: 4, omaha: true, limit: "pot", ...SINGLE, discardBefore: [], alwaysBomb: false },
  plo2: {
    name: "PLO double board", hole: 4, omaha: true, limit: "pot",
    deal: [6, 2, 2], boards: [[0, 1, 2, 6, 8], [3, 4, 5, 7, 9]], discardBefore: [], alwaysBomb: false,
  },
  // Flop is a plus sign. Card 2 is the shared center.
  plocross: {
    name: "PLO cross", hole: 4, omaha: true, limit: "pot",
    deal: [5, 2, 2], boards: [[0, 2, 1, 5, 7], [3, 2, 4, 6, 8]], discardBefore: [], alwaysBomb: false,
  },
  pine3: { name: "Pineapple (3)", hole: 3, omaha: false, limit: "no", ...SINGLE, discardBefore: [1], alwaysBomb: true },
  pine5: { name: "Pineapple (5)", hole: 5, omaha: false, limit: "no", ...SINGLE, discardBefore: [1, 2, 3], alwaysBomb: true },
  split6: { name: "Six-card split", hole: 6, omaha: false, limit: "no", ...SINGLE, discardBefore: [], alwaysBomb: true, split: true },
} satisfies Record<string, Game>;

export type GameId = keyof typeof GAMES;
export const game = (id: GameId): Game => GAMES[id];
/** Six cards each only fits up to 7 players (8 x 6 + 5 = 53 cards), so 8 and 9 get four. */
export const cardsDealt = (id: GameId, players: number) => (game(id).split && players > 7 ? 4 : game(id).hole);
/** The ghost cannot make decisions, so it only plays games without discards or pairing. */
export const ghostAllowed = (id: GameId) => game(id).discardBefore.length === 0 && !game(id).split;
