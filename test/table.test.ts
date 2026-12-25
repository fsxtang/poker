import assert from "node:assert/strict";
import { test } from "node:test";
import { GAMES, type GameId } from "../src/games.ts";
import { type Hand, cardsFaceUp } from "../src/hand.ts";
import { type Command, type Table, adopt, joinMember, command, join, ledger, newTable, saveHand, tick, upgrade, view, viewReplay } from "../src/table.ts";

const seeded = (seed: number) => (n: number) => {
  seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;
  return Math.floor((seed / 0x80000000) * n);
};

/** Swap every card `me` must not know for a different arrangement of the same hidden cards. */
function reshuffleHidden(t: Table, me: string | null, rnd: (n: number) => number): Table {
  const c: Table = structuredClone(t), h = c.hand as Hand;
  const open = cardsFaceUp(h), piles = [h.deck];
  for (const p of h.players)
    if (p.id !== me) {
      const visible = h.result?.shown.includes(p.id) || (open && !p.folded);
      if (!visible || p.split) piles.push(p.hole);
      for (const s of p.split ?? []) if (!visible || (s.folded && !p.folded && (h.result?.showdown || open))) piles.push(s.cards);
    }
  if (h.ghost && !h.result?.showdown) piles.push(h.ghost.hole);
  const all = piles.flat();
  for (let i = all.length - 1; i > 0; i--) { const j = rnd(i + 1); [all[i], all[j]] = [all[j], all[i]]; }
  for (const p of piles) p.splice(0, p.length, ...all.splice(0, p.length));
  for (const l of h.log) if (l.card !== undefined && l.id !== me && h.phase === "discard" && l.street === h.street) l.card = rnd(52);
  for (const l of h.log) if (l.hands && l.id !== me) l.hands = [];
  c.opening!.deck = [];
  return c;
}

