export interface Contribution { total: number; folded: boolean }
export interface Pot { amount: number; eligible: number[] } // eligible = player indexes

/** Main pot first, then side pots. Assumes any uncalled bet was already refunded. */
export function buildPots(ps: Contribution[]): Pot[] {
  const levels = [...new Set(ps.filter((p) => !p.folded).map((p) => p.total))]
    .filter((x) => x > 0).sort((a, b) => a - b);
  const pots: Pot[] = [];
  let prev = 0;
  for (const lvl of levels) {
    let amount = 0;
    for (const p of ps) amount += Math.min(p.total, lvl) - Math.min(p.total, prev);
    pots.push({ amount, eligible: ps.flatMap((p, i) => (!p.folded && p.total >= lvl ? [i] : [])) });
    prev = lvl;
  }
  return pots;
}

/** Even split. Odd chips go one each to the earliest entries. */
export const split = (amount: number, n: number): number[] =>
  Array.from({ length: n }, (_, i) => Math.floor(amount / n) + (i < amount % n ? 1 : 0));
