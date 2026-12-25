// One hand of poker as a plain JSON state machine. No clock, network or randomness in here:
// the caller supplies the shuffled deck, so any hand can be replayed exactly.
import { type Card, category, evaluate, evaluateOmaha, rank, suit } from "./cards.ts";
import { type GameId, cardsDealt, game, ghostAllowed } from "./games.ts";
import { buildPots, split } from "./pots.ts";

export interface Player {
  id: string;
  start: number;     // stack before the hand
  stack: number;
  hole: Card[];      // in split games, empty once the cards are paired
  split: { cards: Card[]; total: number; folded: boolean }[] | null; // split games only
  bet: number;       // this street, per hand
  total: number;     // whole hand, all of this player's chips
  folded: boolean;
  acted: boolean;    // this street
  seen: number;      // the bet level when they last acted
  mustDiscard: boolean; // still has to discard, pair cards (split games), or answer about running it twice
}
export type Action =
  | { type: "fold" } | { type: "check" }
  // `to` is the total bet for this street, per hand; also used for opening bets.
  // `keep` is for split games: which hands to play on with. The rest are folded.
  | { type: "call"; keep?: number[] }
  | { type: "raise"; to: number; keep?: number[] }
  | { type: "pair"; hands: Card[][] }
  | { type: "twice"; yes: boolean }
  | { type: "discard"; card: Card };
export interface Win { board: number; id: string; amount: number; hand: string; split?: number }
export interface Result {
  showdown: boolean;
  pots: { amount: number; wins: Win[] }[];
  ghostPaid: Win[];                                        // ghost stack won by players
  bounty: { winner: string; each: Record<string, number> } | null;
  shown: string[];                                         // players whose cards are public
}
export interface Hand {
  game: GameId;
  phase: "bet" | "discard" | "pair" | "twice" | "runout" | "done";
  street: number;    // 0 preflop .. 3 river, and up from there in red river
  players: Player[]; // seat order
  button: number;
  toAct: number;     // -1 when nobody is
  currentBet: number;
  minRaise: number;
  bb: number;
  bounty: number;
  bomb: boolean;
  deck: Card[];
  community: Card[]; // NONE marks a card not dealt yet, while boards run out one at a time
  second: Card[] | null; // the other board when an all-in is run twice
  offerTwice: boolean;
  queue: { second: boolean; slots: number[] }[] | null; // all-in cards still to come, one step at a time
  ghost: { hole: Card[]; stack: number } | null;
  log: { id: string; street: number; type: string; amount?: number; card?: Card; yes?: boolean; capped?: boolean; hands?: Card[][]; keep?: number[] }[];
  result: Result | null;
}
export interface HandOptions {
  game: GameId;
  players: { id: string; stack: number }[];
  button: number;
  sb: number;
  bb: number;
  deck: Card[];
  bomb?: boolean;
  bombAnte?: number;
  straddle?: boolean;
  twice?: boolean;            // offer to run all-ins twice
  bounty?: number;
  ghostStack?: number | null; // null or missing: no ghost
}

export const GHOST = "ghost";
export const NONE = -1;
const live = (h: Hand) => h.players.filter((p) => !p.folded);
const able = (h: Hand) => h.players.filter((p) => !p.folded && p.stack > 0);
/** How many hands a player still has in: always 1 except in split games. */
const handsIn = (p: Player) => (p.split ? p.split.filter((s) => !s.folded).length : 1);

/** Everything competing for the pot. A player in a split game has one entry per hand. */
export const entriesOf = (h: Hand) => h.players.flatMap((p, who): { who: number; split?: number; cards: Card[]; total: number; folded: boolean }[] =>
  p.split ? p.split.map((s, split) => ({ who, split, ...s })) : [{ who, cards: p.hole, total: p.total, folded: p.folded }]);
export const potTotal = (h: Hand) => h.players.reduce((s, p) => s + p.total, 0);

