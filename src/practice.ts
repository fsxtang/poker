// Practice mode: one person against bots, all in the browser. It uses the same table code as the server and
// speaks the same messages, so the page can treat it as if it were a WebSocket.
import { type Bot, LABEL, decide, lineup, reveal } from "./bots.ts";
import { cryptoRnd } from "./cards.ts";
import type { Saved } from "./history.ts";
import { type Command, type Table, command, join, newTable, saveHand, tick, view, viewReplay, viewStats } from "./table.ts";

const ME = "me", KEY = "practice", VERSION = 1;
const ALLOWED = new Set(["act", "buy", "run", "show", "rabbit"]);
const rnd = () => cryptoRnd(2 ** 32) / 2 ** 32;
type Store = (key: string, value?: string) => string | null | void;

export class Practice {
  readyState = 1;
  onopen = () => {};
  onmessage = (_: { data: string }) => {};
  t: Table;
  bots: Bot[];
  private store: Store;
  private hands = new Map<number, Saved>(); // until the page is closed
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(store: Store) {
    this.store = store;
    let old: { v: number; t: Table; bots: Bot[] } | null = null;
    try { old = JSON.parse(store(KEY) || "null"); } catch { /* start over */ }
    if (old?.v === VERSION) { this.t = old.t; this.bots = old.bots; }
    else {
      this.t = newTable(); this.bots = lineup(rnd);
      join(this.t, ME, "You");
      this.do(ME, { type: "config", config: { twice: false } });
      this.do(ME, { type: "sit", seat: cryptoRnd(9) });
      for (const b of this.bots) { join(this.t, b.id, b.name); this.do(b.id, { type: "sit" }); }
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
        this.reply({ reveal: this.bots.map((b) => ({ name: b.name, label: LABEL[b.type], about: reveal(b.style) })) });
      }
      else if (ALLOWED.has(m.type)) { this.do(ME, m); this.update(); }
      else throw new Error("Not in practice");
    } catch (e) { this.reply({ error: (e as Error).message }); }
  }

  private reply(m: object) { this.onmessage({ data: JSON.stringify(m) }); }
  private do(id: string, c: Command) { command(this.t, id, c, Date.now(), cryptoRnd); }

  /** Save, redraw, and line up whatever happens next. */
  private update() {
    const t = this.t, saved = t.phase !== "hand" && saveHand(t);
    if (saved) this.hands.set(t.handNo, saved);
    this.store(KEY, JSON.stringify({ v: VERSION, t, bots: this.bots }));
    this.reply({ ...view(t, ME, new Set(Object.keys(t.people)), Date.now()), left: null, practice: true });
    clearTimeout(this.timer);
    const wait = this.wait();
    if (wait !== null) this.timer = setTimeout(() => { this.next(); this.update(); }, wait);
  }

  /** Milliseconds until the next step, or null when it is up to you. Never depends on anyone's cards. */
  private wait(): number | null {
    const t = this.t, h = t.hand, playing = !!h?.players.some((p) => p.id === ME && !p.folded);
    if (t.phase === "hand") {
      if (h!.phase === "runout") return playing ? 1500 : 500;
      if (h!.players[h!.toAct].id === ME) return null;
      return playing ? 350 + rnd() * 600 : 100;
    }
    if (t.phase !== "between") return null;
    const seat = t.seats.find((s) => s?.id === ME)!;
    if (t.running && seat.stack + seat.add === 0) return null; // you're broke: the game waits for your rebuy
    return h!.result!.showdown ? 3500 : playing ? 1500 : 700;
  }

  private next() {
    const t = this.t, h = t.hand!;
    if (t.phase === "hand" && h.phase === "bet") {
      const id = h.players[h.toAct].id, bot = this.bots.find((b) => b.id === id)!;
      const act = (action: Command & { type: "act" }) => this.do(id, action);
      act({ type: "act", hand: t.handNo, step: h.log.length, action: botAction(t, bot, rnd) });
      return;
    }
    if (t.phase === "between") for (const b of this.bots) { // short stacks top up
      const s = t.seats.find((x) => x?.id === b.id)!, amount = t.config.buyIn - s.stack;
      if (s.stack >= t.config.buyIn * .3) continue;
      this.do(b.id, { type: "buy", amount });
      this.do(ME, { type: "approveBuy", id: b.id, amount, yes: true });
    }
    tick(t, t.deadline!, cryptoRnd);
  }
}

/** A bot gets its own seat's view and the public actions. Nothing else. */
export function botAction(t: Table, bot: Bot, rnd: () => number) {
  const seen = t.hand!.log.filter((l) => ["fold", "check", "call", "raise"].includes(l.type)).map(({ id, street, type }) => ({ id, street, type }));
  return decide(view(t, bot.id, new Set(), 0).hand!, bot.id, seen, bot.style, rnd);
}
