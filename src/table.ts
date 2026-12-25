// A table: seats, buy-ins, the ledger, timers, and everything that carries over between hands.
// Still plain JSON and no network. `now` is passed in, and `deadline` says when to call tick().
import { isMember } from "./auth.ts";
import { type Card, bestNow, describe, shuffled } from "./cards.ts";
import { GAMES, type GameId, game, ghostAllowed } from "./games.ts";
import { type Action, type Hand, type HandOptions, act, boardsOf, cardsFaceUp, defaultAction, legal, potTotal, rabbitCards, runout, startHand } from "./hand.ts";
import { type Saved, type Stats, addStats, record, replay } from "./history.ts";

export interface Config {
  game: GameId | "choice"; // "choice" = dealer's choice
  sb: number; bb: number; buyIn: number;
  seconds: number;     // per decision
  bank: number;        // extra seconds per player, refilled every 20 hands
  pause: number;       // seconds to look at a showdown
  bomb: boolean; ante: number; // ante is only used in bomb pots
  straddle: boolean;
  bounty: number;      // 2-7 bounty per player, 0 = off
  nit: number;         // nit game payment per player, 0 = off
  ghost: boolean;
  rabbit: boolean;     // let players see the cards that would have come after everyone folds
  twice: boolean;      // offer to run all-ins twice
  members: boolean;    // only people signed in with Discord can sit
}
export interface Seat { id: string; stack: number; out: boolean; ask: number; add: number; leaving: boolean; straddle: boolean; bank: number }
// `ask` = chips waiting for the host to approve, `add` = approved chips that arrive between hands.
export interface Table {
  config: Config;
  host: string;
  running: boolean;
  seats: (Seat | null)[];
  people: Record<string, { name: string; bought: number; cashed: number }>; // the ledger
  ghostStack: number;
  button: number;      // seat number
  handNo: number;
  hand: Hand | null;
  phase: "idle" | "choice" | "hand" | "between";
  lastGame: GameId;
  deadline: number | null;
  banking: string | null; // who is using their time bank
  nit: { players: string[]; holding: string[] } | null;
  // Spectators who see every hand. Asked, then approved by the host, then `watching` from the next deal.
  asked: string[]; approved: string[]; watching: string[];
  ranked: boolean;     // from the next deal, count hands toward lifetime stats
  handRanked: boolean; // whether the current hand counts; fixed when it is dealt
  reported: number;    // last hand sent to the lifetime leaderboard
  opening: HandOptions | null; // how the current hand started, for replays. Secret: holds the deck
  endedAt: number;     // when the last hand finished
  stats: Stats;
  rabbit: Card[] | null; // cards shown after the hand by rabbit hunting
  notes: string[];     // side results of the last hand, e.g. nit game payouts
}
export type Command =
  | { type: "sit"; seat?: number } | { type: "leave" } | { type: "sitOut"; out: boolean }
  | { type: "buy"; amount: number } | { type: "approveBuy"; id: string; amount: number; yes: boolean } | { type: "rabbit" }
  | { type: "straddle"; on: boolean } | { type: "run"; on: boolean }
  | { type: "config"; config: Partial<Config> } | { type: "choose"; game: GameId } | { type: "show" }
  | { type: "watch"; on: boolean } | { type: "allow"; id: string; yes: boolean }
  | { type: "act"; hand: number; step: number; action: Action };

const CHOICE_MS = 20_000, RUNOUT_MS = 2_000, TWICE_MS = 12_000;

export const newTable = (): Table => ({
  config: { game: "holdem", sb: 1, bb: 2, buyIn: 200, seconds: 30, bank: 60, pause: 7, bomb: false, ante: 4, straddle: false, bounty: 0, nit: 0, ghost: false, rabbit: true, twice: true, members: false },
  host: "", running: false, seats: Array(9).fill(null), people: {}, ghostStack: 0, button: -1,
  handNo: 0, hand: null, phase: "idle", lastGame: "holdem", deadline: null, banking: null, nit: null, asked: [], approved: [], watching: [], ranked: false, handRanked: false, reported: 0, opening: null, rabbit: null, endedAt: 0, stats: {}, notes: [],
});

