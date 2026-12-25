// Practice mode: one person against bots, all in the browser. It uses the same table code as the server and
// speaks the same messages, so the page can treat it as if it were a WebSocket.
import { type Bot, LABEL, buyIn, decide, feelResult, lineup, newBot, reveal } from "./bots.ts";
import { cryptoRnd } from "./cards.ts";
import type { Saved } from "./history.ts";
import { type Command, type Table, command, join, newTable, saveHand, tick, view, viewReplay, viewStats } from "./table.ts";

const ME = "me", KEY = "practice", VERSION = 2;
const ALLOWED = new Set(["act", "buy", "run", "show", "rabbit"]);
const rnd = () => cryptoRnd(2 ** 32) / 2 ** 32;
type Store = (key: string, value?: string) => string | null | void;

export class Practice {
  readyState = 1;
  onopen = () => {};
  onmessage = (_: { data: string }) => {};
  t: Table;
  bots: Bot[]; // everyone who has played this session, including those who busted and left
  settled: number; // the last hand whose moods and rebuys are done
  private store: Store;
  private hands = new Map<number, Saved>(); // until the page is closed
  private plan: { step: string; ms: number; c: Command } | null = null; // what the next bot has already decided
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(store: Store) {
    this.store = store;
    let old: { v: number; t: Table; bots: Bot[]; settled: number } | null = null;
    try { old = JSON.parse(store(KEY) || "null"); } catch { /* start over */ }
    if (old?.v === VERSION) { this.t = old.t; this.bots = old.bots; this.settled = old.settled; }
    else {
      this.t = newTable(); this.bots = lineup(rnd); this.settled = 0;
      join(this.t, ME, "You");
      this.do(ME, { type: "config", config: { twice: false } });
      this.do(ME, { type: "sit", seat: cryptoRnd(9) });
      for (const b of this.bots) this.seat(b);
      this.do(ME, { type: "run", on: true });
    }
    queueMicrotask(() => this.onopen());
  }
  close() { clearTimeout(this.timer); }

  send(raw: string) {
    if (raw === "ping") return this.onmessage({ data: "pong" });
    const m = JSON.parse(raw);
    try {
      if (m.type === "hello") this.update();
      // Only your own numbers: live poker has no stats screen on the other players.
      else if (m.type === "stats") this.reply({ stats: viewStats(this.t).filter((s) => s.name === "You") });
      else if (m.type === "hands") this.reply({ hands: [...this.hands].reverse().map(([no, s]) => ({ no, game: s.options.game, net: s.net[ME] ?? null, won: Object.entries(s.won).map(([id, n]) => ({ name: s.names[id], n })) })) });
      else if (m.type === "replay") this.reply({ replay: { no: m.no, frames: viewReplay(this.hands.get(m.no)!, ME) } });
      else if (m.type === "finish") {
        this.close();
        this.store(KEY, "");
        this.reply({ reveal: this.bots.map((b) => ({ name: b.name, label: LABEL[b.type], about: reveal(b), left: !this.seatOf(b.id) })) });
      }
      else if (ALLOWED.has(m.type)) { this.do(ME, m); this.update(); }
      else throw new Error("Not in practice");
    } catch (e) { this.reply({ error: (e as Error).message }); }
  }

  private reply(m: object) { this.onmessage({ data: JSON.stringify(m) }); }
  private do(id: string, c: Command) { command(this.t, id, c, Date.now(), cryptoRnd); }

  private seatOf(id: string) { return this.t.seats.find((s) => s?.id === id); }
  /** Bots buy in for any amount, so their chips are set here instead of through the usual rebuy, which has a cap. */
  private chips(id: string, amount: number) {
    this.seatOf(id)!.stack += amount;
    this.t.people[id].bought += amount;
  }
  private seat(b: Bot, seat?: number) {
    join(this.t, b.id, b.name);
    this.do(b.id, { type: "sit", seat });
    this.seatOf(b.id)!.ask = 0; // no approval needed here
    const all = buyIn(rnd) * this.t.config.bb;
    this.chips(b.id, all - this.seatOf(b.id)!.stack);
    return all;
  }

