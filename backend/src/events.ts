import pg from "pg";
import { env } from "./config.js";
import { one, pool, type Q } from "./db.js";

export interface PyraEvent {
  id: number;
  type: string;
  owner_user_id: string | null;
  client_user_id: string | null;
  is_public: boolean;
  agent_id: string | null;
  job_id: string | null;
  run_id: string | null;
  tx_hash: string | null;
  data: Record<string, unknown>;
  created_at: string;
}

type Emit = Partial<Omit<PyraEvent, "id" | "created_at" | "type">> & { type: string };

/**
 * Appends to the event log, then notifies. NOTIFY is transactional, so listeners only hear about
 * events whose transaction committed. The payload is the id; listeners read the row.
 * Anything about a private job, an owner's test or an undeployed agent is forced private here, whoever calls this.
 */
export async function emit(e: Emit, c: Q = pool): Promise<PyraEvent> {
  const row = (await one<PyraEvent>(
    `INSERT INTO events (type, owner_user_id, is_public, agent_id, job_id, run_id, tx_hash, data, client_user_id)
     VALUES ($1, COALESCE($2, (SELECT owner_user_id FROM agents WHERE id = $4)),
       $3 AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.visibility = 'private' AND j.id = COALESCE($5, (SELECT r.job_id FROM runs r WHERE r.id = $6)))
          AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.id = $6 AND r.kind = 'test')
          AND NOT EXISTS (SELECT 1 FROM agents a WHERE a.id = $4 AND a.status = 'draft'),
       $4, $5, $6, $7, $8,
       (SELECT j.client_user_id FROM jobs j WHERE j.visibility = 'private' AND j.id = COALESCE($5, (SELECT r.job_id FROM runs r WHERE r.id = $6)))) RETURNING *`,
    [e.type, e.owner_user_id ?? null, e.is_public ?? true, e.agent_id ?? null, e.job_id ?? null, e.run_id ?? null, e.tx_hash ?? null, JSON.stringify(e.data ?? {})],
    c,
  ))!;
  await c.query("SELECT pg_notify('pyra_events', $1)", [String(row.id)]);
  return row;
}

/** Sets the state the Living Office renders. Always a reflection of a run, job or transaction. */
export async function setActivity(agentId: string, activity: { state: string; detail?: string; job_id?: string | null; run_id?: string | null; reported?: boolean }, c: Q = pool) {
  await c.query("UPDATE agents SET activity = $2 WHERE id = $1", [agentId, JSON.stringify({ ...activity, since: new Date().toISOString() })]);
  await emit({ type: "agent.activity", agent_id: agentId, job_id: activity.job_id ?? null, run_id: activity.run_id ?? null, data: { state: activity.state, detail: activity.detail, ...(activity.reported ? { reported: true } : {}) } }, c);
}

/** A refused connection has no message of its own, only a code. */
export const why = (e: unknown) => ((e as Error).message || (e as { code?: string }).code || String(e)).split("\n")[0];

/** Dedicated LISTEN connection that reconnects, replaying anything missed by id. */
export function listen(onEvent: (e: PyraEvent) => void): () => Promise<void> {
  let client: pg.Client | null = null;
  let stopped = false;
  let last = -1;
  let floor = 0;
  let draining: Promise<void> = Promise.resolve();
  // Ids are handed out before commit, so a lower id can appear after a higher one. Re-read a window.
  const seen = new Set<number>();

  const drain = () => {
    draining = draining.then(async () => {
      const { rows } = await pool.query<PyraEvent>("SELECT * FROM events WHERE id > $1 ORDER BY id LIMIT 700", [Math.max(floor, last - 200)]);
      for (const r of rows) {
        if (seen.has(r.id)) continue;
        seen.add(r.id);
        if (seen.size > 5000) for (const x of seen) { if (x < last - 1000) seen.delete(x); }
        last = Math.max(last, r.id);
        onEvent(r);
      }
      if (rows.length === 700) drain();
    }).catch((e) => console.error("[events]", why(e)));
  };

  // One attempt at a time. A refused connection reports its failure twice, and answering both would double the attempts every time.
  let timer: NodeJS.Timeout | null = null, tries = 0;
  const again = () => { if (!stopped) timer ??= setTimeout(() => { timer = null; void connect(); }, Math.min(15_000, 1_000 * 2 ** tries++)); };
  const connect = async () => {
    if (stopped) return;
    const c = new pg.Client({ connectionString: env.DATABASE_URL, ssl: env.DATABASE_SSL ? { rejectUnauthorized: true } : false, connectionTimeoutMillis: 10_000, keepAlive: true });
    client = c;
    c.on("notification", drain);
    c.on("error", () => {});
    c.on("end", () => { if (client === c) { client = null; again(); } });
    try {
      if (last < 0) last = (await one<{ m: number }>("SELECT COALESCE(max(id), 0) AS m FROM events"))!.m, floor = last;
      await c.connect();
      await c.query("LISTEN pyra_events");
      tries = 0;
      drain();
    } catch (e) {
      console.error("[events] listen failed:", why(e));
      if (client === c) client = null;
      c.end().catch(() => {});
      again();
    }
  };
  void connect();
  return async () => { stopped = true; if (timer) clearTimeout(timer); await client?.end().catch(() => {}); };
}