/** Fill in anything added since this table was saved. */
export const upgrade = (t: Table): Table => ({
  ...newTable(), ...t, config: { ...newTable().config, ...t.config },
  seats: t.seats.map((s) => s && { ...s, ask: s.ask ?? 0, add: s.add ?? 0 }),
});

const seated = (t: Table) => t.seats.filter((s): s is Seat => !!s);
const seatOf = (t: Table, id: string) => seated(t).find((s) => s.id === id);
const inHand = (t: Table, id: string) => t.phase === "hand" && t.hand!.players.some((p) => p.id === id);
/** Everyone chooses at once: discards, pairing in split games, or running it twice. */
const choosing = (h: Hand) => h.phase === "discard" || h.phase === "pair" || h.phase === "twice";
const nameOf = (t: Table, id: string) => t.people[id]?.name ?? "?";

export function join(t: Table, id: string, name: string) {
  const clean = String(name).replace(/[\p{C}\s]+/gu, " ").trim().slice(0, 16);
  if (!clean) throw new Error("Pick a name");
  if (Object.entries(t.people).some(([k, p]) => k !== id && p.name.toLowerCase() === clean.toLowerCase()))
    throw new Error("That name is taken at this table");
  if (!t.people[id] && Object.keys(t.people).length >= 100) throw new Error("Table is full");
  t.people[id] ??= { name: clean, bought: 0, cashed: 0 };
  t.people[id].name = clean;
  t.host ||= id;
}

/** Signed-in people always go by their Discord name, with a number added if someone has it. */
export function joinMember(t: Table, id: string, name: string) {
  const base = name.replace(/[\p{C}\s]+/gu, " ").trim().slice(0, 13) || "Player";
  for (let n = 1; ; n++) try { return join(t, id, n === 1 ? base : `${base} ${n}`); } catch (e) { if (n > 100) throw e; }
}

/** Someone who was playing as a guest signed in: everything of theirs moves to the new id, even mid-hand. */
export function adopt(t: Table, guest: string, member: string): Table {
  if (!t.people[guest] || t.people[member]) return t;
  return JSON.parse(JSON.stringify(t).replaceAll(`"${guest}"`, `"${member}"`));
}

