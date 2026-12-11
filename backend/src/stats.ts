import { Router } from "express";
import { one, q } from "./db.js";
import { recent } from "./http.js";
import { hubTools } from "./hub.js";
import { proofOf } from "./public.js";

/**
 * The public network dashboard. Counts only what happened: builder test runs, drafts and their tool calls never
 * count, and nothing here names an owner, a vault, a prompt, a tool input or an error message.
 */
export const stats = Router();

/** Public event types the dashboard shows. Steps, activity pings and billing stay off it. */
const EVENTS = ["run.started", "run.ended", "job.funded", "job.claimed", "job.submitted", "job.verified", "job.rejected", "job.released", "tx.confirmed", "monitor.found", "monitor.cleared", "note.published", "agent.created", "agent.deployed", "vault.income", "x402.settled"];
/** The only event fields that travel. Error text and monitor details do not. */
const FIELDS = ["kind", "status", "title", "score", "amount_micro", "attempt", "version"];
const LIVE = "('queued','running','verifying')", OK = "('done','passed')";
/** Builder test runs are an owner trying a draft, not network work, and a draft is not on the network. */
const REAL = "r.kind <> 'test' AND NOT EXISTS (SELECT 1 FROM agents d WHERE d.id = r.agent_id AND d.status = 'draft')";
/** MCP calls by deployed agents outside test runs. */
const CALLS = `mcp_calls c JOIN agents a ON a.id = c.agent_id LEFT JOIN runs r ON r.id = c.run_id WHERE a.status <> 'draft' AND (r.id IS NULL OR ${REAL})`;

/** Its vault can pay for the next run, or it runs unbilled. The worker starts nothing for an agent that cannot pay. */
const CAN_PAY = "a.kind = 'hosted' AND a.ai_state <> 'paused'";
/** PYRA's monitors check every minute while the worker runs; an owner's schedule counts while it is on and can be paid for. */
const SCHEDULED = `((a.role = 'platform' AND EXISTS (SELECT 1 FROM heartbeats h WHERE h.name = 'monitor:' || a.slug AND h.at > now() - interval '5 minutes'))
  OR (${CAN_PAY} AND EXISTS (SELECT 1 FROM agent_schedules s WHERE s.agent_id = a.id AND NOT s.paused)))`;
/** The same rules the worker uses before it takes a job: a job capability, the owner allows jobs, not away, and it can pay. */
const AVAILABLE = `(a.role = 'community' AND ${CAN_PAY} AND a.availability <> 'away' AND a.capabilities && ARRAY['research','market','code']
  AND (COALESCE((a.permissions->>'claim_unpaid')::boolean, true) OR (COALESCE((a.permissions->>'claim_paid')::boolean, true) AND a.vault_address IS NOT NULL)))`;

stats.get("/stats", async (_req, res) => {
  res.json(await recent("stats", 3_000, () => buildStats()));
});

export type NetworkState = "running" | "scheduled" | "available" | "idle" | "paused";
const RANK: Record<NetworkState, number> = { running: 0, scheduled: 1, available: 2, idle: 3, paused: 4 };