export function startHand(o: HandOptions): Hand {
  const g = game(o.game), n = o.players.length;
  if (n < 2 || n > 9) throw new Error("Need 2 to 9 players");
  if (o.players.some((p) => !(Number.isInteger(p.stack) && p.stack > 0))) throw new Error("Bad stack");
  const deck = [...o.deck], dealt = cardsDealt(o.game, n);
  const h: Hand = {
    game: o.game, phase: "bet", street: 0, button: o.button, toAct: -1,
    currentBet: 0, minRaise: o.bb, bb: o.bb, bounty: o.bounty ?? 0,
    bomb: g.alwaysBomb || !!o.bomb, community: [], second: null, offerTwice: !!o.twice, queue: null, log: [], result: null, deck,
    players: o.players.map((p) => ({
      id: p.id, start: p.stack, stack: p.stack, hole: deck.splice(0, dealt),
      split: g.split ? Array.from({ length: dealt / 2 }, () => ({ cards: [], total: 0, folded: false })) : null,
      bet: 0, total: 0, folded: false, acted: false, seen: 0, mustDiscard: false,
    })),
    ghost: null,
  };
  if (o.ghostStack != null && ghostAllowed(o.game))
    h.ghost = { hole: deck.splice(0, g.hole), stack: o.ghostStack };

  if (h.bomb) {
    for (const p of h.players) post(h, p, o.bombAnte ?? o.bb, "ante");
    if (g.split) {
      h.phase = "pair";
      for (const p of h.players) p.mustDiscard = true;
    } else nextStreet(h);
    return h;
  }
  const at = (k: number) => (o.button + k) % n;
  const sb = n === 2 ? at(0) : at(1), bb = n === 2 ? at(1) : at(2);
  post(h, h.players[sb], o.sb, "small blind");
  post(h, h.players[bb], o.bb, "big blind");
  h.currentBet = o.bb;
  let last = bb;
  if (o.straddle && n > 2 && h.players[at(3)].stack >= 2 * o.bb) {
    last = at(3);
    post(h, h.players[last], 2 * o.bb, "straddle");
    h.currentBet = h.minRaise = 2 * o.bb;
  }
  continueBetting(h, last);
  return h;
}

/** Put `amount` in behind each of the player's hands. All in, odd chips go to the first hands. */
function put(p: Player, amount: number) {
  const n = handsIn(p), x = Math.min(amount * n, p.stack), parts = split(x, n);
  p.stack -= x; p.total += x; p.bet += parts[0];
  p.split?.filter((s) => !s.folded).forEach((s, k) => (s.total += parts[k]));
  return x;
}
function post(h: Hand, p: Player, amount: number, type: string) {
  h.log.push({ id: p.id, street: 0, type, amount: put(p, amount) });
}

/** What player i must match. If everyone else is all in, that is only the largest live bet. */
function target(h: Hand, i: number): number {
  const others = h.players.filter((p, j) => j !== i && !p.folded);
  return others.some((p) => p.stack > 0) ? h.currentBet : Math.max(...others.map((p) => p.bet));
}
function mustAct(h: Hand, i: number): boolean {
  const p = h.players[i];
  if (p.folded || p.stack === 0) return false;
  return p.bet < target(h, i) || (!p.acted && able(h).length > 1);
}

/** Give the turn to the next player after `from`, or finish the street. */
function continueBetting(h: Hand, from: number) {
  if (live(h).length === 1) return finish(h);
  const n = h.players.length;
  for (let k = 1; k <= n; k++) {
    const i = (from + k) % n;
    if (mustAct(h, i)) { h.phase = "bet"; h.toAct = i; return; }
  }
  nextStreet(h);
}

/** Return the part of the biggest bet that nobody called. */
function refund(h: Hand) {
  const all = entriesOf(h);
  h.players.forEach((p, i) => {
    const called = Math.max(...all.filter((e) => e.who !== i).map((e) => e.total));
    let extra = 0;
    if (p.split) for (const s of p.split) { const x = Math.max(0, s.total - called); s.total -= x; extra += x; }
    else extra = Math.max(0, p.total - called);
    if (!extra) return;
    p.total -= extra; p.stack += extra;
    h.log.push({ id: p.id, street: h.street, type: "uncalled", amount: extra });
  });
}

function isLastStreet(h: Hand): boolean {
  const s = suit(h.community.at(-1) ?? 0), red = s === 1 || s === 2;
  return h.street >= 3 && !(game(h.game).redRiver && red);
}

function nextStreet(h: Hand) {
  refund(h);
  for (const p of h.players) { p.bet = 0; p.acted = false; p.seen = 0; }
  h.currentBet = 0; h.minRaise = h.bb; h.toAct = -1;
  if (isLastStreet(h)) return finish(h);
  if (game(h.game).discardBefore.includes(h.street + 1)) {
    h.phase = "discard";
    for (const p of live(h)) p.mustDiscard = true;
    return;
  }
  dealOrPause(h);
}