export function command(t: Table, id: string, c: Command, now: number, rnd: (n: number) => number) {
  if (!t.people[id]) throw new Error("Pick a name first");
  const seat = seatOf(t, id);
  const hostOnly = () => { if (id !== t.host) throw new Error("Only the host can do that"); };
  switch (c.type) {
    case "sit": {
      if (seat) { seat.leaving = false; break; }
      if (t.config.members && !isMember(id)) throw new Error("Sign in with Discord to sit at this table");
      const free = t.seats.findIndex((s) => !s);
      const k = Number.isInteger(c.seat) && t.seats[c.seat!] === null ? c.seat! : free;
      if (k < 0) throw new Error("No free seats");
      // Before the first hand, buy-ins are automatic. After that, the host approves newcomers and anyone coming back.
      const again = id !== t.host && (t.people[id].bought > 0 || t.handNo > 0), stack = again ? 0 : t.config.buyIn;
      t.seats[k] = { id, stack, out: false, ask: again ? t.config.buyIn : 0, add: 0, leaving: false, straddle: false, bank: t.config.bank * 1000 };
      t.people[id].bought += stack;
      stopWatching(t, id);
      break;
    }
    case "leave":
      if (!seat) break;
      seat.leaving = true;
      if (inHand(t, id)) autoPlay(t, now); else removeLeavers(t);
      break;
    case "sitOut": if (seat) seat.out = !!c.out; break;
    case "buy": {
      if (!seat) throw new Error("Sit down first");
      if (c.amount === 0) { seat.ask = seat.add = 0; break; } // changed their mind
      const room = t.config.buyIn - chips(t, id);
      if (room <= 0) throw new Error("You already have the full buy-in");
      if (!Number.isInteger(c.amount) || c.amount < 1 || c.amount > room) throw new Error(`Choose 1 to ${room}`);
      seat.out = false;
      [seat.ask, seat.add] = id === t.host ? [0, c.amount] : [c.amount, 0];
      break;
    }
    case "approveBuy": {
      hostOnly();
      const s = seatOf(t, c.id);
      if (!s?.ask || s.ask !== c.amount) throw new Error("That request changed");
      if (c.yes) s.add = s.ask;
      s.ask = 0;
      break;
    }
    case "rabbit": {
      if (!t.config.rabbit) throw new Error("Rabbit hunting is off");
      if (!canRabbit(t, id)) throw new Error("Nothing to see");
      t.rabbit = rabbitCards(t.hand!);
      if (t.deadline !== null) t.deadline = Math.max(t.deadline, now + 5_000);
      break;
    }
    case "straddle": if (seat) seat.straddle = !!c.on; break;
    case "run": hostOnly(); t.running = !!c.on; break;
    case "config": hostOnly(); t.config = validConfig({ ...t.config, ...c.config }); if (!t.config.nit) t.nit = null;
      if (c.config.bank !== undefined) for (const s of seated(t)) s.bank = t.config.bank * 1000;
      break;
    case "watch":
      if (!c.on) { stopWatching(t, id); break; }
      if (!isMember(id)) throw new Error("Sign in with Discord to watch all cards");
      if (seat) throw new Error("Leave your seat first");
      if (!t.asked.includes(id) && !t.approved.includes(id)) t.asked.push(id);
      break;
    case "allow":
      hostOnly();
      if (c.yes && t.asked.includes(c.id) && !seatOf(t, c.id)) { t.asked = t.asked.filter((x) => x !== c.id); t.approved.push(c.id); }
      else if (!c.yes) stopWatching(t, c.id);
      break;
    case "show": {
      const h = t.hand;
      if (!h?.result || (t.phase !== "between" && t.phase !== "idle") || !h.players.some((p) => p.id === id)) throw new Error("Nothing to show");
      if (!h.result.shown.includes(id)) h.result.shown.push(id);
      releaseNit(t);
      break;
    }
    case "choose":
      if (t.phase !== "choice" || t.seats[t.button]?.id !== id) throw new Error("Not your pick");
      if (!Object.hasOwn(GAMES, c.game)) throw new Error("Unknown game");
      deal(t, c.game, now, rnd);
      return;
    case "act":
      if (t.phase !== "hand" || c.hand !== t.handNo) throw new Error("That hand is over");
      // Discards happen at the same time, so only turns need the exact step (blocks double taps).
      if (t.hand!.phase === "bet" && c.step !== t.hand!.log.length) throw new Error("The action moved on");
      act(t.hand!, id, c.action);
      if (seat) seat.out = false;
      if (seat && t.banking === id) seat.bank = Math.max(0, t.deadline! - now);
      afterAction(t, now);
      return;
    default: throw new Error("Unknown command");
  }
  if (t.phase === "idle") begin(t, now, rnd);
}

const canRabbit = (t: Table, id: string | null) => t.config.rabbit && !t.rabbit && (t.phase === "between" || t.phase === "idle")
  && !!t.hand?.players.some((p) => p.id === id) && rabbitCards(t.hand).length > 0;

function stopWatching(t: Table, id: string) {
  for (const k of ["asked", "approved", "watching"] as const) t[k] = t[k].filter((x) => x !== id);
}

