// Lifetime stats for signed-in players, across every table. One Durable Object for the whole site.
import { DurableObject } from "cloudflare:workers";
import type { GameId } from "./games.ts";
import { STATS, type Stat } from "./history.ts";

export interface Delta { id: string; name: string; game: GameId; stat: Stat }

export class Leaderboard extends DurableObject {
  constructor(ctx: DurableObjectState, env: object) {
    super(ctx, env);
    const sql = ctx.storage.sql;
    sql.exec("CREATE TABLE IF NOT EXISTS players (id TEXT PRIMARY KEY, name TEXT)");
    sql.exec("CREATE TABLE IF NOT EXISTS stats (id TEXT, game TEXT, hands REAL DEFAULT 0, PRIMARY KEY (id, game)) WITHOUT ROWID");
    // Adding a stat to STATS is enough: its column appears here.
    const have = new Set(sql.exec<{ name: string }>("PRAGMA table_info(stats)").toArray().map((c) => c.name));
    for (const c of STATS) if (!have.has(c)) sql.exec(`ALTER TABLE stats ADD COLUMN ${c} REAL DEFAULT 0`);
  }
  add(deltas: Delta[]) {
    const sql = this.ctx.storage.sql;
    this.ctx.storage.transactionSync(() => {
      for (const { id, name, game, stat } of deltas) {
        const cols = STATS.filter((c) => stat[c]);
        sql.exec("INSERT INTO players VALUES (?, ?) ON CONFLICT (id) DO UPDATE SET name = excluded.name WHERE name <> excluded.name", id, name);
        sql.exec(`INSERT INTO stats (id, game, ${cols.join(", ")}) VALUES (?, ?${", ?".repeat(cols.length)}) ON CONFLICT (id, game) DO UPDATE SET ${cols.map((c) => `${c} = ${c} + excluded.${c}`).join(", ")}`,
          id, game, ...cols.map((c) => stat[c]!));
      }
    });
  }
  clear() {
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec("DELETE FROM stats");
      this.ctx.storage.sql.exec("DELETE FROM players");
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
