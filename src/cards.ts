// A card is an int 0..51: rank = c >> 2 (0 = deuce, 12 = ace), suit = c & 3.
export type Card = number;

export const rank = (c: Card) => c >> 2;
export const suit = (c: Card) => c & 3;
export const show = (c: Card) => "23456789TJQKA"[rank(c)] + "cdhs"[suit(c)];
export const parse = (s: string): Card[] =>
  s.split(" ").map((x) => "23456789TJQKA".indexOf(x[0]) * 4 + "cdhs".indexOf(x[1]));

/** Fisher-Yates. `rnd(n)` must return a uniform int in [0, n). */
export function shuffled(rnd: (n: number) => number): Card[] {
  const d = Array.from({ length: 52 }, (_, i) => i);
  for (let i = 51; i > 0; i--) {
    const j = rnd(i + 1);
    [d[i], d[j]] = [d[j], d[i]];
  }
  return d;
}

/** Uniform and unpredictable. Rejection sampling avoids modulo bias. */
export function cryptoRnd(n: number): number {
  const lim = Math.floor(2 ** 32 / n) * n;
  const b = new Uint32Array(1);
  do crypto.getRandomValues(b); while (b[0] >= lim);
  return b[0] % n;
}

// Score = category then up to five tiebreak ranks, packed 4 bits each. Higher wins.
export const CATEGORIES = ["High card", "Pair", "Two pair", "Three of a kind", "Straight",
  "Flush", "Full house", "Four of a kind", "Straight flush"];
export const category = (score: number) => CATEGORIES[score >> 20];

function straightHigh(mask: number): number {
  for (let hi = 12; hi >= 4; hi--) if (((mask >> (hi - 4)) & 31) === 31) return hi;
  return (mask & 0x100f) === 0x100f ? 3 : -1; // wheel: A2345
}

/** Best five-card hand from any number of cards. */
export function evaluate(cards: Card[]): number {
  const count = new Array(13).fill(0), suits = [0, 0, 0, 0];
  let mask = 0;
  for (const c of cards) {
    count[c >> 2]++;
    suits[c & 3] |= 1 << (c >> 2);
    mask |= 1 << (c >> 2);
  }
  const pack = (cat: number, rs: number[]) => {
    let s = cat;
    for (let i = 0; i < 5; i++) s = (s << 4) | (rs[i] ?? 0);
    return s;
  };
  const top = (m: number, n: number, skip: number[] = []) => {
    const out: number[] = [];
    for (let r = 12; r >= 0 && out.length < n; r--) if ((m >> r) & 1 && !skip.includes(r)) out.push(r);
    return out;
  };
  // With ten or more cards (red river) two suits can both make a flush.
  let flush = 0, straightFlush = -1;
  for (const m of suits) if (top(m, 5).length === 5) {
    flush = Math.max(flush, pack(5, top(m, 5)));
    straightFlush = Math.max(straightFlush, straightHigh(m));
  }
  if (straightFlush >= 0) return pack(8, [straightFlush]);
  const quads: number[] = [], trips: number[] = [], pairs: number[] = [];
  for (let r = 12; r >= 0; r--) {
    if (count[r] === 4) quads.push(r);
    else if (count[r] === 3) trips.push(r);
    else if (count[r] === 2) pairs.push(r);
  }
  if (quads.length) return pack(7, [quads[0], ...top(mask, 1, [quads[0]])]);
  if (trips.length && (trips.length > 1 || pairs.length))
    return pack(6, [trips[0], Math.max(trips[1] ?? -1, pairs[0] ?? -1)]);
  if (flush) return flush;
  const h = straightHigh(mask);
  if (h >= 0) return pack(4, [h]);
  if (trips.length) return pack(3, [trips[0], ...top(mask, 2, trips)]);
  if (pairs.length > 1) return pack(2, [pairs[0], pairs[1], ...top(mask, 1, pairs.slice(0, 2))]);
  if (pairs.length) return pack(1, [pairs[0], ...top(mask, 3, pairs)]);
  return pack(0, top(mask, 5));
}

/** Omaha: exactly two from the hole and three from the board. */
export function evaluateOmaha(hole: Card[], board: Card[]): number {
  let best = -1;
  for (let a = 0; a < hole.length; a++)
    for (let b = a + 1; b < hole.length; b++)
      for (let i = 0; i < 5; i++)
        for (let j = i + 1; j < 5; j++) {
          const rest = board.filter((_, k) => k !== i && k !== j);
          best = Math.max(best, evaluate([hole[a], hole[b], ...rest]));
        }
  return best;
}

const pairsOf = (hole: Card[]) => hole.flatMap((a, i) => hole.slice(i + 1).map((b) => [a, b]));

/** Best hand so far on a partial board. With extra pineapple cards, assumes the best two are kept. */
export function bestNow(hole: Card[], board: Card[], omaha: boolean): number {
  const boards = omaha && board.length > 3
    ? board.flatMap((a, i) => board.slice(i + 1).flatMap((b, j) => board.slice(i + j + 2).map((c) => [a, b, c])))
    : [board];
  return Math.max(...pairsOf(hole).flatMap((h) => boards.map((b) => evaluate([...h, ...b]))));
}

const NAMES = ["two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "jack", "queen", "king", "ace"];
export function describe(score: number): string {
  const [a, b] = [16, 12].map((k) => NAMES[(score >> k) & 15]);
  const many = (n: string) => (n === "six" ? "sixes" : n + "s");
  const cap = (n: string) => n[0].toUpperCase() + n.slice(1);
  switch (score >> 20) {
    case 8: return a === "ace" ? "Royal flush" : `Straight flush, ${a} high`;
    case 7: return `Four ${many(a)}`;
    case 6: return `Full house, ${many(a)} over ${many(b)}`;
    case 5: return `Flush, ${a} high`;
    case 4: return `Straight, ${a} high`;
    case 3: return `Three ${many(a)}`;
    case 2: return `Two pair, ${many(a)} and ${many(b)}`;
    case 1: return `Pair of ${many(a)}`;
    default: return `${cap(a)} high`;
  }
}