test("random sessions: ledger always sums to zero and views never depend on hidden cards", (tt) => {
  const rnd = seeded(7), ids = Array.from({ length: 11 }, (_, i) => `id${i}`);
  let hands = 0, compared = 0, replayed = 0, rabbits = 0, nit = 0, played = new Set<string>();
  for (let session = 0; session < 40; session++) {
    let t = newTable(), now = 0;
    const online = new Set(ids);
    ids.forEach((id, i) => join(t, id, `Player ${i}`));
    const go = (id: string, c: Command) => { try { command(t, id, c, now, rnd); } catch (e) { if (!(e instanceof Error) || e.constructor !== Error) throw e; } };
    go("id0", { type: "config", config: { nit: session % 2 ? 5 : 0, ghost: session % 3 > 0, straddle: true, bounty: 4, bomb: session % 5 === 0, buyIn: 60 } });
    go("id0", { type: "run", on: true });
    for (let step = 0; step < 900; step++) {
      now += rnd(3000);
      const id = ids[rnd(ids.length)], x = rnd(100), games = Object.keys(GAMES) as GameId[];
      if (x < 6) go(id, { type: "sit" });
      else if (x < 7) go(id, { type: "leave" });
      else if (x < 11) { const s = t.seats.find((y) => y?.id === id); go(id, { type: "buy", amount: 1 + rnd(60) }); if (rnd(4)) go(t.host, { type: "approveBuy", id, amount: s?.ask ?? 0, yes: rnd(5) > 0 }); if (!rnd(3)) go(id, { type: "rabbit" }); }
      else if (x < 13) go(id, { type: "sitOut", out: rnd(3) === 0 });
      else if (x < 14 && t.phase === "between" && rnd(2)) go(t.hand!.players[0].id, { type: "rabbit" });
      else if (x < 14) go(t.hand?.players[rnd(t.hand.players.length)].id ?? id, { type: "show" });
      else if (x < 15) go(id, { type: "straddle", on: true });
      else if (x < 17) go(t.host, { type: "config", config: { game: rnd(3) ? games[rnd(games.length)] : "choice" } });
      else if (x < 22 && t.deadline !== null) { now = Math.max(now, t.deadline); tick(t, now, rnd); }
      else if (t.phase === "hand" && t.hand!.phase === "twice") go(t.hand!.players[rnd(t.hand!.players.length)].id, { type: "act", hand: t.handNo, step: 0, action: { type: "twice", yes: rnd(5) > 0 } });
      else if (t.phase === "choice") go(t.seats[t.button]?.id ?? id, { type: "choose", game: games[rnd(games.length)] });
      else if (t.phase === "hand" && t.hand!.phase !== "runout" && t.hand!.phase !== "twice") {
        const h = t.hand!, p = h.phase === "discard" || h.phase === "pair" ? h.players.find((q) => q.mustDiscard)! : h.players[h.toAct];
        const ls = h.phase === "bet" ? view(t, p.id, online, now).hand!.legal! : null, l = ls && ls[rnd(ls.length)];
        const inPlay = p.split?.flatMap((s, k) => (s.folded ? [] : [k])) ?? [], keep = p.split && l ? inPlay.slice(0, ls!.indexOf(l) + 1) : undefined;
        const c = [...p.hole].sort(() => rnd(3) - 1);
        const action = h.phase === "pair" ? { type: "pair" as const, hands: p.split!.map((_, k) => [c[2 * k], c[2 * k + 1]]) } : !l ? { type: "discard" as const, card: p.hole[rnd(p.hole.length)] }
          : l.raise && rnd(5) === 0 ? { type: "raise" as const, to: rnd(4) ? l.raise.min : l.raise.max, keep }
          : l.check ? { type: "check" as const } : rnd(4) ? { type: "call" as const, keep } : { type: "fold" as const };
        played.add(h.game);
        go(p.id, { type: "act", hand: t.handNo, step: h.log.length, action });
      } else if (t.deadline !== null) { now = Math.max(now, t.deadline); tick(t, now, rnd); }

      t = JSON.parse(JSON.stringify(t));
      const l = ledger(t);
      assert.equal(l.rows.reduce((s, r) => s + r.net, 0) + l.ghost, 0, "ledger sums to zero");
      for (const s of t.seats) if (s) assert.ok(s.stack >= 0 && Number.isInteger(s.stack));
      if (t.rabbit) rabbits++;
      if (t.notes.length) nit++;
      const saved = saveHand(t);
      if (saved && t.phase === "between") for (const me of [null, ids[rnd(11)]]) {
        const frames = viewReplay(JSON.parse(JSON.stringify(saved)), me), end = frames.at(-1)!, live = view(t, me, online, now).hand!;
        const plain = (x: unknown) => JSON.parse(JSON.stringify(x));
        assert.deepEqual(plain(end), plain(live), "a replay ends exactly where the hand did");
        const cards = (p: typeof end.players[0]) => [...(p.cards ?? []), ...p.discards, ...(p.split ?? []).flatMap((s) => s.cards ?? [])];
        for (const f of frames) f.players.forEach((p, i) => assert.ok(cards(p).every((c) => cards(end.players[i]).includes(c)), "a replay shows nothing extra"));
        replayed++;
      }
      if (t.phase === "hand") assert.ok(t.deadline !== null, "a hand always has a clock");
      if (t.hand && step % 3 === 0) for (const me of [null, ids[rnd(11)], t.hand.players[0].id]) {
        assert.deepEqual(view(reshuffleHidden(t, me, rnd), me, online, now), view(t, me, online, now));
        compared++;
      }
    }
    hands += t.handNo;
  }
  tt.diagnostic(`${hands} hands, ${compared} views compared, ${replayed} replays checked, nit payouts seen ${nit}, games ${[...played]}`);
  assert.ok(hands > 800 && nit > 20 && rabbits > 20 && played.size === 8);
});

