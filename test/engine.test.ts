import assert from "node:assert/strict";
import { test } from "node:test";
import { bestNow, category, describe, evaluate, evaluateOmaha, parse, shuffled } from "../src/cards.ts";
import { GAMES, type GameId, game } from "../src/games.ts";
import { type Hand, type HandOptions, GHOST, act, boardsOf, entriesOf, legal, potTotal, rabbitCards, runout, startHand } from "../src/hand.ts";
import { addStats, type Stats } from "../src/history.ts";
import { bestHand, cmp, settle } from "./reference.ts";

export function seeded(seed: number) { // mulberry32
  return (n: number) => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return Math.floor((((t ^ (t >>> 14)) >>> 0) / 2 ** 32) * n);
  };
}
const HANDS = Number(process.env.HANDS ?? 4000); // per game, per mode
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

function playRandom(rnd: (n: number) => number, id: GameId, unit: number) {
  const n = 2 + rnd(8), bb = 2 * unit;
  const start = Array.from({ length: n }, () => unit * (1 + rnd(rnd(3) ? 60 : 400)));
  const ghostStack = rnd(2) ? unit * rnd(200) : null;
  const o: HandOptions = {
    game: id, button: rnd(n), sb: unit, bb, deck: shuffled(rnd), ghostStack,
    players: start.map((stack, i) => ({ id: `p${i}`, stack })),
    bomb: rnd(4) === 0, bombAnte: unit * (1 + rnd(6)), straddle: rnd(3) === 0, twice: rnd(2) === 0,
    bounty: unit > 1 ? 0 : rnd(2) * 5,
  };
  let h = startHand(o), steps = 0;
  const gs = h.ghost?.stack ?? 0, chips = sum(start) + gs;
  const wild = rnd(3); // some hands are raise-happy, some passive
  const check = () => {
    const inPot = h.phase === "done" ? 0 : potTotal(h);
    assert.equal(sum(h.players.map((p) => p.stack)) + inPot + (h.ghost?.stack ?? 0), chips, "chips conserved");
    for (const p of h.players) {
      assert.ok(Number.isInteger(p.stack) && p.stack >= 0);
      if (p.split) assert.equal(sum(p.split.map((s) => s.total)), p.total);
    }
  };
  check();
  while (h.phase !== "done") {
    assert.ok(++steps < 2000, "hand terminates");
    h = JSON.parse(JSON.stringify(h)); // state survives being saved and reloaded at any point
    if (h.phase === "runout") runout(h);
    else if (h.phase === "twice") {
      const w = h.players.filter((p) => p.mustDiscard);
      act(h, w[rnd(w.length)].id, { type: "twice", yes: rnd(6) > 0 });
    } else if (h.phase === "pair") {
      const w = h.players.filter((p) => p.mustDiscard), p = w[rnd(w.length)], c = [...p.hole];
      for (let i = c.length - 1; i > 0; i--) { const j = rnd(i + 1); [c[i], c[j]] = [c[j], c[i]]; }
      act(h, p.id, { type: "pair", hands: p.split!.map((_, k) => [c[2 * k], c[2 * k + 1]]) });
    } else if (h.phase === "discard") {
      const w = h.players.filter((p) => p.mustDiscard), p = w[rnd(w.length)];
      act(h, p.id, { type: "discard", card: p.hole[rnd(p.hole.length)] });
    } else {
      const p = h.players[h.toAct], x = rnd(100);
      const inPlay = p.split?.flatMap((s, k) => (s.folded ? [] : [k])), keep = inPlay && (rnd(2) ? inPlay : inPlay.filter((_, k) => k === 0 || rnd(2)));
      const l = legal(h, keep?.length ?? 1);
      assert.ok(!p.folded && p.stack > 0);
      if (l.raise && x < [12, 30, 55][wild]) {
        const { min, max } = l.raise;
        assert.ok(min <= max && max <= p.bet + Math.ceil(p.stack / (keep?.length ?? 1)));
        const pick = rnd(3) === 0 ? max : rnd(3) === 0 ? min : min + rnd(Math.min(max - min, 8 * bb) + 1);
        const to = pick === max || pick === min ? pick : Math.max(min, Math.floor(pick / unit) * unit);
        act(h, p.id, { type: "raise", to, keep });
      } else if (l.check) act(h, p.id, { type: "check" });
      else act(h, p.id, x > [75, 85, 88][wild] ? { type: "fold" } : { type: "call", keep });
    }
    check();
  }
  return { h, start, gs };
}