/** One-board games only, and never while secret discards are still to come. */
function canRunTwice(h: Hand): boolean {
  const g = game(h.game);
  return h.offerTwice && g.boards.length === 1 && !g.redRiver && !g.discardBefore.some((s) => s > h.street + 1);
}

function dealOrPause(h: Hand) {
  if (able(h).length <= 1) {
    if (canRunTwice(h)) {
      h.offerTwice = false; // only ask once
      h.phase = "twice";
      for (const p of live(h)) p.mustDiscard = true;
    } else startRunout(h);
  }
  else dealStreet(h);
}

/** No more betting: the caller paces the rest with runout(). With two boards, the first is finished before the second. */
function startRunout(h: Hand) {
  h.phase = "runout";
  const g = game(h.game);
  if (!h.second && g.boards.length === 1) return; // one board: street by street, since discards may come between
  let next = 0;
  const streets = g.deal.map((n) => Array.from({ length: n }, () => next++)).slice(h.street);
  if (h.second) h.queue = [false, true].flatMap((second) => streets.map((slots) => ({ second, slots })));
  else {
    while (h.community.length < next) h.community.push(NONE);
    const taken = new Set<number>();
    h.queue = g.boards.flatMap((b) => streets.map((s) => s.filter((k) => b.includes(k) && !taken.has(k) && taken.add(k))))
      .filter((s) => s.length).map((slots) => ({ second: false, slots }));
  }
}

function dealStreet(h: Hand) {
  const n = game(h.game).deal[h.street] ?? 1;
  h.community.push(...h.deck.splice(0, n));
  h.second?.push(...h.deck.splice(0, n));
  h.street++;
  if (able(h).length <= 1) {
    if (isLastStreet(h)) h.queue = []; // let everyone see the last card before the result
    else nextStreet(h);
  }
  else continueBetting(h, h.button);
}

/** The next step of an all-in: one street on one board, then the result. */
export function runout(h: Hand) {
  if (h.phase !== "runout") throw new Error("Not running out");
  if (h.queue) {
    const step = h.queue.shift();
    if (!step) return finish(h);
    h.street = 3;
    for (const k of step.slots) (step.second ? h.second! : h.community)[k] = h.deck.shift()!;
    return;
  }
  dealStreet(h);
}

/** All-in hands are face up once no secret decisions are left. */
export const cardsFaceUp = (h: Hand) =>
  h.phase === "runout" && !!(h.queue || !game(h.game).discardBefore.some((s) => s > h.street));

export interface Legal { check: boolean; call: number; raise: { min: number; max: number } | null }

/** In split games, what is allowed depends on how many hands the player keeps. */
export function legal(h: Hand, keep = h.toAct < 0 ? 1 : handsIn(h.players[h.toAct])): Legal {
  const i = h.toAct, p = h.players[i];
  if (h.phase !== "bet" || !p) throw new Error("Nobody to act");
  const owed = Math.max(0, target(h, i) - p.bet);
  const each = Math.ceil(p.stack / keep); // the most each kept hand can add
  const call = Math.min(owed, each);
  const cap = p.bet + each;
  let raise: Legal["raise"] = null;
  // A short all-in does not reopen raising for players who already acted.
  const reopened = !p.acted || h.currentBet - p.seen >= h.minRaise;
  if (reopened && each > owed && able(h).length > 1) {
    const full = h.currentBet + h.minRaise;
    const potLimit = h.currentBet + potTotal(h) + owed;
    const max = game(h.game).limit === "pot" ? Math.min(cap, Math.max(potLimit, full)) : cap;
    raise = { min: Math.min(cap, full), max };
  }
  return { check: owed === 0, call, raise };
}

