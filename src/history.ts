// What is kept after a hand: a compact record for 24-hour replays, and running stats.
import { type GameId } from "./games.ts";
import { type Action, type Hand, type HandOptions, act, runout, startHand } from "./hand.ts";

/** Enough to play the hand again exactly. Holds the deck, so it must never leave the server as is. */
export const RULES = 2; // raise this when a rule change would make old hands replay differently
export interface Saved {
  v: number;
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
  return { v: RULES, options, actions, names, shown: h.result!.shown, won, net: Object.fromEntries(h.players.map((p) => [p.id, p.stack - p.start])) };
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

// Counters, not percentages, so hands and sessions can simply be added together.
// "Can" means the player had the chance, and is what the percentage is out of.
export const STATS = [
  "hands", "bb",                          // bb = net result in big blinds
  "pre", "vpip", "pfr",                   // pre = hands with a preflop decision, so walks and bomb pots don't count
  "threeBetCan", "threeBet",              // facing exactly one raise, by someone else
  "stealCan", "steal",                    // folded to them in the cutoff, button or small blind
  "foldStealCan", "foldSteal",            // in the blinds, facing only a steal
  "cbetCan", "cbet",                      // last preflop raiser, nobody has bet the flop yet
  "foldCbetCan", "foldCbet",              // facing only that bet
  "turnCbetCan", "turnCbet", "riverCbetCan", "riverCbet", // same player keeps betting
  "agg", "calls", "folds",                // postflop decisions
  "flops", "flopShowdowns",
  "showdowns", "showdownsWon",
] as const;
export type StatKey = typeof STATS[number];
export type Stat = Partial<Record<StatKey, number>>; // missing means 0
export type Stats = Record<string, Partial<Record<GameId, Stat>>>; // by player, then game

export function addStats(stats: Stats, h: Hand) {
  const n = h.players.length, r = h.result!;
  const add = (id: string, k: StatKey, x = 1) => {
    if (h.players.find((p) => p.id === id)!.start === undefined) return; // dealt before stats existed
    const s = ((stats[id] ??= {})[h.game] ??= {});
    s[k] = Math.round(((s[k] ?? 0) + x) * 100) / 100;
  };
  const acts = (street: number) => h.log.filter((l) => l.street === street && ["fold", "check", "call", "raise"].includes(l.type));

  let raiser: string | null = null; // last preflop raiser
  if (!h.bomb) {
    const seat = (id: string) => (h.players.findIndex((p) => p.id === id) - h.button + n) % n; // 0 = button
    const late = (id: string) => seat(id) === 0 || (n > 2 && seat(id) === 1) || (n > 3 && seat(id) === n - 1);
    const blind = (id: string) => (n === 2 ? seat(id) === 1 : seat(id) === 1 || seat(id) === 2);
    const straddled = h.log.some((l) => l.type === "straddle"); // no clean steal spots, so skip those
    const decided = new Set<string>(), paid = new Set<string>(), raised = new Set<string>();
    let raises = 0, opened = false, called = false, stealer: string | null = null;
    for (const { id, type, capped } of acts(0)) {
      if (raises === 1 && raiser !== id && !capped) { add(id, "threeBetCan"); if (type === "raise") add(id, "threeBet"); }
      if (!opened && !straddled && late(id)) {
        add(id, "stealCan");
        if (type === "raise") { add(id, "steal"); stealer = id; }
      } else if (stealer && stealer !== id && raises === 1 && !called && blind(id)) {
        add(id, "foldStealCan");
        if (type === "fold") add(id, "foldSteal");
      }
      decided.add(id);
      if (type === "call") { opened = called = true; paid.add(id); }
      if (type === "raise") { opened = true; raises++; raiser = id; paid.add(id); raised.add(id); }
    }
    for (const id of decided) add(id, "pre");
    for (const id of paid) add(id, "vpip");
    for (const id of raised) add(id, "pfr");
  }

  // Follow the preflop raiser street by street for as long as they keep betting first.
  const streets = [[1, "cbetCan", "cbet"], [2, "turnCbetCan", "turnCbet"], [3, "riverCbetCan", "riverCbet"]] as const;
  if (raiser) for (const [street, can, did] of streets) {
    const all = acts(street), k = all.findIndex((l) => l.id === raiser);
    if (k < 0 || all.slice(0, k).some((l) => l.type === "raise")) break;
    add(raiser, can);
    if (all[k].type !== "raise") break;
    add(raiser, did);
    if (street === 1) for (const l of all.slice(k + 1)) {
      add(l.id, "foldCbetCan");
      if (l.type === "fold") add(l.id, "foldCbet");
      if (l.type === "raise") break; // later players face a raise, not just the bet
    }
  }

  for (const l of h.log) if (l.street > 0) {
    if (l.type === "raise") add(l.id, "agg");
    if (l.type === "call") add(l.id, "calls");
    if (l.type === "fold") add(l.id, "folds");
  }
  const winners = new Set(r.pots.flatMap((p) => p.wins.map((w) => w.id)));
  const outEarly = new Set(acts(0).filter((l) => l.type === "fold").map((l) => l.id));
  for (const p of h.players) {
    add(p.id, "hands");
    add(p.id, "bb", (p.stack - p.start) / h.bb);
    const show = r.showdown && !p.folded;
    if (h.community.length >= 3 && !outEarly.has(p.id)) { add(p.id, "flops"); if (show) add(p.id, "flopShowdowns"); }
    if (show) { add(p.id, "showdowns"); if (winners.has(p.id)) add(p.id, "showdownsWon"); }
  }
}