const setup = (n: number, config: object = {}) => {
  const t = newTable(), rnd = seeded(3);
  for (let i = 0; i < n; i++) { join(t, `p${i}`, `P${i}`); command(t, `p${i}`, { type: "sit" }, 0, rnd); }
  command(t, "p0", { type: "config", config: { bank: 0, ...config } }, 0, rnd);
  command(t, "p0", { type: "run", on: true }, 0, rnd);
  return { t, rnd };
};
test("timing out checks or folds, then sits the player out", () => {
  const { t, rnd } = setup(3);
  const id = t.hand!.players[t.hand!.toAct].id;
  tick(t, t.deadline! - 1, rnd); assert.equal(t.hand!.log.length, 2);
  tick(t, t.deadline!, rnd);
  assert.ok(t.hand!.players.find((p) => p.id === id)!.folded);
  assert.ok(t.seats.find((s) => s?.id === id)!.out);
});
test("leaving mid-hand folds, and chips are cashed out on the ledger", () => {
  const { t, rnd } = setup(3);
  command(t, "p1", { type: "leave" }, 1, rnd); // small blind
  while (t.phase === "hand") tick(t, t.deadline!, rnd);
  tick(t, t.deadline!, rnd);
  assert.equal(t.people.p1.cashed, 199); assert.equal(t.seats[1], null);
});
test("nit game: last player without a pot pays the others", () => {
  const { t, rnd } = setup(3, { nit: 10 });
  for (let i = 0; i < 40 && !t.notes.length; i++) {
    while (t.phase === "hand") { const h = t.hand!, p = h.players[h.toAct]; command(t, p.id, { type: "act", hand: t.handNo, step: h.log.length, action: { type: view(t, p.id, new Set(), 0).hand!.legal![0].check ? "check" : "fold" } }, 0, rnd); }
    const winner = t.hand!.result!.pots[0].wins[0].id;
    if (t.nit?.holding.includes(winner)) { // winning alone is not enough
      command(t, winner, { type: "show" }, 0, rnd);
      assert.ok(!t.nit?.holding.includes(winner));
    }
    if (!t.notes.length) tick(t, t.deadline!, rnd);
  }
  assert.match(t.notes[0], /is the nit and pays 10 chips each/);
});
test("only the host changes settings, double taps are ignored, names are unique", () => {
  const { t, rnd } = setup(3);
  assert.throws(() => command(t, "p1", { type: "config", config: { bb: 50 } }, 0, rnd), /host/);
  const id = t.hand!.players[t.hand!.toAct].id, c: Command = { type: "act", hand: 1, step: 2, action: { type: "call" } };
  command(t, id, c, 0, rnd); assert.throws(() => command(t, id, c, 0, rnd), /moved on/);
  assert.throws(() => join(t, "x", " p1 "), /taken/);
});
test("time bank starts after the normal clock, keeps what is left, and runs out once", () => {
  const { t, rnd } = setup(3, { bank: 20 });
  const id = t.hand!.players[t.hand!.toAct].id, seat = t.seats.find((s) => s?.id === id)!;
  tick(t, 30_000, rnd);
  assert.equal(t.banking, id); assert.equal(t.deadline, 50_000); assert.equal(seat.out, false);
  command(t, id, { type: "act", hand: 1, step: 2, action: { type: "call" } }, 38_000, rnd);
  assert.equal(seat.bank, 12_000); assert.equal(t.banking, null); assert.equal(t.deadline, 68_000);
  const next = t.seats.find((s) => s?.id === t.hand!.players[t.hand!.toAct].id)!;
  tick(t, 68_000, rnd); tick(t, 88_000, rnd);
  assert.equal(next.bank, 0); assert.ok(next.out);
});
test("showdown describes every shown hand; folded and hidden hands are never described", () => {
  const { t, rnd } = setup(4);
  const go = (type: "call" | "check" | "fold") => { const h = t.hand!; command(t, h.players[h.toAct].id, { type: "act", hand: t.handNo, step: h.log.length, action: { type } }, 0, rnd); };
  const out = t.hand!.players[t.hand!.toAct].id;
  go("fold");
  const see = () => view(t, null, new Set(), 0).hand!.players;
  assert.ok(see().every((p) => p.made.length === 0));
  assert.equal(see().find((p) => p.id === out)!.did, "fold");
  while (t.phase === "hand") go(t.hand!.players[t.hand!.toAct].bet < t.hand!.currentBet ? "call" : "check");
  for (const p of see()) assert.equal(p.made.length, p.id === out ? 0 : 1);
});
test("pineapple discards turn face up only after everyone has chosen", () => {
  const { t, rnd } = setup(3, { game: "pine3" });
  const see = () => view(t, "p2", new Set(), 0).hand!.players.map((p) => p.discards);
  const toss = (id: string) => { const c = t.hand!.players.find((p) => p.id === id)!.hole[0]; command(t, id, { type: "act", hand: 1, step: 0, action: { type: "discard", card: c } }, 0, rnd); return c; };
  const a = toss("p0"), b = toss("p1");
  assert.deepEqual(see(), [[], [], []]);
  const c = toss("p2");
  assert.deepEqual(see(), [[a], [b], [c]]);
  assert.equal(t.hand!.community.length, 3);
});
test("anyone dealt in can show after the hand, nobody can during it", () => {
  const { t, rnd } = setup(3);
  assert.throws(() => command(t, "p0", { type: "show" }, 0, rnd));
  while (t.phase === "hand") { const h = t.hand!; command(t, h.players[h.toAct].id, { type: "act", hand: 1, step: h.log.length, action: { type: "fold" } }, 0, rnd); }
  const cards = () => view(t, null, new Set(), 0).hand!.players.map((p) => !!p.cards);
  assert.deepEqual(cards(), [false, false, false]);
  command(t, "p0", { type: "show" }, 0, rnd);
  assert.deepEqual(cards(), [true, false, false]);
});
test("signing in mid-hand keeps the seat, cards, chips and host role", () => {
  const { t, rnd } = setup(3);
  const before = view(t, "p0", new Set(), 0), u = adopt(t, "p0", "d-1"), after = view(u, "d-1", new Set(), 0);
  before.seats[0]!.guest = false; // the only thing that should change
  assert.deepEqual(after, JSON.parse(JSON.stringify(before).replaceAll('"p0"', '"d-1"')));
  assert.equal(u.host, "d-1");
  assert.equal(adopt(u, "p1", "d-1"), u, "cannot take over a second seat");
  joinMember(u, "d-2", "P1"); assert.equal(u.people["d-2"].name, "P1 2");
  assert.equal(rnd(1), 0);
});
test("a members-only table turns guests away", () => {
  const t = newTable(), rnd = seeded(3);
  join(t, "aa", "Host"); joinMember(t, "d-1", "Sam");
  command(t, "aa", { type: "config", config: { members: true } }, 0, rnd);
  assert.throws(() => command(t, "aa", { type: "sit" }, 0, rnd), /Discord/);
  command(t, "d-1", { type: "sit" }, 0, rnd);
});
test("watching all cards: signed in, unseated, approved, from the next deal, and announced", () => {
  const { t, rnd } = setup(3);
  const go = (id: string, c: Command) => command(t, id, c, 0, rnd), see = (id: string | null) => view(t, id, new Set(), 0);
  const seesAll = (id: string) => see(id).hand!.players.every((p) => p.cards);
  const nextHand = () => {
    while (t.phase === "hand") { const h = t.hand!; go(h.players[h.toAct].id, { type: "act", hand: t.handNo, step: h.log.length, action: { type: "fold" } }); }
    tick(t, t.deadline!, rnd);
  };
  join(t, "aa", "Guest"); joinMember(t, "d-1", "Sam");
  assert.throws(() => go("aa", { type: "watch", on: true }), /Discord/);
  assert.throws(() => go("d-1", { type: "allow", id: "d-1", yes: true }), /host/);
  go("p0", { type: "allow", id: "d-1", yes: true }); assert.deepEqual(t.approved, [], "can't approve someone who didn't ask");
  go("d-1", { type: "watch", on: true }); assert.equal(see("p0").asked[0].name, "Sam"); assert.deepEqual(see("p1").asked, []);
  go("p0", { type: "allow", id: "d-1", yes: true });
  assert.ok(!seesAll("d-1"), "not during the current hand"); assert.deepEqual(see(null).allCards, []);
  nextHand();
  assert.ok(seesAll("d-1")); assert.ok(!seesAll("p1") && !seesAll("aa"));
  assert.ok(!JSON.stringify(see("d-1")).includes('"deck"'));
  for (const id of ["p0", "p1", "aa", null]) assert.deepEqual(see(id).allCards, ["Sam"]);
  go("d-1", { type: "sit" });
  assert.ok(!seesAll("d-1")); assert.deepEqual([t.approved, t.watching], [[], []]);
  assert.throws(() => go("d-1", { type: "watch", on: true }), /seat/);
});
test("slow to answer about running it twice: runs once, nobody is sat out", () => {
  const { t, rnd } = setup(2);
  const act = (action: object) => { const h = t.hand!; command(t, h.players[h.toAct].id, { type: "act", hand: 1, step: h.log.length, action } as Command, 0, rnd); };
  act({ type: "raise", to: 200 }); act({ type: "call" });
  assert.equal(t.hand!.phase, "twice"); assert.equal(t.deadline, 12_000);
  tick(t, 12_000, rnd);
  assert.equal(t.hand!.phase, "runout"); assert.equal(t.hand!.second, null);
  assert.ok(t.seats.every((s) => !s?.out));
});
test("a hand is ranked or not when it is dealt; switching midway changes the next one", () => {
  const { t, rnd } = setup(3);
  const next = () => { while (t.phase === "hand") { const h = t.hand!; command(t, h.players[h.toAct].id, { type: "act", hand: t.handNo, step: h.log.length, action: { type: "fold" } }, 0, rnd); } tick(t, t.deadline!, rnd); };
  t.ranked = true; assert.equal(t.handRanked, false);
  next(); assert.equal(t.handRanked, true);
  t.ranked = false; assert.equal(t.handRanked, true);
  next(); assert.equal(t.handRanked, false);
});
test("rebuys: chosen amount, capped at the buy-in, approved by the host, arrive between hands", () => {
  const { t, rnd } = setup(3);
  const go = (id: string, c: Command) => command(t, id, c, 0, rnd), seat = (id: string) => t.seats.find((s) => s?.id === id)!;
  assert.throws(() => go("p1", { type: "buy", amount: 10 }), /full buy-in/);
  while (t.phase === "hand") { const h = t.hand!; go(h.players[h.toAct].id, { type: "act", hand: 1, step: h.log.length, action: { type: "fold" } }); }
  const loser = t.seats.find((s) => s && s.id !== t.host && s.stack < 200)!.id;
  seat(loser).stack -= 100; t.people[loser].bought -= 100; // pretend a bigger loss
  const room = 200 - seat(loser).stack;
  for (const amount of [room + 1, -5, 1.5]) assert.throws(() => go(loser, { type: "buy", amount }));
  go(loser, { type: "buy", amount: 50 });
  assert.equal(view(t, "p0", new Set(), 0).buys[0].amount, 50); assert.deepEqual(view(t, loser, new Set(), 0).buys, []);
  assert.throws(() => go(loser, { type: "approveBuy", id: loser, amount: 50, yes: true }), /host/);
  const before = seat(loser).stack;
  go(loser, { type: "buy", amount: 60 });
  assert.throws(() => go("p0", { type: "approveBuy", id: loser, amount: 50, yes: true }), /changed/);
  go("p0", { type: "approveBuy", id: loser, amount: 60, yes: true });
  assert.equal(seat(loser).stack, before, "not until the next hand");
  tick(t, t.deadline!, rnd);
  assert.equal(ledger(t).rows.reduce((a, r) => a + r.net, 0), 0);
  const p = t.hand!.players.find((x) => x.id === loser)!;
  assert.equal(p.stack + p.total, before + 60);
});
test("leaving and coming back is a rebuy, not a free refill", () => {
  const { t, rnd } = setup(3);
  command(t, "p1", { type: "leave" }, 0, rnd);
  while (t.phase === "hand") tick(t, t.deadline!, rnd);
  tick(t, t.deadline!, rnd);
  command(t, "p1", { type: "sit" }, 0, rnd);
  const s = t.seats.find((x) => x?.id === "p1")!;
  assert.deepEqual([s.stack, s.ask], [0, 200]);
});
test("rabbit hunting: only after folds, only for people in the hand, and the host can turn it off", () => {
  const { t, rnd } = setup(3);
  const go = (id: string, c: Command) => command(t, id, c, 0, rnd);
  join(t, "x", "Watcher");
  assert.throws(() => go("p0", { type: "rabbit" }));
  while (t.phase === "hand") { const h = t.hand!; go(h.players[h.toAct].id, { type: "act", hand: 1, step: h.log.length, action: { type: "fold" } }); }
  assert.throws(() => go("x", { type: "rabbit" }));
  go("p0", { type: "config", config: { rabbit: false } }); assert.throws(() => go("p0", { type: "rabbit" }), /off/);
  go("p0", { type: "config", config: { rabbit: true } }); go("p0", { type: "rabbit" });
  assert.equal(view(t, "x", new Set(), 0).rabbit!.length, 5);
  tick(t, t.deadline!, rnd); assert.equal(t.rabbit, null);
});
test("a table saved by the previous version loads", () => {
  const { t } = setup(3), old = JSON.parse(JSON.stringify(t));
  delete old.config.rabbit; delete old.rabbit;
  for (const s of old.seats) if (s) { delete s.ask; delete s.add; s.topUp = false; }
  const u = upgrade(old);
  assert.equal(u.config.rabbit, true); assert.deepEqual([u.seats[0]!.ask, u.seats[0]!.add], [0, 0]);
});
test("newcomers need the host's approval once the game has started, but not before", () => {
  const { t, rnd } = setup(3);
  const go = (id: string, c: Command) => command(t, id, c, 0, rnd), seat = () => t.seats.find((s) => s?.id === "new")!;
  assert.ok(["p0", "p1", "p2"].every((id) => t.people[id].bought === 200));
  join(t, "new", "New"); go("new", { type: "sit" });
  assert.deepEqual([seat().stack, seat().ask, t.people.new.bought], [0, 200, 0]);
  assert.deepEqual(view(t, "p0", new Set(), 0).buys, [{ id: "new", name: "New", amount: 200, guest: true, first: true }]);
  const next = () => { while (t.phase === "hand") tick(t, t.deadline!, rnd); for (const s of t.seats) if (s) s.out = false; tick(t, t.deadline!, rnd); };
  next(); assert.ok(!t.hand!.players.some((p) => p.id === "new"), "not dealt in without approval");
  go("p0", { type: "approveBuy", id: "new", amount: 200, yes: true });
  next(); assert.ok(t.hand!.players.some((p) => p.id === "new"));
  assert.equal(ledger(t).rows.reduce((a, r) => a + r.net, 0), 0);
});
test("signing in replaces a made-up name with the Discord one", () => {
  const { t } = setup(3);
  const u = adopt(t, "p1", "d-1"); joinMember(u, "d-1", "Sam");
  assert.equal(u.people["d-1"].name, "Sam");
  joinMember(u, "d-1", "Sam"); assert.equal(u.people["d-1"].name, "Sam", "and stays put on reconnecting");
  assert.deepEqual(view(u, null, new Set(), 0).seats.slice(0, 3).map((s) => s!.guest), [true, false, true]);
});
test("open folding: allowed when checking is free, and replays the same", () => {
  const { t, rnd } = setup(3);
  const act = (type: "call" | "check" | "fold") => { const h = t.hand!; command(t, h.players[h.toAct].id, { type: "act", hand: 1, step: h.log.length, action: { type } }, 0, rnd); };
  act("call"); act("call"); act("check");
  assert.equal(t.hand!.street, 1);
  act("fold"); act("check"); act("fold");
  assert.equal(t.phase, "between"); assert.equal(t.hand!.result!.showdown, false);
  assert.deepEqual(viewReplay(saveHand(t)!, null).at(-1)!.result, t.hand!.result);
});
