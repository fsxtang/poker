// A second, deliberately slow and simple implementation used only to check the engine.
// It shares no code with src/: different hand ranking, and pots settled one layer at a time.
type C = number;

function five(cards: C[]): number[] {
  const r = cards.map((c) => Math.floor(c / 4) + 2).sort((a, b) => b - a);
  const flush = new Set(cards.map((c) => c % 4)).size === 1;
  let straight = 0;
  if (new Set(r).size === 5 && r[0] - r[4] === 4) straight = r[0];
  if (r.join() === "14,5,4,3,2") straight = 5;
  const groups = [...new Set(r)].map((x) => [r.filter((y) => y === x).length, x])
    .sort((a, b) => b[0] - a[0] || b[1] - a[1]);
  const shape = groups.map((g) => g[0]).join("");
  const ranks = groups.map((g) => g[1]);
  if (straight && flush) return [8, straight];
  if (shape === "41") return [7, ...ranks];
  if (shape === "32") return [6, ...ranks];
  if (flush) return [5, ...ranks];
  if (straight) return [4, straight];
  if (shape === "311") return [3, ...ranks];
  if (shape === "221") return [2, ...ranks];
  if (shape === "2111") return [1, ...ranks];
  return [0, ...ranks];
}
export function cmp(a: number[], b: number[]): number {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return 0;
}
function choose(xs: C[], k: number): C[][] {
  if (k === 0) return [[]];
  return xs.flatMap((x, i) => choose(xs.slice(i + 1), k - 1).map((r) => [x, ...r]));
}
export function bestHand(hole: C[], board: C[], omaha: boolean): number[] {
  const all = omaha
    ? choose(hole, 2).flatMap((h) => choose(board, 3).map((b) => [...h, ...b]))
    : choose([...hole, ...board], 5);
  return all.map(five).reduce((a, b) => (cmp(b, a) > 0 ? b : a));
}

export interface RefIn {
  who: number[]; // which player each hand belongs to
  put: number[]; folded: boolean[]; holes: C[][]; boards: C[][]; omaha: boolean;
  ghost: { hole: C[]; stack: number } | null;
}
/** Chips each hand gets back, plus the ghost's final stack. May be fractional. */
export function settle(x: RefIn): { back: number[]; ghost: number } {
  const n = x.put.length, back = new Array(n).fill(0);
  let ghost = x.ghost?.stack ?? 0;
  const alive = x.put.map((_, i) => i).filter((i) => !x.folded[i]);
  const owners = (xs: number[]) => new Set(xs.map((i) => x.who[i])).size;
  const showdown = owners(alive) > 1;
  const hands = x.holes.map((h, i) =>
    showdown && !x.folded[i] ? x.boards.map((b) => bestHand(h, b, x.omaha)) : []);
  const gh = showdown && x.ghost ? x.boards.map((b) => bestHand(x.ghost!.hole, b, x.omaha)) : null;
  const winners = (el: number[], b: number) =>
    el.filter((i) => el.every((j) => cmp(hands[i][b], hands[j][b]) >= 0));

  // Slice everyone's money at every distinct amount anyone put in, folded or not.
  const cuts = [...new Set(x.put)].filter((v) => v > 0).sort((a, b) => a - b);
  let prev = 0;
  const got = new Set<number | "ghost">(); // who won anything that was actually fought over
  for (const cut of cuts) {
    const payers = x.put.map((_, i) => i).filter((i) => x.put[i] >= cut);
    const money = (cut - prev) * payers.length;
    prev = cut;
    const el = payers.filter((i) => !x.folded[i]);
    if (owners(payers) === 1) { for (const i of payers) back[i] += cut - (cuts[cuts.indexOf(cut) - 1] ?? 0); continue; } // uncalled
    if (owners(el) === 1) { back[el[0]] += money; continue; }
    for (let b = 0; b < x.boards.length; b++) {
      const w = winners(el, b), share = money / x.boards.length;
      const g = gh ? cmp(gh[b], hands[w[0]][b]) : -1;
      if (g >= 0) got.add("ghost");
      if (g <= 0) for (const i of w) got.add(x.who[i]);
      if (g > 0) ghost += share;
      else {
        const k = w.length + (g === 0 ? 1 : 0);
        for (const i of w) back[i] += share / k;
        if (g === 0) ghost += share / k;
      }
    }
  }
  if (gh && got.size === 1 && !got.has("ghost")) { // one player took everything
    ghost -= x.ghost!.stack;
    back[alive.find((i) => got.has(x.who[i]))!] += x.ghost!.stack;
  }
  return { back, ghost };
}