export function act(h: Hand, id: string, a: Action) {
  const i = h.players.findIndex((p) => p.id === id), p = h.players[i];
  if (!p) throw new Error("You are not in this hand");

  if (a.type === "twice") {
    if (h.phase !== "twice" || !p.mustDiscard) throw new Error("Nothing to decide");
    p.mustDiscard = false;
    h.log.push({ id, street: h.street, type: "twice", yes: !!a.yes });
    if (a.yes && h.players.some((q) => q.mustDiscard)) return; // still waiting for someone
    if (a.yes) h.second = [...h.community];
    for (const q of h.players) q.mustDiscard = false; // one no settles it
    startRunout(h);
    return;
  }
  if (a.type === "pair") {
    if (h.phase !== "pair" || !p.mustDiscard) throw new Error("Nothing to pair");
    const ok = Array.isArray(a.hands) && a.hands.length === p.split!.length && a.hands.every((x) => Array.isArray(x) && x.length === 2)
      && [...a.hands.flat()].sort().join() === [...p.hole].sort().join();
    if (!ok) throw new Error("Use each card exactly once");
    p.split!.forEach((s, k) => (s.cards = [...a.hands[k]]));
    p.hole = [];
    p.mustDiscard = false;
    h.log.push({ id, street: 0, type: "pair", hands: a.hands });
    if (!h.players.some((q) => q.mustDiscard)) nextStreet(h);
    return;
  }
  if (a.type === "discard") {
    if (h.phase !== "discard" || !p.mustDiscard) throw new Error("Nothing to discard");
    if (!p.hole.includes(a.card)) throw new Error("You don't have that card");
    p.hole = p.hole.filter((c) => c !== a.card);
    p.mustDiscard = false;
    h.log.push({ id, street: h.street, type: "discard", card: a.card });
    if (!h.players.some((q) => q.mustDiscard)) dealOrPause(h);
    return;
  }
  if (h.phase !== "bet" || h.toAct !== i) throw new Error("Not your turn");
  const inPlay = p.split?.flatMap((s, k) => (s.folded ? [] : [k]));
  const keep = inPlay && "keep" in a && a.keep !== undefined ? a.keep : inPlay;
  if (inPlay && !(Array.isArray(keep) && keep.length > 0 && new Set(keep).size === keep.length && keep.every((k) => inPlay.includes(k))))
    throw new Error("Pick at least one hand to keep");
  const ok = legal(h, keep?.length);
  const dropRest = () => p.split?.forEach((s, k) => { if (!keep!.includes(k)) s.folded = true; });
  let amount: number | undefined;
  switch (a.type) {
    case "fold":
      if (ok.check) throw new Error("You can check for free");
      p.folded = true;
      p.split?.forEach((s) => (s.folded = true));
      break;
    case "check":
      if (!ok.check) throw new Error("You can't check");
      break;
    case "call":
      if (ok.check) throw new Error("Nothing to call");
      dropRest();
      amount = put(p, ok.call);
      break;
    case "raise": {
      if (!ok.raise) throw new Error("You can't raise");
      if (!Number.isInteger(a.to) || a.to < ok.raise.min || a.to > ok.raise.max)
        throw new Error(`Bet must be ${ok.raise.min} to ${ok.raise.max}`);
      dropRest();
      h.minRaise = Math.max(h.minRaise, a.to - h.currentBet);
      h.currentBet = a.to;
      put(p, a.to - p.bet);
      amount = a.to;
      break;
    }
    default:
      throw new Error("Unknown action");
  }
  p.acted = true;
  p.seen = h.currentBet;
  h.log.push({ id, street: h.street, type: a.type, amount, ...(ok.raise ? {} : { capped: true }), ...(keep && a.type !== "fold" && a.type !== "check" ? { keep } : {}) });
  continueBetting(h, i);
}

/** Used when the clock runs out: check if free, else fold; throw away the lowest card; pair by rank; run it once. */
export function defaultAction(h: Hand, id: string): Action {
  const p = h.players.find((q) => q.id === id)!;
  if (h.phase === "twice") return { type: "twice", yes: false };
  if (h.phase === "pair") {
    const c = [...p.hole].sort((a, b) => b - a);
    return { type: "pair", hands: p.split!.map((_, k) => [c[2 * k], c[2 * k + 1]]) };
  }
  if (h.phase === "discard")
    return { type: "discard", card: p.hole.reduce((a, b) => (rank(b) < rank(a) ? b : a)) };
  return { type: legal(h).check ? "check" : "fold" };
}

export function boardsOf(h: Pick<Hand, "game" | "community" | "second">): Card[][] {
  if (h.second) return [h.community, h.second];
  if (game(h.game).redRiver) return [h.community];
  return game(h.game).boards.map((b) => b.map((k) => h.community[k] ?? NONE).filter((c) => c !== NONE));
}