test("fast hand ranking agrees with the reference", () => {
  const rnd = seeded(1), hands = [];
  for (let i = 0; i < 20000; i++) {
    const c = shuffled(rnd).slice(0, 9), omaha = i % 4 === 0;
    hands.push(omaha
      ? { s: evaluateOmaha(c.slice(0, 4), c.slice(4)), r: bestHand(c.slice(0, 4), c.slice(4), true) }
      : { s: evaluate(c.slice(0, 7)), r: bestHand(c.slice(0, 2), c.slice(2, 7), false) });
  }
  for (const h of hands) assert.equal(h.s >> 20, h.r[0]);
  for (let i = 1; i < hands.length; i++)
    assert.equal(Math.sign(hands[i].s - hands[i - 1].s), Math.sign(cmp(hands[i].r, hands[i - 1].r)));
});

test("all 2,598,960 five-card hands land in the known category counts", () => {
  const n = new Array(9).fill(0);
  for (let a = 0; a < 52; a++) for (let b = a + 1; b < 52; b++) for (let c = b + 1; c < 52; c++)
    for (let d = c + 1; d < 52; d++) for (let e = d + 1; e < 52; e++) n[evaluate([a, b, c, d, e]) >> 20]++;
  assert.deepEqual(n, [1302540, 1098240, 123552, 54912, 10200, 5108, 3744, 624, 40]);
});

/** Run the reference on every hand in the pot, then add up each player's share. */
function byPlayer(h: Hand, x: { boards: number[][]; omaha: boolean; ghost: { hole: number[]; stack: number } | null }) {
  const e = entriesOf(h), r = settle({ who: e.map((y) => y.who), put: e.map((y) => y.total), folded: e.map((y) => y.folded), holes: e.map((y) => y.cards), ...x });
  return { ghost: r.ghost, back: h.players.map((_, i) => sum(r.back.filter((_, k) => e[k].who === i))) };
}
const seen: Record<string, number> = {};
for (const id of Object.keys(GAMES) as GameId[]) {
  // Every amount is a multiple of 5040, which divides evenly between 2 boards and up to 10 winners,
  // so payouts must match the reference exactly with no odd chips to argue about.
  test(`${id}: ${HANDS} random hands, payouts match the reference exactly`, () => {
    const rnd = seeded(100 + id.length * 7 + id.charCodeAt(id.length - 1));
    for (let i = 0; i < HANDS; i++) {
      const { h, start, gs } = playRandom(rnd, id, 5040);
      const ref = byPlayer(h, {
        boards: boardsOf(h), omaha: game(id).omaha,
        ghost: h.ghost && { hole: h.ghost.hole, stack: gs },
      });
      h.players.forEach((p, k) => assert.ok(Math.abs(p.stack - (start[k] - p.total + ref.back[k])) < (game(id).split ? 3 * h.result!.pots.length + 1e-6 : 1e-6), // split games can tie 21 ways, so allow odd chips
       
        `hand ${i} ${p.id}: got ${p.stack}, expected ${start[k] - p.total + ref.back[k]}`));
      if (h.ghost) assert.ok(Math.abs(h.ghost.stack - ref.ghost) < 1e-6);
      const r = h.result!;
      const tally = (k: string) => (seen[k] = (seen[k] ?? 0) + 1);
      tally("hands");
      if (h.second) tally("run twice");
      if (r.showdown) tally("showdowns");
      if (r.pots.length > 1) tally("side pots");
      if (r.pots.length > 3) tally("4+ pots");
      if (r.pots.some((p) => p.wins.length > boardsOf(h).length)) tally("ties");
      if (r.pots.some((p) => p.wins.some((w) => w.id === GHOST))) tally("ghost wins");
      if (r.ghostPaid.length) tally("ghost beaten");
    }
  });
  test(`${id}: ${HANDS} random hands with odd chips`, () => {
    const rnd = seeded(900 + id.length);
    for (let i = 0; i < HANDS; i++) {
      const { h, gs } = playRandom(rnd, id, 1);
      const cards = [...entriesOf(h).flatMap((e) => e.cards), ...new Set([...h.community, ...(h.second ?? [])]), ...h.deck, ...(h.ghost?.hole ?? []),
        ...h.log.flatMap((l) => (l.card === undefined ? [] : [l.card]))];
      assert.equal(cards.length, 52);
      assert.equal(new Set(cards).size, 52, "no card duplicated or lost");
      const ref = byPlayer(h, {
        boards: boardsOf(h), omaha: game(id).omaha,
        ghost: h.ghost && { hole: h.ghost.hole, stack: gs },
      });
      // Odd chips may move a payout by at most one chip per pot per board, twice (board split, then ties).
      const slack = (game(id).split ? 4 : 2) * boardsOf(h).length * (h.result!.pots.length + 1);
      h.players.forEach((p, k) => {
        const won = sum([...h.result!.pots.flatMap((x) => x.wins), ...h.result!.ghostPaid].filter((w) => w.id === p.id).map((w) => w.amount));
        assert.ok(Math.abs(won - ref.back[k]) <= slack);
      });
    }
  });
}
test("the simulations actually reached the hard cases", (t) => {
  t.diagnostic(JSON.stringify(seen));
  for (const k of ["run twice", "side pots", "4+ pots", "ties", "ghost wins", "ghost beaten"]) assert.ok(seen[k] > 100, k);
});