function validConfig(c: Config): Config {
  const int = (v: unknown, lo: number, hi: number, what: string) => {
    if (!Number.isInteger(v) || (v as number) < lo || (v as number) > hi) throw new Error(`${what} must be ${lo} to ${hi}`);
    return v as number;
  };
  if (c.game !== "choice" && !Object.hasOwn(GAMES, c.game)) throw new Error("Unknown game");
  const bb = int(c.bb, 1, 1e6, "Big blind");
  return {
    game: c.game, bb, sb: int(c.sb, 1, bb, "Small blind"), buyIn: int(c.buyIn, bb, 1e9, "Buy-in"),
    seconds: int(c.seconds, 5, 300, "Timer"), bank: int(c.bank, 0, 600, "Time bank"), pause: int(c.pause, 1, 60, "Pause"), ante: int(c.ante, 1, 1e9, "Ante"),
    bounty: int(c.bounty, 0, 1e9, "Bounty"), nit: int(c.nit, 0, 1e9, "Nit payment"),
    bomb: !!c.bomb, straddle: !!c.straddle, ghost: !!c.ghost, rabbit: !!c.rabbit, twice: !!c.twice, members: !!c.members,
  };
}

/** Call when `deadline` has passed. */
export function tick(t: Table, now: number, rnd: (n: number) => number) {
  if (t.deadline === null || now < t.deadline) return;
  if (t.phase === "between") begin(t, now, rnd);
  else if (t.phase === "choice") deal(t, t.lastGame, now, rnd);
  else if (t.phase === "hand") {
    const h = t.hand!;
    if (h.phase === "runout") runout(h);
    else {
      const s = h.phase === "bet" ? seatOf(t, h.players[h.toAct].id) : undefined;
      if (s && !s.out && !t.banking && s.bank > 0) { // normal time is up: start on the time bank
        t.banking = s.id; t.deadline = now + s.bank;
        return;
      }
      if (s) s.bank = t.banking ? 0 : s.bank;
      const late = choosing(h) ? h.players.filter((p) => p.mustDiscard) : [h.players[h.toAct]];
      const deciding = h.phase !== "twice"; // being all in and slow to vote is no reason to sit someone out
      for (const p of late) {
        if ((h.phase as Hand["phase"]) === "runout") break; // the first no already settled it
        act(h, p.id, defaultAction(h, p.id));
        const s = seatOf(t, p.id);
        if (s && deciding) s.out = true; // stops an absent player from slowing down the next hand
      }
    }
    afterAction(t, now);
  }
}

/** Play for anyone who already left the table. */
function autoPlay(t: Table, now: number) {
  const h = t.hand!, step = h.log.length;
  for (;;) {
    const gone = (id: string) => !!seatOf(t, id)?.leaving;
    const p = choosing(h) ? h.players.find((q) => q.mustDiscard && gone(q.id))
      : h.phase === "bet" && gone(h.players[h.toAct].id) ? h.players[h.toAct] : undefined;
    if (!p) break;
    act(h, p.id, defaultAction(h, p.id));
  }
  if (h.log.length !== step) afterAction(t, now);
}

function afterAction(t: Table, now: number) {
  const h = t.hand!;
  t.banking = null;
  autoPlay(t, now);
  if (t.phase !== "hand") return; // autoPlay finished the hand
  if (h.phase === "done") return endHand(t, now);
  // Simultaneous discards share one clock, so one player's discard must not restart it.
  const sameDiscard = choosing(h) && h.log.at(-1)?.type === h.phase && h.log.at(-1)?.street === h.street;
  if (!sameDiscard || t.deadline === null)
    t.deadline = now + (h.phase === "runout" ? RUNOUT_MS : h.phase === "twice" ? Math.min(TWICE_MS, t.config.seconds * 1000) : t.config.seconds * 1000);
}

function endHand(t: Table, now: number) {
  const h = t.hand!;
  for (const p of h.players) seatOf(t, p.id)!.stack += p.stack; // += because nit payments can arrive mid-hand
  if (h.ghost) t.ghostStack = h.ghost.stack;
  t.endedAt = now;
  addStats(t.stats, h);
  t.notes = [];
  if (t.config.nit) {
    t.nit ??= { players: h.players.map((p) => p.id), holding: h.players.map((p) => p.id) };
    releaseNit(t);
  }
  t.phase = "between";
  t.deadline = now + (h.result!.showdown ? t.config.pause : Math.min(5, t.config.pause)) * 1000;
}