/** The cards that would have come if the hand had not ended early. */
export function rabbitCards(h: Hand): Card[] {
  if (h.phase !== "done" || h.result!.showdown) return [];
  const g = game(h.game), all = [...h.community], full = g.deal.reduce((a, b) => a + b);
  let k = 0;
  while (all.length < full || (g.redRiver && [1, 2].includes(suit(all.at(-1)!)))) all.push(h.deck[k++]);
  return all.slice(h.community.length);
}

function finish(h: Hand) {
  refund(h);
  h.phase = "done"; h.toAct = -1;
  const g = game(h.game), n = h.players.length;
  const showdown = live(h).length > 1;
  const all = entriesOf(h); // from here on, indexes are entries, not players
  const order = (e: number) => ((all[e].who - h.button - 1 + n) % n) * 10 + (all[e].split ?? 0); // odd chips go left of the button first
  const boards = boardsOf(h);
  const evalHand = (hole: Card[], b: number) =>
    g.omaha ? evaluateOmaha(hole, boards[b]) : evaluate([...hole, ...boards[b]]);
  const scores = all.map((e) => (showdown && !e.folded ? boards.map((_, b) => evalHand(e.cards, b)) : []));
  const ghostScores = showdown && h.ghost ? boards.map((_, b) => evalHand(h.ghost!.hole, b)) : null;
  const pots = buildPots(all);
  const r: Result = {
    showdown, pots: [], ghostPaid: [], bounty: null,
    shown: showdown ? live(h).map((p) => p.id) : [],
  };
  const best = (el: number[], b: number) => {
    const top = Math.max(...el.map((i) => scores[i][b]));
    return { top, who: el.filter((i) => scores[i][b] === top).sort((x, y) => order(x) - order(y)) };
  };
  const pay = (i: number, amount: number, board: number, hand: string, into: Win[]) => {
    const p = h.players[all[i].who];
    p.stack += amount;
    if (amount) into.push({ board, id: p.id, amount, hand, ...(hand && p.split ? { split: all[i].split } : {}) });
  };
  const jackpot = h.ghost?.stack ?? 0; // the stack at stake is what the ghost had before this hand

  const takers = new Set<string>(); // everyone who won any part of a contested pot
  for (const pot of pots) {
    const wins: Win[] = [];
    if (new Set(pot.eligible.map((i) => all[i].who)).size === 1) pay(pot.eligible[0], pot.amount, 0, "", wins); // nobody left to contest it
    else split(pot.amount, boards.length).forEach((share, b) => {
      const { top, who } = best(pot.eligible, b);
      const g = ghostScores ? ghostScores[b] : -1;
      const players = g > top ? [] : who;
      for (const i of players) takers.add(h.players[all[i].who].id);
      if (g >= top) takers.add(GHOST);
      const parts = split(share, players.length + (g >= top ? 1 : 0));
      players.forEach((i, k) => pay(i, parts[k], b, category(top), wins));
      if (g >= top) {
        const amount = parts[parts.length - 1];
        h.ghost!.stack += amount;
        if (amount) wins.push({ board: b, id: GHOST, amount, hand: category(g) });
      }
    });
    r.pots.push({ amount: pot.amount, wins });
  }

  // The ghost's stack goes only to someone who scoops: every board of every contested pot, no ties.
  if (jackpot && takers.size === 1 && !takers.has(GHOST)) {
    const w = h.players.find((p) => takers.has(p.id))!;
    h.ghost!.stack -= jackpot; w.stack += jackpot;
    r.ghostPaid.push({ board: 0, id: w.id, amount: jackpot, hand: "" });
  }

  // 2-7 bounty: two-card games only, sole winner of the main pot.
  const ids = new Set(r.pots[0]?.wins.map((w) => w.id));
  const w = ids.size === 1 ? h.players.find((p) => ids.has(p.id)) : undefined;
  if (h.bounty && g.hole === 2 && w && w.hole.map(rank).sort((a, b) => a - b).join() === "0,5") {
    const each: Record<string, number> = {};
    for (const p of h.players) if (p !== w) {
      const x = Math.min(h.bounty, p.stack);
      p.stack -= x; w.stack += x; each[p.id] = x;
    }
    r.bounty = { winner: w.id, each };
    if (!r.shown.includes(w.id)) r.shown.push(w.id);
  }
  h.result = r;
}