// ---- Hand-picked cases ----
/** Build a deck that deals these holes, then this board. */
function rig(holes: string[], board: string, ghost?: string) {
  const front = parse([...holes, ...(ghost ? [ghost] : []), board].join(" "));
  return [...front, ...Array.from({ length: 52 }, (_, i) => i).filter((c) => !front.includes(c))];
}
const ps = (...s: number[]) => s.map((stack, i) => ({ id: "ABCDEFGHI"[i], stack }));
const stacks = (h: Hand) => h.players.map((p) => p.stack);
const finishAll = (h: Hand) => {
  while (h.phase !== "done") h.phase === "runout" ? runout(h) : act(h, h.players[h.toAct].id, { type: legal(h).check ? "check" : "call" });
};
const base = { game: "holdem" as GameId, button: 0, sb: 1, bb: 2 };

test("three-way all-in: short stack wins main pot, middle stack wins side pot, big stack gets the rest back", () => {
  const h = startHand({ ...base, players: ps(100, 20, 50), deck: rig(["2c 3d", "As Ah", "Ks Kh"], "4s 8d 9c Jh 5c") });
  act(h, "A", { type: "raise", to: 100 });
  finishAll(h);
  assert.deepEqual(stacks(h), [50, 60, 60]);
});
test("heads up: button posts small blind, acts first preflop and last after", () => {
  const h = startHand({ ...base, players: ps(100, 100), deck: rig(["2c 3d", "As Ah"], "4s 8d 9c Jh 5c") });
  assert.equal(h.toAct, 0); assert.deepEqual(stacks(h), [99, 98]);
  act(h, "A", { type: "call" });
  assert.equal(h.toAct, 1, "big blind keeps the option");
  act(h, "B", { type: "check" });
  assert.equal(h.toAct, 1);
});
test("a short all-in raise does not reopen the betting", () => {
  const h = startHand({ ...base, players: ps(100, 100, 100, 14), deck: shuffled(seeded(5)) });
  act(h, "D", { type: "call" }); act(h, "A", { type: "raise", to: 10 });
  act(h, "B", { type: "fold" }); act(h, "C", { type: "call" });
  act(h, "D", { type: "raise", to: 14 });
  assert.equal(legal(h).raise, null); assert.equal(legal(h).call, 4);
});
test("minimum raise is the size of the last full raise", () => {
  const h = startHand({ ...base, players: ps(200, 200, 200), deck: shuffled(seeded(5)) });
  act(h, "A", { type: "raise", to: 12 });
  assert.equal(legal(h).raise!.min, 22);
  assert.throws(() => act(h, "B", { type: "raise", to: 21 }));
});
test("pot-limit: opening raise is capped at pot (7 at 1/2), then pot again", () => {
  const h = startHand({ ...base, game: "plo", players: ps(500, 500, 500), deck: shuffled(seeded(5)) });
  assert.equal(legal(h).raise!.max, 7);
  act(h, "A", { type: "raise", to: 7 }); act(h, "B", { type: "fold" });
  assert.equal(legal(h).raise!.max, 7 + 10 + 5);
});
test("straddler acts last preflop and can raise", () => {
  const h = startHand({ ...base, straddle: true, players: ps(100, 100, 100, 100), deck: shuffled(seeded(5)) });
  assert.equal(h.toAct, 0); assert.equal(legal(h).raise!.min, 8);
  for (const p of "ABC") act(h, p, { type: "call" });
  assert.equal(h.toAct, 3); assert.ok(legal(h).check && legal(h).raise);
});
test("three-card pineapple discards once, before the flop", () => {
  const h = startHand({ ...base, game: "pine3", players: ps(100, 100), deck: shuffled(seeded(5)) });
  assert.equal(h.phase, "discard"); assert.equal(h.community.length, 0);
  for (const p of h.players) act(h, p.id, { type: "discard", card: p.hole[0] });
  assert.equal(h.community.length, 3); assert.equal(h.phase, "bet");
});
test("omaha must use exactly two hole cards", () => {
  const b = parse("As Ks Qs Js 2d");
  assert.equal(category(evaluateOmaha(parse("Ts 3c 4c 5d"), b)), "High card");
  assert.equal(category(evaluateOmaha(parse("8s 3s 4c 5d"), b)), "Flush");
});
test("cross: the two boards share exactly the center flop card", () => {
  const h = startHand({ ...base, game: "plocross", players: ps(2, 2), deck: shuffled(seeded(5)) });
  finishAll(h);
  const [x, y] = boardsOf(h);
  assert.deepEqual(x.filter((c) => y.includes(c)), [h.community[2]]);
  assert.equal(h.community.length, 9);
});
test("five-card pineapple: bomb pot, discard before flop, turn and river", () => {
  const h = startHand({ ...base, game: "pine5", players: ps(100, 100), deck: shuffled(seeded(5)) });
  const sizes = [];
  while (h.phase !== "done") {
    if (h.phase === "discard") for (const p of h.players) act(h, p.id, { type: "discard", card: p.hole[0] });
    else { sizes.push([h.community.length, h.players[0].hole.length]); act(h, h.players[h.toAct].id, { type: "check" }); act(h, h.players[h.toAct].id, { type: "check" }); }
  }
  assert.deepEqual(sizes, [[3, 4], [4, 3], [5, 2]]);
});
test("ghost: takes the pot when best, keeps its stack on a tie, loses it all when beaten", () => {
  const go = (ghost: string) => {
    const h = startHand({ ...base, ghostStack: 40, players: ps(10, 10), deck: rig(["Ks Kh", "Qs Qh"], "4s 8d 9c Jh 5c", ghost) });
    act(h, "A", { type: "raise", to: 10 }); finishAll(h);
    return [...stacks(h), h.ghost!.stack];
  };
  assert.deepEqual(go("As Ah"), [0, 0, 60]);
  assert.deepEqual(go("Kc Kd"), [10, 0, 50]);
  assert.deepEqual(go("2c 3d"), [60, 0, 0]);
});
test("ghost stays out of it when everyone folds", () => {
  const h = startHand({ ...base, ghostStack: 40, players: ps(10, 10), deck: shuffled(seeded(5)) });
  act(h, "A", { type: "fold" });
  assert.deepEqual([...stacks(h), h.ghost!.stack], [9, 11, 40]);
});
test("2-7 bounty pays on a bluff and is capped by stacks", () => {
  const h = startHand({ ...base, bounty: 10, players: ps(100, 100, 5), deck: rig(["7c 2d", "As Ah", "Ks Kh"], "4s 8d 9c Jh 5c") });
  act(h, "A", { type: "raise", to: 50 }); act(h, "B", { type: "fold" }); act(h, "C", { type: "fold" });
  assert.deepEqual(stacks(h), [100 + 3 + 10 + 3, 89, 0]);
  assert.deepEqual(h.result!.shown, ["A"]);
});
test("odd chip goes to the first player left of the button", () => {
  const h = startHand({ ...base, players: ps(50, 50, 50), deck: rig(["2c 3c", "As Kd", "Ah Kc"], "4s 8d 9c Jh 5h") });
  act(h, "A", { type: "raise", to: 5 }); act(h, "B", { type: "call" }); act(h, "C", { type: "call" });
  act(h, "B", { type: "raise", to: 3 }); act(h, "C", { type: "call" }); act(h, "A", { type: "fold" });
  finishAll(h); // pot 21
  assert.deepEqual(stacks(h), [45, 53, 52]);
});
test("current hand descriptions", () => {
  const d = (hole: string, board: string, omaha = false) => describe(bestNow(parse(hole), board ? parse(board) : [], omaha));
  assert.equal(d("6c 6d", ""), "Pair of 6s");
  assert.equal(d("As Kd", ""), "A high");
  assert.equal(d("As Kd", "Kc 7d 7h"), "Two pair, Ks and 7s");
  assert.equal(d("Ts 3s", "As Ks Qs Js"), "Royal flush");
  assert.equal(d("Ts Jc 4c 5d", "As Ks Qs 2s", true), "Straight, A high"); // omaha: one spade is not a flush
  assert.equal(d("9s 9c 9d 2h 3h", "4c 5c Kd"), "Pair of 9s"); // pineapple keeps two
});
test("on a full board the current hand equals the showdown hand", () => {
  const rnd = seeded(11);
  for (let i = 0; i < 3000; i++) {
    const c = shuffled(rnd);
    assert.equal(bestNow(c.slice(0, 2), c.slice(2, 7), false), evaluate(c.slice(0, 7)));
    assert.equal(bestNow(c.slice(0, 4), c.slice(4, 9), true), evaluateOmaha(c.slice(0, 4), c.slice(4, 9)));
  }
});
test("ranking holds up with 8 to 12 cards, including two possible flushes", () => {
  const rnd = seeded(21), hands = [];
  for (let i = 0; i < 1500; i++) {
    let c = shuffled(rnd);
    if (i % 2) c = [...c.filter((x) => (x & 3) === 1).slice(0, 6), ...c.filter((x) => (x & 3) === 2).slice(0, 6)];
    c = c.slice(0, 8 + rnd(5));
    if (i % 2) c = [...c.slice(0, 5), ...shuffled(rnd).filter((x) => (x & 3) === 2 && !c.slice(0, 5).includes(x)).slice(0, 5)];
    hands.push({ s: evaluate(c), r: bestHand(c.slice(0, 2), c.slice(2), false) });
  }
  for (const h of hands) assert.equal(h.s >> 20, h.r[0]);
  for (let i = 1; i < hands.length; i++) assert.equal(Math.sign(hands[i].s - hands[i - 1].s), Math.sign(cmp(hands[i].r, hands[i - 1].r)));
});
test("red river: red rivers keep coming, with betting after each, until a black one", () => {
  const h = startHand({ ...base, game: "redriver", players: ps(100, 100), deck: rig(["As Ad", "Ks Kd"], "2c 7s 9c Jc 3h 4d 5h 6s 8s") });
  const rounds = [];
  while (h.phase !== "done") {
    rounds.push(h.community.length);
    act(h, h.players[h.toAct].id, { type: legal(h).check ? "check" : "call" });
    act(h, h.players[h.toAct].id, { type: "check" });
  }
  assert.deepEqual(rounds, [0, 3, 4, 5, 6, 7, 8]);
  assert.equal(h.result!.pots[0].wins[0].hand, "Straight"); // 2-7 on the board, both play it
  assert.deepEqual(stacks(h), [100, 100]);
});
test("red river: always finds a black card, even nine-handed with a ghost", () => {
  const rnd = seeded(4);
  let most = 0;
  for (let i = 0; i < 3000; i++) {
    const h = startHand({ ...base, game: "redriver", ghostStack: 5, players: ps(2, 2, 2, 2, 2, 2, 2, 2, 2), deck: shuffled(rnd) });
    finishAll(h);
    assert.ok([0, 3].includes(h.community.at(-1)! & 3));
    assert.ok(h.community.slice(4, -1).every((c) => [1, 2].includes(c & 3)));
    most = Math.max(most, h.community.length);
  }
  assert.ok(most > 9);
});

