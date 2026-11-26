import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { env } from "./config.js";

// BIGINT columns hold micro-dollars and block numbers, all inside 2^53. NUMERIC stays text.
pg.types.setTypeParser(20, (v) => {
  const n = Number(v);
  if (!Number.isSafeInteger(n)) throw new Error("bigint column exceeds safe range");
  return n;
});

export const pool = new pg.Pool({
  connectionString: env.DATABASE_URL,
  ssl: env.DATABASE_SSL ? { rejectUnauthorized: true } : false,
  max: 12,
  // A database that stops answering fails the query instead of holding every caller for ever.
  connectionTimeoutMillis: 10_000, statement_timeout: 60_000, idle_in_transaction_session_timeout: 180_000, keepAlive: true,
  options: "-c search_path=pyra -c timezone=UTC",
});
pool.on("error", (e) => console.error("[db] idle client error:", e.message));
// A connection lost while a query holds it also emits an error event. The query itself rejects; without a listener the process would end.
pool.on("connect", (c) => { c.on("error", (e) => console.error("[db] connection lost:", e.message)); });

export type Q = Pick<pg.PoolClient, "query">;

export async function q<T extends pg.QueryResultRow = any>(sql: string, args: unknown[] = [], c: Q = pool): Promise<T[]> {
  return (await c.query<T>(sql, args)).rows;
}
export async function one<T extends pg.QueryResultRow = any>(sql: string, args: unknown[] = [], c: Q = pool): Promise<T | undefined> {
  return (await q<T>(sql, args, c))[0];
}

export async function tx<T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    const r = await fn(c);
    await c.query("COMMIT");
    return r;
  } catch (e) {
    await c.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

/** Forward-only SQL migrations. An edited migration that already ran is refused. */
export async function migrate(): Promise<string[]> {
  const dir = fileURLToPath(new URL("../migrations/", import.meta.url));
  const c = await pool.connect();
  const ran: string[] = [];
  try {
    await c.query("SET statement_timeout = 0"); // an index on a large table may take its time
    await c.query("SELECT pg_advisory_lock(704663)");
    await c.query("CREATE SCHEMA IF NOT EXISTS pyra");
    await c.query(
      "CREATE TABLE IF NOT EXISTS pyra.schema_migrations (name TEXT PRIMARY KEY, sha256 TEXT NOT NULL, at TIMESTAMPTZ NOT NULL DEFAULT now())",
    );
    for (const name of readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) {
      const sql = readFileSync(dir + name, "utf8").replace(/\r\n/g, "\n");
      const sha = createHash("sha256").update(sql).digest("hex");
      const prev = (await c.query("SELECT sha256 FROM pyra.schema_migrations WHERE name = $1", [name])).rows[0];
      if (prev) {
        if (prev.sha256 !== sha) throw new Error(`migration ${name} changed after it was applied`);
        continue;
      }
      await c.query("BEGIN");
      try {
        await c.query(sql);
        await c.query("INSERT INTO pyra.schema_migrations (name, sha256) VALUES ($1, $2)", [name, sha]);
        await c.query("COMMIT");
      } catch (e) {
        await c.query("ROLLBACK");
        throw e;
      }
      ran.push(name);
    }
  } finally {
    await c.query("SELECT pg_advisory_unlock(704663)").catch(() => {});
    await c.query("RESET statement_timeout").catch(() => {});
    c.release();
  }
  return ran;
}
