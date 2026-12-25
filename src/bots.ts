// Practice opponents for no-limit hold'em. A bot is a set of habits (Style) plus decide(), which turns
// what that seat can see into an action. It is never given the table itself, so it can't cheat.
import { type Card, rank, suit } from "./cards.ts";
import type { Action } from "./hand.ts";
import type { View } from "./table.ts";
// @ts-expect-error plain browser JavaScript
import { rankHand as fastRank } from "../public/equity.js";
const rankHand = fastRank as (cards: Card[]) => number;

/** Habits. Shares of hands and chances are 0 to 1. */
export interface Style {
  // before the flop
  play: number;    // hands played when nobody has raised
  raise: number;   // hands raised first in; the ones between `raise` and `play` are limped
  cold: number;    // hands that continue against a normal raise
  three: number;   // hands that re-raise
  open: number;    // raise size in big blinds
  // after the flop
  trap: number;    // chance of just calling or checking with a strong hand (also before the flop)
  sticky: number;  // 0.5 calls at the right price, higher calls too much, lower folds too much
  respect: number; // how much a bet makes them think you have something
  aggr: number;    // chance of betting a good hand
  bluff: number;   // chance of betting a weak one
  size: number;    // bet size as a share of the pot
}
const PRE = ["play", "raise", "cold", "three", "open"] as const;
const POST = ["trap", "sticky", "respect", "aggr", "bluff", "size"] as const;

// These numbers are guesses at a live 1/2 game. This is the place to tune them.
export const TYPES = {
  station: { play: .58, raise: .05, cold: .42, three: .012, open: 4, trap: .5, sticky: .85, respect: .4, aggr: .45, bluff: .04, size: .45 },
  rec: { play: .42, raise: .09, cold: .26, three: .02, open: 5, trap: .6, sticky: .6, respect: .7, aggr: .55, bluff: .08, size: .5 },
  nit: { play: .15, raise: .08, cold: .07, three: .02, open: 5, trap: .25, sticky: .32, respect: 1, aggr: .6, bluff: .03, size: .65 },
  maniac: { play: .6, raise: .4, cold: .38, three: .13, open: 6, trap: .05, sticky: .58, respect: .5, aggr: .9, bluff: .5, size: .95 },
  reg: { play: .23, raise: .19, cold: .12, three: .055, open: 4, trap: .1, sticky: .5, respect: 1, aggr: .8, bluff: .25, size: .6 },
} satisfies Record<string, Style>;
export type Type = keyof typeof TYPES;
export const LABEL: Record<Type, string> = { station: "Calling station", rec: "Passive rec", nit: "Nit", maniac: "Maniac", reg: "Solid reg" };
export interface Bot {
  id: string; name: string; type: Type; style: Style;
  timing: keyof typeof TIMING; sizing: keyof typeof SIZING; // what gives them away, if anything
  swing: number; // how a big loss changes them: above 0 they go wild, below 0 they get scared
  mood: number;  // where they are right now: 0 is normal, and it fades back there
}
/** What a decision feels like to the player making it. Only used for tells. */
export type Feel = "strong" | "medium" | "weak";

// Tells. Each number multiplies the normal thinking time or bet size. A tell shows up most of the time, not always.
const TELL_SHOWS = .75;
export const TIMING = {
  none: { about: "" },
  eager: { strong: .4, about: "acts fast with big hands" },
  actor: { strong: 2.1, about: "stalls with big hands" },
  nervous: { weak: 2.1, about: "takes a while before bluffing" },
  rusher: { weak: .4, about: "bluffs fast" },
} satisfies Record<string, Partial<Record<Feel, number>> & { about: string }>;
export const SIZING = {
  none: { about: "" },
  honest: { strong: 1.45, weak: .75, about: "bets bigger with better hands" },
  milker: { strong: .6, about: "bets small with big hands" },
  bully: { weak: 1.5, about: "bets bigger when bluffing" },
} satisfies Record<string, Partial<Record<Feel, number>> & { about: string }>;
const tell = (t: Partial<Record<Feel, number>> & { about: string }, feel: Feel, rnd: Rnd) => (rnd() < TELL_SHOWS ? t[feel] ?? 1 : 1);

const NAMES = ["Al", "Bea", "Carl", "Dee", "Earl", "Fran", "Gus", "Hank", "Iris", "Joe", "Kim", "Lou", "Marge", "Ned", "Opal", "Pete", "Ray", "Sal", "Tina", "Vic", "Walt", "Abe", "Barb", "Cliff", "Dot", "Eli", "Faye", "Glen", "Hal", "Ida", "Jan", "Ken", "Lena", "Moe", "Nora", "Otis", "Pam", "Rick", "Sue", "Ted", "Una", "Wes", "Yuri", "Zoe"];
type Rnd = () => number; // 0 up to 1
const clamp = (x: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, x));

