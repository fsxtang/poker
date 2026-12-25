import assert from "node:assert/strict";
import { test } from "node:test";
import { type Bot, TYPES, type Type, current, feelResult, lineup, place } from "../src/bots.ts";
import { parse } from "../src/cards.ts";
import { Practice, botAction } from "../src/practice.ts";
import { type Table, command, join, newTable, tick } from "../src/table.ts";

const seeded = (s: number) => () => {
  s = (s + 0x6d2b79f5) | 0;
  let t = Math.imul(s ^ (s >>> 15), 1 | s);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
};
function play(bots: Bot[], hands: number, seed: number, check?: (t: Table, b: Bot) => void) {
  const rnd = seeded(seed), int = (n: number) => Math.floor(rnd() * n), t = newTable();
  for (const b of bots) { join(t, b.id, b.name); command(t, b.id, { type: "sit" }, 0, int); }
  command(t, bots[0].id, { type: "run", on: true }, 0, int);
  while (t.handNo <= hands) {
    if (t.phase === "hand" && t.hand!.phase === "bet") {
      const h = t.hand!, b = bots.find((x) => x.id === h.players[h.toAct].id)!;
      check?.(t, b);
      command(t, b.id, { type: "act", hand: t.handNo, step: h.log.length, action: botAction(t, b, rnd).action }, 0, int);
      continue;
    }
    if (t.phase === "between") { // everyone starts each hand with 200
      assert.equal(t.seats.reduce((a, s) => a + (s?.stack ?? 0), 0), 200 * bots.length);
      for (const s of t.seats) if (s) s.stack = 200;
    }
    tick(t, t.deadline!, int);
  }
  return t;
}