/** Win a pot and show your hand to lose the nit button. Showdowns count as showing. */
function releaseNit(t: Table) {
  if (!t.nit) return;
  const r = t.hand!.result!, won = new Set(r.pots.flatMap((p) => p.wins.map((w) => w.id)));
  t.nit.holding = t.nit.holding.filter((id) => !(won.has(id) && r.shown.includes(id)));
  settleNit(t);
}

/** The last holder pays everyone else in the round, split evenly if they are short. */
function settleNit(t: Table, loser?: string) {
  if (!t.nit) return;
  const last = loser ?? (t.nit.holding.length === 1 ? t.nit.holding[0] : undefined);
  if (last) {
    const from = seatOf(t, last), to = t.nit.players.filter((id) => id !== last).flatMap((id) => seatOf(t, id) ?? []);
    if (from && to.length) {
      const each = Math.min(t.config.nit, Math.floor(from.stack / to.length));
      for (const s of to) { s.stack += each; from.stack -= each; }
      t.notes.push(`${nameOf(t, last)} is the nit and pays ${each} chips each`);
    }
  }
  if (last || t.nit.holding.length === 0) t.nit = null;
}

function removeLeavers(t: Table) {
  t.seats.forEach((s, i) => {
    if (!s?.leaving || inHand(t, s.id)) return;
    if (t.nit?.holding.includes(s.id)) settleNit(t, s.id);
    t.people[s.id].cashed += s.stack;
    t.seats[i] = null;
    if (s.id === t.host) t.host = seated(t).find((x) => !x.leaving)?.id ?? t.host;
  });
}

function begin(t: Table, now: number, rnd: (n: number) => number) {
  removeLeavers(t);
  for (const s of seated(t)) if (s.add) {
    const add = Math.min(s.add, Math.max(0, t.config.buyIn - s.stack)); // they may have won since asking
    s.stack += add; t.people[s.id].bought += add; s.add = 0;
  }
  const ready = (s: Seat | null) => !!s && s.stack > 0 && !s.out;
  if (!t.running || t.seats.filter(ready).length < 2) { t.phase = "idle"; t.deadline = null; return; }
  do t.button = (t.button + 1) % 9; while (!ready(t.seats[t.button]));
  if (t.config.game === "choice") { t.phase = "choice"; t.deadline = now + CHOICE_MS; }
  else deal(t, t.config.game, now, rnd);
}

function deal(t: Table, id: GameId, now: number, rnd: (n: number) => number) {
  const c = t.config, chooser = t.seats[t.button]?.id;
  const ps = seated(t).filter((s) => s.stack > 0 && (!s.out || s.id === chooser) && !s.leaving);
  if (ps.length < 2) { t.phase = "idle"; t.deadline = null; return; }
  const button = Math.max(0, ps.findIndex((s) => s.id === chooser));
  t.opening = {
    game: id, players: ps.map((s) => ({ id: s.id, stack: s.stack })), button,
    sb: c.sb, bb: c.bb, bomb: c.bomb, bombAnte: c.ante, bounty: c.bounty, twice: c.twice,
    straddle: c.straddle && ps.length > 2 && ps[(button + 3) % ps.length].straddle,
    ghostStack: c.ghost && ghostAllowed(id) ? t.ghostStack : null, deck: shuffled(rnd),
  };
  t.hand = startHand(t.opening);
  t.watching = t.approved.filter((x) => !seatOf(t, x)); // never in the middle of a hand
  t.handRanked = t.ranked;
  t.lastGame = id; t.handNo++; t.phase = "hand"; t.notes = []; t.rabbit = null;
  if (t.handNo % 20 === 0) for (const s of seated(t)) s.bank = c.bank * 1000;
  for (const p of ps) p.stack = 0; // chips live in the hand until it ends
  t.deadline = null;
  afterAction(t, now);
}