  /** Once after each hand: moods, then short stacks top up, and busted players buy back in or give up their seat. */
  private settle() {
    const t = this.t, h = t.hand!, news: string[] = [];
    this.settled = t.handNo;
    for (const b of this.bots) {
      const p = h.players.find((x) => x.id === b.id), s = this.seatOf(b.id);
      if (!p || !s) continue;
      feelResult(b, (p.stack - p.start) / h.bb);
      if (s.stack === 0 && (rnd() < .75 || this.bots.length > 80)) {
        const n = buyIn(rnd) * h.bb;
        this.chips(b.id, n); news.push(`${b.name} buys back in for ${n}`);
      } else if (s.stack > 0 && s.stack < 25 * h.bb && rnd() < .25) {
        const n = Math.ceil((80 * h.bb - s.stack) / 5) * 5;
        this.chips(b.id, n); news.push(`${b.name} adds ${n}`);
      }
    }
    return news;
  }
  /** Seats of players who busted and didn't rebuy go to someone new, once everyone has seen the showdown. */
  private replace() {
    const t = this.t, news: string[] = [];
    for (const b of [...this.bots]) {
      const k = t.seats.findIndex((s) => s?.id === b.id && s.stack === 0);
      if (k < 0) continue;
      t.seats[k] = null; // nothing to cash out
      const fresh = newBot(this.bots, rnd);
      this.bots.push(fresh);
      news.push(`${b.name} leaves. ${fresh.name} sits down with ${this.seat(fresh, k)}`);
    }
    return news;
  }

  /** Save, redraw, and line up whatever happens next. */
  private update() {
    const t = this.t, saved = t.phase !== "hand" && saveHand(t);
    if (saved) this.hands.set(t.handNo, saved);
    const news = t.phase === "between" && this.settled !== t.handNo ? this.settle() : [];
    this.store(KEY, JSON.stringify({ v: VERSION, t, bots: this.bots, settled: this.settled }));
    this.reply({ ...view(t, ME, new Set(Object.keys(t.people)), Date.now()), left: null, practice: true });
    if (news.length) this.reply({ note: news.join(". ") });
    clearTimeout(this.timer);
    const wait = this.wait();
    if (wait !== null) this.timer = setTimeout(() => { this.next(); this.update(); }, wait);
  }

  /** Milliseconds until the next step, or null when it is up to you. The same whether or not you folded, so you can study the hand. */
  private wait(): number | null {
    const t = this.t, h = t.hand, id = h && t.phase === "hand" ? h.players[h.toAct]?.id : null;
    if (t.phase === "hand") {
      if (h!.phase === "runout") return 1600;
      if (id === ME) return null;
      const step = `${t.handNo}:${h!.log.length}`;
      if (this.plan?.step !== step) {
        const { action, ms } = botAction(t, this.bots.find((b) => b.id === id)!, rnd);
        this.plan = { step, ms, c: { type: "act", hand: t.handNo, step: h!.log.length, action } };
      }
      return this.plan.ms;
    }
    if (t.phase !== "between") return null;
    const seat = this.seatOf(ME)!;
    if (t.running && seat.stack + seat.add === 0) return null; // you're broke: the game waits for your rebuy
    return h!.result!.showdown ? 4000 : 1800;
  }

  private next() {
    const t = this.t;
    if (t.phase === "hand" && t.hand!.phase === "bet") return this.do(t.hand!.players[t.hand!.toAct].id, this.plan!.c);
    const news = t.phase === "between" ? this.replace() : [];
    tick(t, t.deadline!, cryptoRnd);
    if (news.length) this.reply({ note: news.join(". ") });
  }
}

/** A bot gets its own seat's view and the public actions. Nothing else. */
export function botAction(t: Table, bot: Bot, rnd: () => number) {
  const seen = t.hand!.log.filter((l) => ["fold", "check", "call", "raise"].includes(l.type)).map(({ id, street, type }) => ({ id, street, type }));
  return decide(view(t, bot.id, new Set(), 0).hand!, bot, seen, rnd);
}
