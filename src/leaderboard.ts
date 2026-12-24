// Lifetime stats for signed-in players, across every table. One Durable Object for the whole site.
import { DurableObject } from "cloudflare:workers";
import type { GameId } from "./games.ts";
import type { Stat } from "./history.ts";

export interface Delta { id: string; name: string; game: GameId; stat: Stat }
const COLS = ["hands", "pre", "vpip", "pfr", "showdowns", "showdownsWon", "bb"] as const;

export class Leaderboard extends DurableObject {
  constructor(ctx: DurableObjectState, env: object) {
    super(ctx, env);
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS players (id TEXT PRIMARY KEY, name TEXT)");
    ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS stats (id TEXT, game TEXT, ${COLS.map((c) => c + " REAL").join(", ")}, PRIMARY KEY (id, game)) WITHOUT ROWID`);
  }
  add(deltas: Delta[]) {
    const sql = this.ctx.storage.sql;
    this.ctx.storage.transactionSync(() => {
      for (const { id, name, game, stat } of deltas) {
        sql.exec("INSERT INTO players VALUES (?, ?) ON CONFLICT (id) DO UPDATE SET name = excluded.name WHERE name <> excluded.name", id, name);
        sql.exec(`INSERT INTO stats VALUES (?, ?, ${COLS.map(() => "?").join(", ")}) ON CONFLICT (id, game) DO UPDATE SET ${COLS.map((c) => `${c} = ${c} + excluded.${c}`).join(", ")}`,
          id, game, ...COLS.map((c) => stat[c]));
      }
    });
  }
  all(): { name: string; games: Partial<Record<GameId, Stat>> }[] {
    const out = new Map<string, { name: string; games: Partial<Record<GameId, Stat>> }>();
    for (const row of this.ctx.storage.sql.exec("SELECT p.name, s.* FROM stats s JOIN players p ON p.id = s.id")) {
      const { id, name, game, ...stat } = row as unknown as { id: string; name: string; game: GameId } & Stat;
      if (!out.has(id)) out.set(id, { name, games: {} });
      out.get(id)!.games[game] = stat as Stat;
    }
    return [...out.values()];
  }
}