/** 5 to 8 opponents, mostly recs and stations. */
export function lineup(rnd: Rnd): Bot[] {
  const pick = <T>(list: readonly T[]) => list[Math.floor(rnd() * list.length)];
  const types: Type[] = ["station", "rec", "nit", "reg", "rec"];
  for (let n = Math.floor(rnd() * 4); n > 0; n--) types.push(pick(["station", "rec", "station", "nit", "maniac"] as const));
  const take = <T>(list: T[]) => list.splice(Math.floor(rnd() * list.length), 1)[0], bots: Bot[] = [];
  while (types.length) bots.push(newBot(bots, rnd, take(types)));
  return bots;
}
/** Someone nobody at the table has met. `met` is everyone who has played this session. */
export function newBot(met: Bot[], rnd: Rnd, type?: Type): Bot {
  const pick = <T>(list: readonly T[]) => list[Math.floor(rnd() * list.length)];
  type ??= pick(["station", "station", "rec", "rec", "rec", "nit", "reg", "maniac"] as const);
  const free = NAMES.filter((n) => !met.some((b) => b.name === n));
  return {
    id: `bot${met.length}`, name: pick(free) ?? `Player ${met.length}`, type, style: blend(type, pick, rnd),
    // Regs mostly keep it together. Everyone else has about an even chance of each kind of tell.
    timing: rnd() < (type === "reg" ? .2 : .5) ? pick(["eager", "actor", "nervous", "rusher"] as const) : "none",
    sizing: rnd() < (type === "reg" ? .1 : .5) ? pick(["honest", "honest", "milker", "bully"] as const) : "none",
    swing: rnd() < (type === "reg" ? .3 : .6) ? (rnd() < .7 ? 1 : -1) * (.5 + rnd() * .5) : 0, mood: 0,
  };
}
/** What they sit down with, in big blinds: some short, most around 100, a few deep. */
export function buyIn(rnd: Rnd): number {
  const x = rnd();
  return Math.round((x < .25 ? 35 + rnd() * 40 : x < .75 ? 80 + rnd() * 45 : 130 + rnd() * 170) / 5) * 5;
}
/** After each hand: losing a big pot changes their mood, then it wears off over 10 hands or so. */
export function feelResult(b: Bot, bbWon: number) {
  b.mood *= .87;
  if (bbWon < -35) b.mood = clamp(b.mood + b.swing, -1, 1);
}
/** Their habits right now. */
export function current(b: Bot): Style {
  const s = { ...b.style }, m = b.mood;
  if (Math.abs(m) < .1) return s;
  const wild = Math.max(0, m), scared = Math.max(0, -m);
  s.play = clamp(s.play * (1 + .6 * wild - .4 * scared), .05, .9);
  s.raise = Math.min(s.play, s.raise * (1 + 1.2 * wild - .4 * scared));
  s.cold *= 1 + .6 * wild - .4 * scared;
  s.three *= 1 + 1.5 * wild - .4 * scared;
  s.aggr = clamp(s.aggr + .2 * wild - .2 * scared, 0, 1);
  s.bluff = clamp(s.bluff + .25 * wild - .15 * scared, 0, 1);
  s.sticky = clamp(s.sticky + .12 * wild - .15 * scared, 0, 1);
  return s;
}
/** Mostly one type, but the preflop and postflop halves each lean toward some other type, and every habit is nudged. */
function blend(type: Type, pick: <T>(list: readonly T[]) => T, rnd: Rnd): Style {
  const s = { ...TYPES[type] };
  for (const half of [PRE, POST]) {
    const other = TYPES[pick(Object.keys(TYPES) as Type[])], w = rnd() * .4;
    for (const k of half) s[k] = (s[k] * (1 - w) + other[k] * w) * (.85 + rnd() * .3);
  }
  for (const k of POST) s[k] = clamp(s[k], 0, 1);
  s.raise = Math.min(s.raise, s.play);
  return s;
}

// Where each starting hand ranks: 0 is aces, 1 is the worst. Chen's formula, ties broken by high cards.
const chen = (a: Card, b: Card) => {
  const [hi, lo] = rank(a) > rank(b) ? [rank(a), rank(b)] : [rank(b), rank(a)], points = [10, 8, 7, 6][12 - hi] ?? (hi + 2) / 2;
  const gap = hi - lo - 1, tie = hi / 100 + lo / 1000;
  if (hi === lo) return Math.max(5, points * 2) + tie;
  return points + (suit(a) === suit(b) ? 2 : 0) - [0, 1, 2, 4][Math.min(gap, 3)] - (gap > 3 ? 1 : 0) + (gap < 2 && hi < 10 ? 1 : 0) + tie;
};
const PLACE = new Float64Array(52 * 52);
{
  const all: [number, number, number][] = [];
  for (let a = 0; a < 52; a++) for (let b = 0; b < a; b++) all.push([chen(a, b), a, b]);
  all.sort((x, y) => y[0] - x[0]);
  for (let i = 0; i < all.length;) { // equal hands share the middle of their group
    let j = i;
    while (j < all.length && all[j][0] === all[i][0]) j++;
    for (let k = i; k < j; k++) { const [, a, b] = all[k]; PLACE[a * 52 + b] = PLACE[b * 52 + a] = (i + j) / 2 / all.length; }
    i = j;
  }
}
export const place = (hole: Card[]) => PLACE[hole[0] * 52 + hole[1]];