/** Chips a person has at the table right now. */
function chips(t: Table, id: string): number {
  const h = t.phase === "hand" ? t.hand!.players.find((p) => p.id === id) : undefined;
  return (h ? h.stack + h.total : 0) + (seatOf(t, id)?.stack ?? 0);
}
export function ledger(t: Table) {
  const rows = Object.entries(t.people).filter(([, p]) => p.bought > 0).map(([id, p]) => ({
    name: p.name, bought: p.bought, stack: chips(t, id), net: p.cashed + chips(t, id) - p.bought,
  })).sort((a, b) => b.net - a.net);
  const ghost = t.phase === "hand" && t.hand!.ghost ? t.hand!.ghost.stack : t.ghostStack;
  return { rows, ghost };
}

const HIDDEN = new Set(["discard", "pair", "twice", "uncalled"]); // log entries that are not public actions
/** A player's latest public action on this street. */
function lastAction(h: Hand, id: string): string | null {
  const now = h.log.filter((l) => l.street === h.street && !HIDDEN.has(l.type));
  const k = now.findLastIndex((l) => l.id === id);
  if (k < 0) return null;
  const opened = h.street === 0 || now.slice(0, k).some((l) => l.type === "raise");
  return now[k].type === "raise" && !opened ? "bet" : now[k].type;
}

/** The hand as `me` may see it. Built field by field, so nothing secret is sent unless listed here.
 *  `past` is for replays: cards that ended up shown are visible from the start.
 *  `all` is for approved spectators: every card except the deck. */
function viewHand(h: Hand, me: string | null, name: (id: string) => string, past?: { shown: string[]; showdown: boolean; end: Hand }, all = false) {
  const g = game(h.game), open = cardsFaceUp(h), mine = h.players.find((p) => p.id === me);
  const shown = past?.shown ?? h.result?.shown ?? [], showdown = past?.showdown ?? !!h.result?.showdown;
  const end = past?.end ?? h; // a replay must not reveal a hand that was folded later on
  const describeAll = (hole: Card[]) => boardsOf(h).map((b) => describe(bestNow(hole, b, g.omaha)));
  const splitMade = (c: Card[]) => { const m = describeAll(c); return m.length > 1 ? m.map((x) => x.split(",")[0]).join(" / ") : m[0]; };
  return {
    game: h.game, name: g.name, phase: h.phase, street: h.street, step: h.log.length, bomb: h.bomb, bb: h.bb,
    pot: h.phase === "done" ? h.result!.pots.reduce((s, p) => s + p.amount, 0) : potTotal(h), community: h.community, boards: boardsOf(h), twice: !!h.second,
    players: h.players.map((p, i) => {
      const visible = all || p.id === me || shown.includes(p.id) || (open && !p.folded);
      return {
        id: p.id, name: name(p.id), stack: p.stack, bet: p.bet, folded: p.folded, button: i === h.button,
        turn: i === h.toAct || (choosing(h) && p.mustDiscard),
        cards: visible && p.hole.length && (all || p.id === me || !g.split) ? p.hole as Card[] : null, count: p.hole.length,
        // Split games: a hand folded along the way stays hidden even if the player's others are shown down.
        split: p.split && (h.phase !== "pair" || (p.id === me && !p.mustDiscard)) ? p.split.map((s, k) => {
          const e = end.players[i], ended = e.split![k].folded;
          const see = all || p.id === me || (visible && (!ended || e.folded || (!showdown && !open)));
          return { cards: see ? s.cards as Card[] : null, folded: s.folded, made: see && s.cards.length ? splitMade(s.cards) : null };
        }) : null,
        // Discards are face up, but only once everyone has made theirs.
        discards: h.log.flatMap((l) => l.type === "discard" && l.id === p.id
          && (all || p.id === me || h.phase !== "discard" || l.street !== h.street) ? [l.card!] : []),
        did: lastAction(h, p.id),
        made: visible && p.hole.length && !g.split && (!p.folded || h.result?.shown.includes(p.id)) ? describeAll(p.hole) : [],
      };
    }),
    ghost: h.ghost && {
      stack: h.ghost.stack, count: h.ghost.hole.length, cards: all || showdown ? h.ghost.hole as Card[] : null,
      made: all || showdown ? describeAll(h.ghost.hole) : [],
    },
    // One entry per number of hands kept: [keep 1, keep 2, ...]. Only split games have more than one.
    legal: !past && h.phase === "bet" && mine && h.players[h.toAct] === mine
      ? Array.from({ length: mine.split ? mine.split.filter((s) => !s.folded).length : 1 }, (_, k) => legal(h, k + 1)) : null,
    mustDiscard: !past && !!mine?.mustDiscard,
    result: h.result,
    last: h.log.filter((l) => !HIDDEN.has(l.type)).slice(-1).map((l) => ({ id: l.id, type: l.type, amount: l.amount })),
  };
}

