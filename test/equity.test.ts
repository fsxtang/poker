import assert from "node:assert/strict";
import { test } from "node:test";
// @ts-expect-error plain browser JavaScript
import * as eq from "../public/equity.js";
import { evaluate, evaluateOmaha, parse, shuffled } from "../src/cards.ts";
import { act, legal, runout, startHand } from "../src/hand.ts";

const { rankHand, equities } = eq as {
  rankHand(cards: number[]): number;
  equities(x: { hands: number[][]; boards: number[][]; dead: number[]; omaha: boolean; redRiver: boolean }, samples?: number): number[];
};
const lcg = (seed: number) => (n: number) => { seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff; return Math.floor((seed / 0x80000000) * n); };
const spot = (hands: string[], board = "", more: object = {}) =>
  ({ hands: hands.map(parse), boards: [board ? parse(board) : []], dead: [] as number[], omaha: false, redRiver: false, ...more });
const near = (a: number, b: number, tol: number) => assert.ok(Math.abs(a - b) < tol, `${a} is not within ${tol} of ${b}`);

test("fast ranking orders hands exactly like the engine", () => {
  const rnd = lcg(3);
  for (let i = 0; i < 60000; i++) {
    const c = shuffled(rnd), n = 5 + (i % 7), a = c.slice(0, n), b = i % 3 ? c.slice(n, 2 * n) : [...c.slice(0, n - 1), c[n]];
    assert.equal(Math.sign(rankHand(a) - rankHand(b)), Math.sign(evaluate(a) - evaluate(b)));
  }
});
test("flop and turn are exact, checked by brute force with the engine", () => {
  const rnd = lcg(8);
  for (let i = 0; i < 60; i++) {
    const omaha = i % 2 === 0, size = omaha ? 4 : 2, c = shuffled(rnd), known = 3 + (i % 3 ? 1 : 0);
    const hands = [0, 1, 2].map((k) => c.slice(k * size, (k + 1) * size)), board = c.slice(20, 20 + known), dead = c.slice(30, 33);
    const deck = c.filter((x) => ![...hands.flat(), ...board, ...dead].includes(x));
    const boards = known === 4 ? deck.map((x) => [...board, x]) : deck.flatMap((x, j) => deck.slice(j + 1).map((y) => [...board, x, y]));
    const want = [0, 0, 0];
    for (const b of boards) {
      const s = hands.map((h) => (omaha ? evaluateOmaha(h, b) : evaluate([...h, ...b]))), top = Math.max(...s), n = s.filter((x) => x === top).length;
      s.forEach((x, k) => { if (x === top) want[k] += 1 / n / boards.length; });
    }
    equities({ hands, boards: [board], dead, omaha, redRiver: false }).forEach((x, k) => near(x, want[k], 1e-9));
  }
});
test("preflop sampling is close to the true answer over all 1.7 million boards", () => {
  const x = spot(["As Ah", "Kd Kc"]), [a, k] = x.hands, deck = Array.from({ length: 52 }, (_, i) => i).filter((c) => !x.hands.flat().includes(c));
  let win = 0, n = 0;
  for (let p = 0; p < 48; p++) for (let q = p + 1; q < 48; q++) for (let r = q + 1; r < 48; r++) for (let s = r + 1; s < 48; s++) for (let t = s + 1; t < 48; t++) {
    const b = [deck[p], deck[q], deck[r], deck[s], deck[t]], d = rankHand([...a, ...b]) - rankHand([...k, ...b]);
    win += d > 0 ? 1 : d === 0 ? 0.5 : 0; n++;
  }
  assert.equal(n, 1712304);
  near(equities(x)[0], win / n, 0.01);
});
test("shares add up to 1, two boards are averaged, dead cards matter", () => {
  near(equities(spot(["As Ah", "Kd Kc", "7h 2c"])).reduce((a, b) => a + b), 1, 1e-9);
  const x = spot(["As Ah 2c 3d", "Ks Kh 4c 5d"], "", { omaha: true, boards: [parse("Ad Ac 8h 9s Jc"), parse("Kd Kc 8s 9h Jd")] });
  assert.deepEqual(equities(x), [0.5, 0.5]);
  const last = spot(["As Ah", "Ks Kh"], "2c 7d 9s Jh");
  assert.ok(equities(last)[1] > 0);
  assert.equal(equities({ ...last, dead: parse("Kd Kc") })[1], 0);
});
test("red river matches the real engine playing it out", () => {
  const rnd = lcg(5), hands = ["Ah Kh", "7c 7s"].map(parse), front = hands.flat();
  let won = 0;
  const n = 20000;
  for (let i = 0; i < n; i++) {
    const h = startHand({ game: "redriver", button: 0, sb: 1, bb: 2, players: [{ id: "a", stack: 2520 }, { id: "b", stack: 2520 }], deck: [...front, ...shuffled(rnd).filter((c) => !front.includes(c))] });
    act(h, "a", { type: "raise", to: legal(h).raise!.max }); act(h, "b", { type: "call" });
    while (h.phase === "runout") runout(h);
    won += h.players[0].stack / 5040 / n;
  }
  near(equities({ hands, boards: [[]], dead: [], omaha: false, redRiver: true })[0], won, 0.02);
});