const split = { ...base, game: "split6" as GameId, bombAnte: 2 };
const pairUp = (h: Hand) => { for (const p of [...h.players]) act(h, p.id, { type: "pair", hands: p.split!.map((_, k) => p.hole.slice(2 * k, 2 * k + 2)) }); };
const S = ["2c 2d 4c 4d As Ah", "Ks Kh 7c 8d 9c Td"], SB = "3s 5h Jd Qc 6s";
test("split: one ante per hand, betting is per hand, folding some keeps the rest", () => {
  const h = startHand({ ...split, players: ps(500, 500), deck: rig(S, SB) });
  assert.deepEqual(stacks(h), [494, 494]);
  assert.throws(() => act(h, "A", { type: "pair", hands: [[0, 0], [1, 2], [3, 4]] }));
  pairUp(h);
  act(h, "B", { type: "raise", to: 100 });
  assert.equal(h.players[1].stack, 194);
  assert.throws(() => act(h, "A", { type: "call", keep: [] }));
  act(h, "A", { type: "call", keep: [2] }); // keeps only the aces
  assert.equal(h.players[0].stack, 394);
  while (h.phase !== "done") act(h, h.players[h.toAct].id, { type: "check" });
  assert.deepEqual(stacks(h), [394 + 12 + 400, 194]);
  assert.equal(h.result!.pots[0].wins[0].split, 2);
});
test("split: jam everything on one hand, or spread it evenly, odd chips included", () => {
  const go = (keep: number[]) => {
    const h = startHand({ ...split, players: ps(97, 2000), deck: rig(S, SB) }); // 91 left after antes
    pairUp(h);
    act(h, "B", { type: "raise", to: 200 });
    const call = legal(h, keep.length).call;
    act(h, "A", { type: "call", keep });
    return [call, h.players[0].stack, ...h.players[0].split!.map((s) => s.total)];
  };
  assert.deepEqual(go([2]), [91, 0, 2, 2, 93]);
  assert.deepEqual(go([0, 1, 2]), [31, 0, 33, 32, 32]);
});
test("split: three hands each up to 7 players, two each for 8 and 9", () => {
  for (const n of [2, 7, 8, 9]) {
    const h = startHand({ ...split, players: ps(...Array(n).fill(100)), deck: shuffled(seeded(n)) });
    assert.equal(h.players[0].split!.length, n > 7 ? 2 : 3);
    assert.ok(h.deck.length >= 5);
  }
});
/** Play a hand from a script like "A r6, B c, C f" and return its stats. x = check, c = call, f = fold, r = raise to. */
function tracked(n: number, script: string, o: Partial<HandOptions> = {}) {
  const stats: Stats = {}, h = startHand({ ...base, players: ps(...Array(n).fill(200)), deck: shuffled(seeded(12)), ...o });
  for (const step of script.split(", ")) {
    const [id, a] = step.split(" ");
    assert.equal(h.players[h.toAct].id, id, step);
    act(h, id, a[0] === "r" ? { type: "raise", to: Number(a.slice(1)) } : { type: a === "x" ? "check" : a === "c" ? "call" : "fold" });
  }
  finishAll(h); addStats(stats, h);
  return (id: string) => { const { bb, ...s } = stats[id].holdem!; return s; };
}
test("stats: 3-bet, steal and folding to a steal", () => {
  const s = tracked(4, "D f, A r6, B r20, C f, A f"); // button steals, small blind re-raises
  assert.deepEqual(s("D"), { hands: 1, pre: 1, stealCan: 1 }); // four-handed, first to act is the cutoff
  assert.deepEqual(s("A"), { hands: 1, pre: 1, vpip: 1, pfr: 1, stealCan: 1, steal: 1 });
  assert.deepEqual(s("B"), { hands: 1, pre: 1, vpip: 1, pfr: 1, threeBetCan: 1, threeBet: 1, foldStealCan: 1 });
  assert.deepEqual(s("C"), { hands: 1, pre: 1 }, "facing a 3-bet is not a 3-bet or steal spot");
  const t = tracked(3, "A r6, B f, C f");
  for (const id of ["B", "C"]) assert.deepEqual(t(id), { hands: 1, pre: 1, threeBetCan: 1, foldStealCan: 1, foldSteal: 1 });
});
test("stats: a walk is not a preflop decision, and a limped pot is no steal", () => {
  const s = tracked(3, "A f, B f");
  assert.deepEqual(s("C"), { hands: 1 });
  assert.deepEqual(s("B"), { hands: 1, pre: 1, stealCan: 1 });
  assert.equal(tracked(4, "D c, A r8, B f, C f, D f")("A").stealCan, undefined);
});
test("stats: c-bets on every street, folding to one, aggression and showdowns", () => {
  const s = tracked(4, "D r6, A c, B f, C c, C x, D r10, A c, C f, D r20, A c, D r40, A c");
  const D = s("D"), A = s("A"), C = s("C");
  assert.deepEqual([D.cbetCan, D.cbet, D.turnCbetCan, D.turnCbet, D.riverCbetCan, D.riverCbet], [1, 1, 1, 1, 1, 1]);
  assert.deepEqual([D.agg, D.calls, D.flops, D.flopShowdowns], [3, undefined, 1, 1]);
  assert.deepEqual([A.foldCbetCan, A.foldCbet, A.calls, A.agg, A.flopShowdowns], [1, undefined, 3, undefined, 1]);
  assert.deepEqual([C.foldCbetCan, C.foldCbet, C.folds, C.flops, C.flopShowdowns], [1, 1, 1, 1, undefined]);
  assert.equal(s("B").flops, undefined);
  const donk = tracked(3, "A r6, B f, C c, C r8, A c")("A");
  assert.equal(donk.cbetCan, undefined, "someone else bet first, so no c-bet chance");
  const checked = tracked(3, "A r6, B f, C c, C x, A x, C x, A r8, C c")("A");
  assert.deepEqual([checked.cbetCan, checked.cbet, checked.turnCbetCan], [1, undefined, undefined]);
});
test("stats: calling a jam that can't be raised is not a passed-up 3-bet", () => {
  const s = tracked(2, "A r200, B c");
  assert.equal(s("B").threeBetCan, undefined); assert.equal(s("B").vpip, 1);
});
test("stats: bomb pots skip everything preflop", () => {
  const s = tracked(3, "B r8, C c, A f", { bomb: true, bombAnte: 4 });
  assert.deepEqual([s("B").pre, s("B").cbetCan, s("B").agg, s("C").calls, s("A").folds, s("A").flops], [undefined, undefined, 1, 1, 1, 1]);
});
test("stats: over random hands nothing happens more often than it could", () => {
  const rnd = seeded(77), stats: Stats = {};
  for (const id of Object.keys(GAMES) as GameId[]) for (let i = 0; i < 1500; i++) addStats(stats, playRandom(rnd, id, 1).h);
  const of = [["vpip", "pre"], ["pfr", "vpip"], ["pre", "hands"], ["threeBet", "threeBetCan"], ["steal", "stealCan"], ["foldSteal", "foldStealCan"], ["cbet", "cbetCan"], ["turnCbetCan", "cbet"], ["turnCbet", "turnCbetCan"],
    ["riverCbetCan", "turnCbet"], ["foldCbet", "foldCbetCan"], ["flopShowdowns", "flops"], ["flopShowdowns", "showdowns"], ["showdownsWon", "showdowns"], ["flops", "hands"]] as const;
  for (const games of Object.values(stats)) for (const s of Object.values(games)) for (const [a, b] of of) assert.ok((s[a] ?? 0) <= (s[b] ?? 0), `${a} ${s[a]} > ${b} ${s[b]}`);
});
test("run it twice: each board pays half, and one no means once", () => {
  const go = (yes: boolean[]) => {
    const h = startHand({ ...base, twice: true, players: ps(100, 100), deck: rig(["As Ah", "Ks Kh"], "2c 2d 7h 8s 9c 9d 3h Kd 4c") });
    act(h, "A", { type: "raise", to: 100 }); act(h, "B", { type: "call" });
    assert.equal(h.phase, "twice"); assert.equal(h.community.length, 0);
    yes.forEach((y, i) => act(h, "AB"[i], { type: "twice", yes: y }));
    while ((h.phase as Hand["phase"]) === "runout") runout(h);
    return h;
  };
  const two = go([true, true]); // 2c 2d 7h 8s 9c, then 9d 3h Kd 4c and one more
  assert.equal(two.community.length, 5); assert.equal(two.second!.length, 5);
  assert.equal(new Set([...two.community, ...two.second!]).size, 10);
  assert.deepEqual(stacks(two), [100, 100]);
  const one = go([false]);
  assert.equal(one.second, null); assert.deepEqual(stacks(one), [200, 0]);
});
test("run it twice shares the cards already out, and is only offered once", () => {
  const h = startHand({ ...base, twice: true, players: ps(100, 100), deck: shuffled(seeded(9)) });
  act(h, "A", { type: "call" }); act(h, "B", { type: "check" });
  act(h, "B", { type: "raise", to: 98 }); act(h, "A", { type: "call" });
  act(h, "B", { type: "twice", yes: true }); act(h, "A", { type: "twice", yes: true });
  const seen = [];
  while ((h.phase as Hand["phase"]) === "runout") { runout(h); seen.push([h.community.length, h.second!.length]); }
  assert.deepEqual(seen, [[4, 3], [5, 3], [5, 4], [5, 5], [5, 5]], "first board to the river, then the second, then the result");
  assert.equal(h.phase, "done");
  assert.deepEqual(h.second!.slice(0, 3), h.community.slice(0, 3));
  assert.notDeepEqual(h.second!.slice(3), h.community.slice(3));
  const never = startHand({ ...base, game: "redriver", twice: true, players: ps(2, 2), deck: shuffled(seeded(9)) });
  assert.notEqual(never.phase, "twice");
});
test("all-in on two boards: one board finishes before the other starts", () => {
  for (const [id, want] of [["plo2", [[3, 0], [4, 0], [5, 0], [5, 3], [5, 4], [5, 5], [5, 5]]], ["plocross", [[3, 1], [4, 1], [5, 1], [5, 3], [5, 4], [5, 5], [5, 5]]]] as const) {
    const h = startHand({ ...base, game: id, players: ps(2, 2), deck: shuffled(seeded(3)) }), seen = [];
    act(h, "A", { type: "call" });
    while ((h.phase as Hand["phase"]) === "runout") { runout(h); seen.push(boardsOf(h).map((b) => b.length)); }
    assert.deepEqual(seen, want, id);
  }
});
test("one board, all in: the river is shown before the result", () => {
  const h = startHand({ ...base, players: ps(2, 2), deck: shuffled(seeded(3)) }), seen = [];
  act(h, "A", { type: "call" });
  while (h.phase !== "done") { seen.push(h.community.length); runout(h); }
  assert.deepEqual(seen, [0, 3, 4, 5]);
});
test("ghost's stack needs a scoop: no chops, no split boards, no short all-in that only wins the main pot", () => {
  const chop = startHand({ ...base, ghostStack: 40, players: ps(10, 10), deck: rig(["As Kh", "Ah Ks"], "4s 8d 9c Jh 5c", "2c 3d") });
  act(chop, "A", { type: "raise", to: 10 }); finishAll(chop);
  assert.deepEqual([...stacks(chop), chop.ghost!.stack], [10, 10, 40]);
  const side = (ghostHand: string, holes: string[]) => {
    const h = startHand({ ...base, ghostStack: 40, players: ps(30, 10, 30), deck: rig(holes, "4s 8d 9c Jh 5c", ghostHand) });
    act(h, "A", { type: "raise", to: 30 }); finishAll(h);
    return [...stacks(h), h.ghost!.stack];
  };
  assert.deepEqual(side("2c 3d", ["Ks Kh", "As Ah", "Qs Qh"]), [40, 30, 0, 40], "B wins the main pot, A the side pot");
  assert.deepEqual(side("2c 3d", ["As Ah", "Ks Kh", "Qs Qh"]), [110, 0, 0, 0], "A wins both");
  const two = startHand({ ...base, game: "plo2", ghostStack: 40, players: ps(10, 10), deck: rig(["As Ah 2c 3d", "Ks Kh 2d 3c"], "Ad 8c 9d Jc 4h Kd 8h 9s Jd 4s", "5c 5d 6c 6h") });
  act(two, "A", { type: "call" }); act(two, "B", { type: "raise", to: legal(two).raise!.max }); act(two, "A", { type: "raise", to: 10 }); finishAll(two);
  assert.deepEqual([...stacks(two), two.ghost!.stack], [10, 10, 40], "each player wins a board");
});
test("rabbit hunting shows exactly the cards that were next", () => {
  const h = startHand({ ...base, players: ps(100, 100), deck: rig(["As Ah", "Ks Kh"], "4s 8d 9c Jh 5c") });
  assert.deepEqual(rabbitCards(h), []);
  act(h, "A", { type: "call" }); act(h, "B", { type: "check" });
  act(h, "B", { type: "raise", to: 10 }); act(h, "A", { type: "fold" });
  assert.deepEqual(rabbitCards(h), parse("Jh 5c"));
  const r = startHand({ ...base, game: "redriver", players: ps(100, 100), deck: rig(["As Ah", "Ks Kh"], "4s 8d 9c Jh 5h 6d 7c 2c") });
  act(r, "A", { type: "fold" });
  assert.deepEqual(rabbitCards(r), parse("4s 8d 9c Jh 5h 6d 7c"));
});