test("starting hands are ranked sensibly", () => {
  const order = ["As Ah", "Ks Kh", "As Ks", "Js Jh", "As Qh", "9s 8s", "Ks 7h", "7s 2h"].map((x) => place(parse(x)));
  assert.deepEqual(order, [...order].sort((a, b) => a - b));
  assert.ok(order[0] < .01 && order.at(-1)! > .95);
});
test("a bot's choice never depends on cards it can't see", () => {
  const bots = lineup(seeded(4)), rnd = seeded(9);
  let n = 0;
  play(bots, 150, 2, (t, b) => {
    const c = structuredClone(t), h = c.hand!, others = h.players.filter((p) => p.id !== b.id);
    const pool = [...others.flatMap((p) => p.hole), ...h.deck].sort(() => rnd() - .5);
    for (const p of others) p.hole = pool.splice(0, 2);
    h.deck = pool; c.opening!.deck = [];
    assert.deepEqual(botAction(c, b, seeded(n)), botAction(t, b, seeded(n)));
    n++;
  });
  assert.ok(n > 500);
});
test("the types play differently, in the ways they are meant to", () => {
  const types: Type[] = ["station", "rec", "nit", "reg", "maniac", "rec"];
  const t = play(types.map((type, i) => ({ id: `b${i}`, name: `B${i}`, type, style: TYPES[type], timing: "none", sizing: "none", swing: 0, mood: 0 })), 1500, 3);
  const [station, rec, nit, reg, maniac] = types.map((_, i) => {
    const s = t.stats[`b${i}`].holdem!;
    return { vpip: s.vpip! / s.pre!, pfr: s.pfr! / s.pre!, af: s.agg! / s.calls!, wtsd: s.flopShowdowns! / s.flops! };
  });
  assert.ok(nit.vpip < reg.vpip && reg.vpip < rec.vpip && rec.vpip < station.vpip);
  assert.ok(station.pfr < .08 && maniac.pfr > .25 && reg.pfr / reg.vpip > .6);
  assert.ok(station.af < 1 && maniac.af > 3 && station.wtsd > reg.wtsd);
});
test("practice: plays along, saves, resumes, waits when broke, and reveals at the end", (ctx) => {
  ctx.mock.timers.enable({ apis: ["setTimeout"] });
  const disk = new Map<string, string>(), store = (k: string, v?: string) => (v === undefined ? disk.get(k) ?? null : void disk.set(k, v));
  let last: any, msg: any;
  const open = () => { const p = new Practice(store); p.onmessage = ({ data }) => { msg = JSON.parse(data); if (msg.seats) last = msg; }; p.send('{"type":"hello"}'); return p; };
  let p = open();
  const send = (m: object) => p.send(JSON.stringify(m));
  assert.ok(p.bots.length >= 5 && p.bots.length <= 8);
  for (let i = 0; i < 6000 && last.handNo < 60; i++) {
    const me = last.seats.find((s: any) => s?.id === "me"), h = last.hand;
    assert.ok(!JSON.stringify(last).includes("style"));
    if (h.legal) {
      send({ type: "act", hand: last.handNo, step: h.step, action: { type: h.legal[0].check ? "check" : i % 3 ? "fold" : "call" } });
      assert.equal(msg.error, undefined);
    } else if (me.stack === 0 && !me.add && last.phase === "between") {
      const no = last.handNo; ctx.mock.timers.tick(60_000); assert.equal(last.handNo, no);
      send({ type: "buy", amount: 200 });
    } else ctx.mock.timers.tick(5000);
    if (i % 50 === 0) { const no = last.handNo; p.close(); p = open(); assert.equal(last.handNo, no); }
  }
  assert.equal(last.handNo, 60);
  assert.equal(p.bots.filter((b) => last.seats.some((s: any) => s?.id === b.id)).length, last.seats.filter((s: any) => s && s.id !== "me").length);
  assert.equal(last.ledger.rows.reduce((a: number, r: any) => a + r.net, 0), 0);
  send({ type: "stats" }); assert.deepEqual(msg.stats.map((s: any) => s.name), ["You"]);
  send({ type: "config", config: { game: "plo" } }); assert.match(msg.error, /practice/);
  send({ type: "finish" }); assert.equal(msg.reveal.length, p.bots.length);
  p.close(); p = open(); assert.equal(last.handNo, 1);
  p.close();
});
test("everyone starts with a different stack; busted players mostly rebuy, and the rest are replaced", (ctx) => {
  ctx.mock.timers.enable({ apis: ["setTimeout"] });
  const notes: string[] = [];
  let spread = 0, seats = 0;
  for (let i = 0; i < 60; i++) {
    const p = new Practice(() => null);
    p.onmessage = ({ data }) => { const m = JSON.parse(data); if (m.note) notes.push(m.note); };
    const stacks = p.bots.map((b) => p.t.people[b.id].bought);
    if (new Set(stacks).size > 3) spread++;
    // Everyone folds to the big blind, then pretend three bots lost everything on that hand.
    p.bots.forEach((b) => (b.style = { ...b.style, play: 0, raise: 0, cold: 0, three: 0 }));
    p.send('{"type":"hello"}');
    while (p.t.phase === "hand") {
      const h = p.t.hand!;
      if (h.players[h.toAct]?.id === "me") p.send(JSON.stringify({ type: "act", hand: 1, step: h.log.length, action: { type: p.t.hand!.currentBet > h.players[h.toAct].bet ? "fold" : "check" } }));
      else {
        if (h.log.length > 2) for (const b of p.bots.slice(0, 3)) { const x = h.players.find((y) => y.id === b.id)!; if (x.folded) { p.t.people[b.id].bought -= x.stack; x.stack = 0; } }
        ctx.mock.timers.tick(6000);
      }
      if (h.street > 0) break;
    }
    for (let k = 0; k < 50 && p.t.handNo === 1; k++) { const h = p.t.hand!; if (p.t.phase === "hand" && h.players[h.toAct]?.id === "me") p.send(JSON.stringify({ type: "act", hand: 1, step: h.log.length, action: { type: "fold" } })); ctx.mock.timers.tick(6000); }
    seats += +(p.t.seats.filter(Boolean).length === p.t.hand!.players.length);
    p.close();
  }
  const text = notes.join(". "), back = text.match(/buys back/g)!.length, left = text.match(/ leaves/g)!.length;
  assert.ok(spread > 55 && seats === 60);
  assert.ok(back + left > 60 && back / (back + left) > .6 && back / (back + left) < .88, `${back} back, ${left} left`);
});
test("tells and moods do what the reveal says", () => {
  const base = lineup(seeded(1))[0], hot: Bot = { ...base, swing: 1, mood: 0 }, cold: Bot = { ...base, swing: -1, mood: 0 };
  for (const b of [hot, cold]) feelResult(b, -100);
  assert.ok(current(hot).play > base.style.play && current(hot).bluff > base.style.bluff);
  assert.ok(current(cold).play < base.style.play && current(cold).sticky < base.style.sticky);
  for (let i = 0; i < 20; i++) feelResult(hot, 0);
  assert.deepEqual(current(hot), base.style);

  // Same spots, same luck: how a big-hand tell changes time and size compared with no tell.
  const ratio = { eager: [0, 0], actor: [0, 0], milker: [0, 0], honest: [0, 0] };
  const mk = (x: Partial<Bot>): Bot => ({ id: "", name: "", type: "maniac", style: TYPES.maniac, timing: "none", sizing: "none", swing: 0, mood: 0, ...x });
  const bots = Array.from({ length: 6 }, (_, i) => mk({ id: `b${i}`, name: `B${i}` }));
  let n = 0;
  play(bots, 400, 6, (t, b) => {
    if (t.hand!.street > 0 || place(t.hand!.players.find((p) => p.id === b.id)!.hole) > .05) return;
    n++;
    const plain = botAction(t, b, seeded(n));
    if (plain.action.type !== "raise") return;
    for (const k of ["eager", "actor", "milker", "honest"] as const) {
      const x = botAction(t, { ...b, ...(k === "eager" || k === "actor" ? { timing: k } : { sizing: k }) }, seeded(n));
      const v = (y: typeof x) => (k === "eager" || k === "actor" ? y.ms : (y.action as { to: number }).to);
      ratio[k][0] += v(x); ratio[k][1] += v(plain);
    }
  });
  const r = (k: keyof typeof ratio) => ratio[k][0] / ratio[k][1];
  assert.ok(r("eager") < .75 && r("actor") > 1.4 && r("milker") < .97 && r("honest") > 1.03, JSON.stringify(ratio));
});