/** Everything `me` may see. */
export function view(t: Table, me: string | null, online: Set<string>, now: number) {
  const all = !!me && t.watching.includes(me) && !seatOf(t, me) && !t.hand?.players.some((p) => p.id === me);
  const who = (ids: string[]) => ids.map((id) => ({ id, name: nameOf(t, id) }));
  const hand = t.hand && viewHand(t.hand, me, (id) => nameOf(t, id), undefined, all);
  return {
    me, joined: !!me && !!t.people[me], host: t.host, config: t.config, running: t.running, phase: t.phase, handNo: t.handNo, hand,
    chooser: t.phase === "choice" ? t.seats[t.button]?.id ?? null : null,
    seats: t.seats.map((s) => s && {
      id: s.id, name: nameOf(t, s.id), stack: inHand(t, s.id) ? null : s.stack, out: s.out, leaving: s.leaving,
      online: online.has(s.id), guest: !isMember(s.id), nit: !!t.nit?.holding.includes(s.id),
      ...(s.id === me ? { straddle: s.straddle, ask: s.ask, add: s.add, room: Math.max(0, t.config.buyIn - chips(t, s.id)), bank: s.bank } : {}),
    }),
    watching: [...online].filter((id) => t.people[id] && !seatOf(t, id)).map((id) => nameOf(t, id)),
    ranked: t.ranked, all, allCards: t.watching.map((id) => nameOf(t, id)),
    myWatch: !me ? null : t.watching.includes(me) ? "on" : t.approved.includes(me) ? "next" : t.asked.includes(me) ? "asked" : null,
    asked: me === t.host ? who(t.asked) : [], approved: me === t.host ? who(t.approved) : [],
    buys: me === t.host ? seated(t).filter((s) => s.ask).map((s) => ({ id: s.id, name: nameOf(t, s.id), amount: s.ask, guest: !isMember(s.id), first: t.people[s.id].bought === 0 })) : [],
    rabbit: t.rabbit, canRabbit: canRabbit(t, me),
    ledger: ledger(t), notes: t.notes, banking: t.banking,
    left: t.deadline === null ? null : Math.max(0, t.deadline - now), // ms, so client clocks don't matter
  };
}
export type View = ReturnType<typeof view>;

export const saveHand = (t: Table): Saved | null => t.hand?.result && t.opening
  ? record(t.hand, t.opening, Object.fromEntries(t.hand.players.map((p) => [p.id, nameOf(t, p.id)]))) : null;

/** A past hand, step by step, showing only `me`'s cards and whatever was shown. */
export function viewReplay(s: Saved, me: string | null) {
  const states = replay(s), past = { shown: s.shown, showdown: states.at(-1)!.result!.showdown, end: states.at(-1)! };
  return states.map((h) => viewHand(h, me, (id) => s.names[id] ?? "?", past));
}
export const viewStats = (t: Table) => Object.entries(t.stats).map(([id, games]) => ({ name: nameOf(t, id), games }));