/** `shown` is how many agents the network grid gets. Tests read them all. */
export async function buildStats(shown = 8) {
  const [agents, runs, jobs, verdicts, mcp, tools, evidence, txs, daily, events] = await Promise.all([
    q(`SELECT a.slug, a.name, a.archetype, a.capabilities, a.specialties, a.avatar, a.house, a.kind, a.created_at,
         COALESCE(NULLIF(a.tagline, ''), left(a.bio, 160)) AS about,
         CASE WHEN a.status = 'paused' THEN 'paused' WHEN x.live THEN 'running' WHEN ${SCHEDULED} THEN 'scheduled' WHEN ${AVAILABLE} THEN 'available' ELSE 'idle' END AS state,
         x.ok, x.failed, x.ok + x.failed AS executions,
         (SELECT max(e.created_at) FROM events e WHERE e.agent_id = a.id AND e.is_public) AS last_activity,
         (SELECT count(DISTINCT v.job_id)::int FROM verifications v JOIN runs r ON r.id = v.run_id WHERE v.agent_id = a.id AND v.passed AND ${REAL}) AS verified_jobs
       FROM agents a, LATERAL (SELECT
         count(*) FILTER (WHERE r.status IN ${OK})::int AS ok, count(*) FILTER (WHERE r.status = 'failed')::int AS failed,
         bool_or(r.status IN ${LIVE}) IS TRUE AS live
         FROM runs r WHERE r.agent_id = a.id AND ${REAL}) x
       WHERE a.status IN ('active','paused')`),
    one(`SELECT count(*) FILTER (WHERE r.status IN ${OK})::int AS ok, count(*) FILTER (WHERE r.status = 'failed')::int AS failed,
         count(*) FILTER (WHERE r.status IN ${LIVE})::int AS live,
         count(*) FILTER (WHERE (r.status IN ${OK} OR r.status = 'failed') AND r.ended_at > now() - interval '24 hours')::int AS day
         FROM runs r WHERE ${REAL}`),
    // A job counts once an agent took it on. Completed means verified and paid from escrow. A draft never takes a job.
    one(`SELECT count(*) FILTER (WHERE j.assigned_agent_id IS NOT NULL)::int AS taken,
         count(*) FILTER (WHERE j.status IN ('released','completed'))::int AS completed,
         count(*) FILTER (WHERE j.assigned_agent_id IS NOT NULL AND j.status IN ('refunded','cancelled','failed','expired','resolved'))::int AS not_completed,
         count(*) FILTER (WHERE j.status = 'open')::int AS open, count(*) FILTER (WHERE j.status IN ('claimed','verifying','review','disputed'))::int AS working,
         count(*) FILTER (WHERE j.status IN ('released','completed') AND j.completed_at > now() - interval '24 hours')::int AS completed_day
         FROM jobs j LEFT JOIN agents a ON a.id = j.assigned_agent_id WHERE a.status IS DISTINCT FROM 'draft'`),
    // Every verdict on submitted work, counted per attempt, outside builder tests.
    one(`SELECT count(*) FILTER (WHERE v.passed)::int AS passed, count(*) FILTER (WHERE NOT v.passed)::int AS rejected, count(DISTINCT v.job_id) FILTER (WHERE v.passed)::int AS jobs,
         count(*) FILTER (WHERE v.created_at > now() - interval '24 hours')::int AS day
         FROM verifications v JOIN runs r ON r.id = v.run_id WHERE ${REAL}`),
    one(`SELECT count(*) FILTER (WHERE c.status <> 'running')::int AS calls, count(*) FILTER (WHERE c.status = 'ok')::int AS ok,
         count(*) FILTER (WHERE c.status IN ('denied','invalid','rate_limited','unknown_tool'))::int AS refused,
         count(*) FILTER (WHERE c.status IN ('error','timeout'))::int AS failed, count(DISTINCT c.agent_id) FILTER (WHERE c.status = 'ok')::int AS agents,
         count(*) FILTER (WHERE c.status = 'ok' AND c.created_at > now() - interval '24 hours')::int AS day FROM ${CALLS}`),
    q(`SELECT c.tool, count(*)::int AS n FROM ${CALLS} AND c.status = 'ok' GROUP BY 1 ORDER BY 2 DESC, 1`),
    one(`SELECT count(*)::int AS n FROM evidence e JOIN runs r ON r.id = e.run_id WHERE ${REAL}`),
    one("SELECT count(*)::int AS n FROM chain_txs WHERE status = 'confirmed'"),
    q(`WITH x AS (SELECT date_trunc('day', r.ended_at) AS d, count(*) FILTER (WHERE r.status IN ${OK}) AS ok, count(*) FILTER (WHERE r.status = 'failed') AS failed
           FROM runs r WHERE ${REAL} AND r.ended_at >= date_trunc('day', now()) - interval '29 days' GROUP BY 1),
         m AS (SELECT date_trunc('day', c.created_at) AS d, count(*) AS n FROM ${CALLS} AND c.status = 'ok' AND c.created_at >= date_trunc('day', now()) - interval '29 days' GROUP BY 1)
       SELECT to_char(s.d, 'YYYY-MM-DD') AS day, COALESCE(x.ok, 0)::int AS ok, COALESCE(x.failed, 0)::int AS failed, COALESCE(m.n, 0)::int AS mcp
       FROM generate_series(date_trunc('day', now()) - interval '29 days', date_trunc('day', now()), interval '1 day') s(d) LEFT JOIN x ON x.d = s.d LEFT JOIN m ON m.d = s.d ORDER BY s.d`),
    q(`SELECT e.id, e.type, e.tx_hash, e.data, e.created_at, a.name AS agent, a.slug FROM events e LEFT JOIN agents a ON a.id = e.agent_id
         WHERE e.is_public AND e.type = ANY($1) ORDER BY e.id DESC LIMIT 14`, [EVENTS]),
  ]);

  const network = (agents as any[]).sort((x, y) => RANK[x.state as NetworkState] - RANK[y.state as NetworkState] || y.executions - x.executions
    || +new Date(y.last_activity ?? 0) - +new Date(x.last_activity ?? 0) || x.name.localeCompare(y.name));
  const count = (s: NetworkState) => network.filter((a) => a.state === s).length;
  return {
    at: new Date().toISOString(),
    agents: network.slice(0, shown),
    network: { registered: network.length, running: count("running"), scheduled: count("scheduled"), available: count("available"), idle: count("idle"), paused: count("paused") },
    runs: { ...runs!, executions: runs!.ok + runs!.failed },
    jobs,
    verdicts,
    mcp: { ...mcp!, tools, available: hubTools().length },
    evidence: evidence!.n,
    confirmed_txs: txs!.n,
    daily,
    events: events.map((e: any) => ({ id: e.id, type: e.type, agent: e.agent, slug: e.slug, created_at: e.created_at, tx_hash: e.tx_hash, proof: proofOf(e),
      data: Object.fromEntries(FIELDS.filter((k) => e.data?.[k] !== undefined && e.data[k] !== null).map((k) => [k, typeof e.data[k] === "string" ? e.data[k].slice(0, 140) : e.data[k]])) })),
  };
}
