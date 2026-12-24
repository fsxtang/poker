// What is kept after a hand: a compact record for 24-hour replays, and running stats.
import { type GameId } from "./games.ts";
import { type Action, type Hand, type HandOptions, act, runout, startHand } from "./hand.ts";

/** Enough to play the hand again exactly. Holds the deck, so it must never leave the server as is. */
export interface Saved {
  options: HandOptions;
  actions: { id: string; action: Action }[];
  names: Record<string, string>;
  shown: string[];
  won: Record<string, number>;
  net: Record<string, number>;
}

export function record(h: Hand, options: HandOptions, names: Record<string, string>): Saved {
  const actions = h.log.flatMap((l): Saved["actions"] => {
    switch (l.type) {
      case "fold": case "check": return [{ id: l.id, action: { type: l.type } }];
      case "call": return [{ id: l.id, action: { type: "call", keep: l.keep } }];
      case "raise": return [{ id: l.id, action: { type: "raise", to: l.amount!, keep: l.keep } }];
      case "discard": return [{ id: l.id, action: { type: "discard", card: l.card! } }];
      case "twice": return [{ id: l.id, action: { type: "twice", yes: !!l.yes } }];
      case "pair": return [{ id: l.id, action: { type: "pair", hands: l.hands! } }];
      default: return []; // blinds, antes and refunds happen by themselves
    }
  });
  const won: Record<string, number> = {};
  for (const w of [...h.result!.pots.flatMap((p) => p.wins), ...h.result!.ghostPaid]) won[w.id] = (won[w.id] ?? 0) + w.amount;
  return { options, actions, names, shown: h.result!.shown, won, net: Object.fromEntries(h.players.map((p) => [p.id, p.stack - p.start])) };
}

/** Every state of the hand, one per action or street. */
export function replay(s: Saved): Hand[] {
  const h = startHand(s.options), out: Hand[] = [];
  const snap = () => out.push(structuredClone(h));
  const runAll = () => { while (h.phase === "runout") { runout(h); snap(); } };
  snap(); runAll();
  for (const { id, action } of s.actions) { act(h, id, action); snap(); runAll(); }
  out[out.length - 1].result!.shown = s.shown; // includes hands shown afterwards
  return out;
}

export interface Stat {
  hands: number;
  pre: number; vpip: number; pfr: number; // `pre` = hands that had preflop betting
  showdowns: number; showdownsWon: number;
  bb: number;                             // net result in big blinds
}
export type Stats = Record<string, Partial<Record<GameId, Stat>>>; // by player, then game

export function addStats(stats: Stats, h: Hand) {
  const winners = new Set(h.result!.pots.flatMap((p) => p.wins.map((w) => w.id)));
  for (const p of h.players) {
    if (p.start === undefined) continue; // dealt before stats existed
    const s = ((stats[p.id] ??= {})[h.game] ??= { hands: 0, pre: 0, vpip: 0, pfr: 0, showdowns: 0, showdownsWon: 0, bb: 0 });
    const pre = h.log.filter((l) => l.id === p.id && l.street === 0);
    s.hands++;
    if (!h.bomb) {
      s.pre++;
      if (pre.some((l) => l.type === "call" || l.type === "raise")) s.vpip++;
      if (pre.some((l) => l.type === "raise")) s.pfr++;
    }
    if (h.result!.showdown && !p.folded) { s.showdowns++; if (winners.has(p.id)) s.showdownsWon++; }
    s.bb = Math.round((s.bb + (p.stack - p.start) / h.bb) * 100) / 100;
  }
}