type SeenHand = NonNullable<View["hand"]>;
export type Seen = { id: string; street: number; type: string }[]; // public actions so far, oldest first

/** What to do, and how many milliseconds they take to do it. */
export function decide(h: SeenHand, b: Bot, seen: Seen, rnd: Rnd): { action: Action; ms: number } {
  const s = current(b), [action, feel] = (h.street === 0 ? preflop : postflop)(h, b.id, seen, s, rnd);
  const l = h.legal![0], p = h.players.find((q) => q.id === b.id)!;
  if (action.type === "raise" && action.to < l.raise!.max) {
    const level = Math.max(...h.players.map((q) => q.bet)), k = tell(SIZING[b.sizing], feel, rnd);
    if (k !== 1) action.to = clamp(tidy(level + (action.to - level) * k), l.raise!.min, Math.min(l.raise!.max, p.bet + p.stack));
  }
  const base = { fold: 650, check: 900, call: 1300, raise: 1600 }[action.type as "fold" | "check" | "call" | "raise"];
  const slow = action.type === "fold" ? 1 : tell(TIMING[b.timing], feel, rnd);
  return { action, ms: base * (h.street ? 1.15 : 1) * (.7 + rnd() * .7) * slow };
}

const tidy = (x: number) => (x >= 20 ? Math.round(x / 5) * 5 : Math.round(x)); // odd amounts would be a giveaway
/** Raise to about `to`, rounded like a person would. Falls back to calling, then checking. */
function raiseTo(h: SeenHand, me: string, to: number, rnd: Rnd): Action {
  const l = h.legal![0], p = h.players.find((q) => q.id === me)!;
  if (!l.raise) return flat(h);
  let x = to * (.88 + rnd() * .24);
  x = tidy(x);
  if (x > .65 * (p.bet + p.stack)) x = l.raise.max; // nearly all in is all in
  return { type: "raise", to: clamp(x, l.raise.min, l.raise.max) };
}
const flat = (h: SeenHand): Action => ({ type: h.legal![0].check ? "check" : "call" });
const quit = (h: SeenHand): Action => ({ type: h.legal![0].check ? "check" : "fold" });

function preflop(h: SeenHand, me: string, seen: Seen, s: Style, rnd: Rnd): [Action, Feel] {
  const l = h.legal![0], p = h.players.find((q) => q.id === me)!, x = place(p.cards!), feel = x < .05 ? "strong" : "medium";
  const raises = seen.filter((a) => a.type === "raise").length, limpers = seen.filter((a) => a.type === "call").length;
  const level = Math.max(...h.players.map((q) => q.bet));
  if (raises === 0) {
    if (x < s.raise && !(x < .04 && rnd() < s.trap * .5)) return [raiseTo(h, me, (s.open + limpers) * h.bb, rnd), feel];
    return [x < s.play ? flat(h) : quit(h), feel];
  }
  // The bigger the raise compared with a normal one, or with my stack, the fewer hands continue.
  const normal = 6 * h.bb, cheap = clamp(l.call / (h.pot + l.call) < .2 ? 1.4 : 1, 1, 1.4);
  const share = l.call / (p.stack + p.bet);
  let go = s.cold * cheap * clamp(Math.sqrt(normal / level), .3, 1.15) * (raises > 1 ? .45 : 1);
  if (share > .3) go = Math.min(go, s.three * 1.5 + .03 + s.sticky * .05);
  const again = s.three / 3 ** (raises - 1) + (raises > 1 ? .004 : 0);
  if (x < again && rnd() > s.trap * .6) return [raiseTo(h, me, level * 3, rnd), feel];
  return [x < go ? flat(h) : quit(h), feel];
}

