import assert from "node:assert/strict";
import { test } from "node:test";
import { type Bot, TYPES, type Type, lineup, place } from "../src/bots.ts";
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
      command(t, b.id, { type: "act", hand: t.handNo, step: h.log.length, action: botAction(t, b, rnd) }, 0, int);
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
  const t = play(types.map((type, i) => ({ id: `b${i}`, name: `B${i}`, type, style: TYPES[type] })), 1500, 3);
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
  assert.equal(last.ledger.rows.reduce((a: number, r: any) => a + r.net, 0), 0);
  send({ type: "stats" }); assert.deepEqual(msg.stats.map((s: any) => s.name), ["You"]);
  send({ type: "config", config: { game: "plo" } }); assert.match(msg.error, /practice/);
  send({ type: "finish" }); assert.equal(msg.reveal.length, p.bots.length);
  p.close(); p = open(); assert.equal(last.handNo, 1);
  p.close();
});
