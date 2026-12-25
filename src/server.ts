// Thin network layer: one Durable Object per table. All poker logic lives in table.ts and hand.ts.
import { DurableObject } from "cloudflare:workers";
import { type AuthEnv, type User, handleAuth, isMember, loginReady, memberId, userOf } from "./auth.ts";
import { cryptoRnd } from "./cards.ts";
import { RULES, type Saved, type Stats, addStats } from "./history.ts";
import { type Delta, Leaderboard } from "./leaderboard.ts";
import { type Command, type Table, adopt, command, join, joinMember, newTable, saveHand, tick, view, upgrade, viewReplay, viewStats } from "./table.ts";

export { Leaderboard };
interface Env extends AuthEnv { TABLES: DurableObjectNamespace<PokerTable>; LEADERBOARD: DurableObjectNamespace<Leaderboard> }
const KEEP_MS = 24 * 60 * 60 * 1000; // how long hands can be replayed
const hex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const { pathname: path, origin } = new URL(req.url);
    if (path.startsWith("/api/auth/")) return handleAuth(req, env);
    if (path === "/api/me") return Response.json({ login: loginReady(env), name: (await userOf(req, env))?.name ?? null }, { headers: { "Cache-Control": "no-store" } });
    if (path === "/api/new" && req.method === "POST") {
      // Stops strangers using up the free plan. Without Discord set up (local testing), anyone can.
      if (loginReady(env) && !(await userOf(req, env))) return new Response("Sign in with Discord to make a table", { status: 401 });
      const id = hex(crypto.getRandomValues(new Uint8Array(12))); // 96 random bits: not guessable
      await env.TABLES.getByName(id).create();
      return Response.json({ id });
    }
    const m = path.match(/^\/api\/table\/([0-9a-f]{24})$/);
    if (m && req.headers.get("Upgrade") === "websocket") {
      if (req.headers.get("Origin") !== origin) return new Response("Wrong site", { status: 403 }); // no other site may use your sign-in
      const on = new Request(req), user = await userOf(req, env);
      on.headers.delete("X-User"); // never trust this from outside
      if (user) on.headers.set("X-User", encodeURIComponent(JSON.stringify(user)));
      return env.TABLES.getByName(m[1]).fetch(on);
    }
    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;