const TRIES = 160;
/** My share of the pot against hands the others could plausibly hold, judging only by what they did. */
function equity(h: SeenHand, me: string, seen: Seen, s: Style, rnd: Rnd): number {
  const hole = h.players.find((q) => q.id === me)!.cards!, board = h.community;
  const raiser = seen.findLast((a) => a.street === 0 && a.type === "raise")?.id, raised = raiser !== undefined;
  const foes = h.players.filter((q) => q.id !== me && !q.folded).map((q) => {
    const did = seen.filter((a) => a.id === q.id), after = did.filter((a) => a.street > 0);
    return {
      top: q.id === raiser ? .22 : did.some((a) => a.street === 0 && a.type === "call") ? (raised ? .4 : .65) : 1,
      bets: Math.min(3, after.filter((a) => a.type === "raise").length), calls: Math.min(2, after.filter((a) => a.type === "call").length),
    };
  });
  const known = new Set([...hole, ...board]), deck = Array.from({ length: 52 }, (_, c) => c).filter((c) => !known.has(c));
  let total = 0;
  for (let t = 0; t < TRIES; t++) {
    let left = deck.length;
    const draw = () => { const j = Math.floor(rnd() * left--), c = deck[j]; deck[j] = deck[left]; deck[left] = c; return c; };
    const hands = foes.map((f) => {
      const one = (): Card[] => {
        for (let k = 0; ; k++) { const two = [draw(), draw()]; if (k > 11 || place(two) <= f.top) return two; left += 2; }
      };
      let best = one();
      // Betting or calling makes a good hand likelier: imagine a few hands and keep the strongest.
      const extra = f.bets * s.respect + f.calls * s.respect * .5;
      for (let k = extra; k > 0; k--) if (left > 10 && (k >= 1 || rnd() < k)) { const alt = one(); if (rankHand([...alt, ...board]) > rankHand([...best, ...board])) best = alt; }
      return best;
    });
    const full = [...board];
    while (full.length < 5) full.push(draw());
    const mine = rankHand([...hole, ...full]);
    let ties = 1, lost = false;
    for (const x of hands) { const r = rankHand([...x, ...full]); if (r > mine) { lost = true; break; } if (r === mine) ties++; }
    if (!lost) total += 1 / ties;
  }
  return total / TRIES;
}

function postflop(h: SeenHand, me: string, seen: Seen, s: Style, rnd: Rnd): [Action, Feel] {
  const l = h.legal![0], p = h.players.find((q) => q.id === me)!, foes = h.players.filter((q) => q.id !== me && !q.folded).length;
  const eq = equity(h, me, seen, s, rnd), each = eq ** (1 / foes); // `each` is roughly the chance of beating any one of them
  const feel = each > .8 ? "strong" : each < .45 ? "weak" : "medium";
  const led = seen.findLast((a) => a.street === 0 && a.type === "raise")?.id === me;
  if (l.check) {
    const good = each > .62 && rnd() < s.aggr * (each > .85 ? 1 - s.trap * .5 : 1);
    const air = each < .45 && rnd() < s.bluff * (led ? 1.6 : 1) * .75 ** (foes - 1);
    return [good || air ? raiseTo(h, me, Math.max(h.bb, h.pot * s.size), rnd) : { type: "check" }, good || air ? feel : "medium"];
  }
  const level = p.bet + l.call, price = l.call / (h.pot + l.call);
  const up = () => raiseTo(h, me, level + (h.pot + l.call) * Math.max(.6, s.size), rnd);
  if (each > .92 - s.aggr * .1 && rnd() < s.aggr * (1 - s.trap)) return [up(), feel];
  if (each < .4 && rnd() < s.bluff * .15) return [up(), feel];
  // Calling early usually means paying again later, so a sensible call needs more than the price.
  const later = [0, .1, .06, .02][h.street] ?? .02;
  return [eq > price + later - (s.sticky - .5) * .3 ? flat(h) : quit(h), feel === "strong" ? feel : "medium"];
}

/** One line on how a bot really plays, for when the session is over. */
export function reveal(b: Bot): string {
  const s = b.style;
  const pre = `Plays about ${Math.round(s.play * 20) * 5}% of hands when nobody has raised, ${s.raise / s.play > .6 ? "usually raising" : s.raise / s.play > .3 ? "raising about half of them" : "mostly by limping"}`;
  const calls = s.sticky > .75 ? "calls far too much" : s.sticky > .58 ? "calls a bit too much" : s.sticky < .42 ? "folds too much" : "calls at about the right price";
  const bluffs = s.bluff > .33 ? "bluffs constantly" : s.bluff > .15 ? "bluffs sometimes" : "almost never bluffs";
  const swing = b.swing > 0 ? "goes wild after losing a big pot" : b.swing < 0 ? "gets scared after losing a big pot" : "";
  const tells = [TIMING[b.timing].about, SIZING[b.sizing].about, swing].filter(Boolean).join("; ");
  return `${pre}; ${calls}; ${bluffs}${s.trap > .4 ? "; often just calls with big hands" : ""}.${tells ? ` Tells: ${tells}.` : ""}`;
}