export class PokerTable extends DurableObject<Env> {
  t: Table | undefined;
  owner: string | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong")); // does not wake the object
    ctx.blockConcurrencyWhile(async () => {
      if (env.OWNER_DISCORD_ID) this.owner = await memberId(env.OWNER_DISCORD_ID.trim());
      this.t = await ctx.storage.get<Table>("table");
      if (this.t) this.t = upgrade(this.t);
    });
  }

  async create() {
    if (this.t) return;
    this.t = newTable();
    this.ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS hands (no INTEGER PRIMARY KEY, at INTEGER, data TEXT)");
    await this.ctx.storage.put("table", this.t);
  }

  async fetch(req: Request): Promise<Response> {
    const { 0: client, 1: server } = new WebSocketPair();
    const user = req.headers.get("X-User");
    server.serializeAttachment({ user: user && JSON.parse(decodeURIComponent(user)) });
    this.ctx.acceptWebSocket(server); // hibernation API: idle tables cost nothing
    if (!this.t) server.send(JSON.stringify({ gone: true }));
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer) {
    try {
      if (typeof raw !== "string" || raw.length > 2000) throw new Error("Bad message");
      if (!this.t) return ws.close();
      const msg = JSON.parse(raw), now = Date.now(), t = this.t;
      if (msg.type === "hello") {
        // The browser keeps a secret token. Only its hash is ever used or shown as an id.
        if (!/^[0-9a-f]{32}$/.test(msg.token)) throw new Error("Bad token");
        const sum = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(msg.token));
        const guest = hex(new Uint8Array(sum)).slice(0, 16), user: User | null = ws.deserializeAttachment()?.user ?? null;
        ws.serializeAttachment({ user, id: user?.id ?? guest });
        if (user) {
          const before = this.t.people[user.id]?.name;
          this.t = adopt(this.t, guest, user.id);
          joinMember(this.t, user.id, user.name);
          if (this.t.people[user.id].name !== before) return await this.save();
        }
        return this.broadcast();
      }
      const id = this.idOf(ws);
      if (!id) throw new Error("Say hello first");
      if (msg.type === "stats") {
        if (!msg.lifetime) return ws.send(JSON.stringify({ stats: viewStats(t) }));
        if (!isMember(id)) throw new Error("Sign in with Discord to see lifetime stats");
        return ws.send(JSON.stringify({ stats: await this.env.LEADERBOARD.getByName("all").all(), lifetime: true }));
      }
      if (msg.type === "hands") {
        this.purge(now);
        const hands = this.ctx.storage.sql.exec<{ no: number; data: string }>("SELECT no, data FROM hands ORDER BY no DESC").toArray().flatMap((r) => {
          const s: Saved = JSON.parse(r.data);
          return s.v === RULES ? [{ no: r.no, game: s.options.game, net: s.net[id] ?? null,
            won: Object.entries(s.won).map(([k, n]) => ({ name: k === "ghost" ? "Ghost" : s.names[k], n })) }] : [];
        });
        return ws.send(JSON.stringify({ hands }));
      }
      if (msg.type === "replay") {
        const [row] = this.ctx.storage.sql.exec<{ data: string }>("SELECT data FROM hands WHERE no = ?", Number(msg.no) || 0).toArray();
        if (!row || JSON.parse(row.data).v !== RULES) throw new Error("That hand is gone");
        return ws.send(JSON.stringify({ replay: { no: msg.no, frames: viewReplay(JSON.parse(row.data), id) } }));
      }
      if (msg.type === "name") {
        if (isMember(id)) throw new Error("You go by your Discord name");
        join(t, id, msg.name);
      }
      else if (msg.type === "ranked" || msg.type === "clearLifetime") {
        if (id !== this.owner) throw new Error("Only the site owner can do that");
        if (msg.type === "ranked") t.ranked = !!msg.on;
        else {
          const board = this.env.LEADERBOARD.getByName("all");
          await board.clear();
          return ws.send(JSON.stringify({ stats: await board.all(), lifetime: true }));
        }
      }
      else if (msg.type === "takeHost") {
        if (this.online().has(t.host)) throw new Error("The host is still here");
        if (t.people[id]) t.host = id;
      } else command(t, id, msg as Command, now, cryptoRnd);
      await this.save();
    } catch (e) {
      ws.send(JSON.stringify({ error: e instanceof Error ? e.message : "Something went wrong" }));
    }
  }

  async alarm() {
    if (!this.t) return;
    tick(this.t, Date.now(), cryptoRnd);
    await this.save();
  }

  webSocketClose(ws: WebSocket) { ws.close(); this.broadcast(ws); }
  webSocketError(ws: WebSocket) { this.broadcast(ws); }

  private lastSaved = "";
  private async save() {
    const t = this.t!, now = Date.now();
    this.purge(now);
    const hand = t.phase !== "hand" && now - t.endedAt < KEEP_MS ? saveHand(t) : null;
    if (hand) { // saved again if someone shows their cards
      const data = JSON.stringify(hand);
      if (data !== this.lastSaved) this.ctx.storage.sql.exec("INSERT OR REPLACE INTO hands VALUES (?, ?, ?)", t.handNo, t.endedAt, data);
      this.lastSaved = data;
    }
    if (t.hand?.result && t.phase !== "hand" && t.reported !== t.handNo) {
      t.reported = t.handNo;
      if (t.handRanked) this.report(t);
    }
    await this.ctx.storage.put("table", t);
    // When nothing is happening, wake up only to delete old hands.
    const next = t.deadline ?? this.oldest()?.at;
    if (next === undefined) await this.ctx.storage.deleteAlarm();
    else await this.ctx.storage.setAlarm(t.deadline ?? next + KEEP_MS);
    this.broadcast();
  }
  /** Add the hand that just ended to signed-in players' lifetime stats. Play never waits for this. */
  private report(t: Table) {
    const stats: Stats = {}, h = t.hand!;
    addStats(stats, h);
    const deltas = Object.entries(stats).filter(([id]) => isMember(id)).map(([id, g]): Delta => ({ id, name: t.people[id].name, game: h.game, stat: g[h.game]! }));
    if (deltas.length) this.ctx.waitUntil(this.env.LEADERBOARD.getByName("all").add(deltas).catch((e) => console.error("Lifetime stats not saved:", e)));
  }
  private oldest = () => this.ctx.storage.sql.exec<{ no: number; at: number }>("SELECT no, at FROM hands ORDER BY no LIMIT 1").toArray()[0];
  private purge(now: number) {
    for (let o = this.oldest(); o && now - o.at >= KEEP_MS; o = this.oldest()) this.ctx.storage.sql.exec("DELETE FROM hands WHERE no = ?", o.no);
  }

  private idOf = (ws: WebSocket): string | null => ws.deserializeAttachment()?.id ?? null;
  private online(except?: WebSocket) {
    return new Set(this.ctx.getWebSockets().filter((w) => w !== except && w.readyState === 1).map(this.idOf).filter((x) => x !== null));
  }
  private broadcast(except?: WebSocket) {
    if (!this.t) return;
    const online = this.online(except), now = Date.now(), login = loginReady(this.env);
    for (const ws of this.ctx.getWebSockets()) {
      const id = this.idOf(ws);
      if (ws === except || !id) continue;
      try { ws.send(JSON.stringify({ ...view(this.t, id, online, now), login, owner: id === this.owner })); } catch { /* closing */ }
    }
  }
}
