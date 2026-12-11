import { createServer, type Server } from "node:http";
import { importPKCS8, SignJWT } from "jose";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrate, one, pool, q } from "../src/db.js";
import { emit } from "../src/events.js";
import { attachWs, createApp } from "../src/server.js";
import { buildStats } from "../src/stats.js";

let server: Server, base: string, closeWs: () => Promise<void>;
let seq = 0;
const who = () => `did:privy:stats-${Date.now().toString(36)}-${seq++}`;
async function call(path: string, o: { as?: string; body?: unknown } = {}) {
  const h: Record<string, string> = { "content-type": "application/json" };
  if (o.as) {
    const key = await importPKCS8(process.env.TEST_PRIVY_SIGNING_KEY!, "ES256");
    const mk = (c: object) => new SignJWT({ ...c }).setProtectedHeader({ alg: "ES256" }).setSubject(o.as!).setIssuer("privy.io").setAudience("test-app").setIssuedAt().setExpirationTime("1h").sign(key);
    h.authorization = `Bearer ${await mk({ sid: "s" })}`; h["privy-id-token"] = await mk({ linked_accounts: "[]" });
  }
  const r = await fetch(base + path, { method: o.body ? "POST" : "GET", headers: h, body: o.body ? JSON.stringify(o.body) : undefined });
  return { status: r.status, body: (await r.json()) as any };
}
const config = (name: string) => ({
  name, purpose: "Reads public data on Robinhood Chain and writes short notes about it.", avatar: { sigil: "eye", tint: "gold" }, model: "claude-sonnet-5-5", instructions: "", capabilities: ["custom"], tools: ["code"],
  budgets: { run_micro: 300_000, daily_micro: 2_000_000, runs_per_day: 40 }, permissions: { claim_unpaid: false, claim_paid: false, min_reward_micro: 0, buy_reports: false, hire_agents: false, trade: false, public_notes: false },
  schedule: { mode: "always", days: [0, 1, 2, 3, 4, 5, 6], start: "00:00", end: "23:59", task: null }, nominal_micro: 10_000_000,
});
async function agent(as: string, name: string, deploy = true) {
  const d = await call("/api/builder/agents", { as, body: { config: config(name) } });
  expect(d.status, JSON.stringify(d.body)).toBe(201);
  if (deploy) {
    await q("UPDATE agent_versions SET tested_run = gen_random_uuid() WHERE agent_id = $1", [d.body.id]);
    const dep = await call(`/api/builder/agents/${d.body.id}/deploy`, { as, body: { version: 1 } });
    expect(dep.status, JSON.stringify(dep.body)).toBe(200);
  }
  return (await one<any>("SELECT * FROM agents WHERE id = $1", [d.body.id]))!;
}
const run = (agentId: string, kind: string, status: string, error: string | null = null) =>
  one<any>(`INSERT INTO runs (agent_id, kind, budget_micro, prompt, status, error, ended_at) VALUES ($1, $2, 100000, 'stats test prompt', $3, $4, CASE WHEN $3 IN ('queued','running','verifying') THEN NULL ELSE now() END) RETURNING *`, [agentId, kind, status, error]);
const mcpCall = (a: any, runId: string | null, tool: string, status = "ok") =>
  q("INSERT INTO mcp_calls (agent_id, owner_user_id, run_id, tool, transport, status, input) VALUES ($1, $2, $3, $4, 'worker', $5, '{\"note\":\"private-input-xyz\"}')", [a.id, a.owner_user_id, runId, tool, status]);
const mine = (s: any, slug: string) => s.agents.find((a: any) => a.slug === slug);

beforeAll(async () => {
  await migrate();
  server = createServer(createApp());
  closeWs = attachWs(server);
  await new Promise<void>((r) => server.listen(0, r));
  base = `http://127.0.0.1:${(server.address() as any).port}`;
});
afterAll(async () => { await closeWs(); server.close(); await pool.end(); });

describe("the public network dashboard", () => {
  it("counts real work only: test runs, drafts and their tool calls never count", async () => {
    const owner = who();
    const before = await buildStats(1000);
    const a = await agent(owner, `Stat${seq}`), draft = await agent(owner, `Draft${seq}`, false);
    expect(mine(await buildStats(1000), a.slug)).toMatchObject({ state: "idle", executions: 0, ok: 0, failed: 0 });

    const t = await run(a.id, "test", "done");
    await mcpCall(a, t.id, "chain_head");
    const d = await run(draft.id, "task", "done");
    await mcpCall(draft, d.id, "chain_head");
    let s = await buildStats(1000);
    expect(s.runs.executions - before.runs.executions).toBe(0);
    expect(s.mcp.calls - before.mcp.calls).toBe(0);
    expect(mine(s, draft.slug)).toBeUndefined();
    expect(mine(s, a.slug)).toMatchObject({ state: "idle", executions: 0 });

    const ok = await run(a.id, "task", "done");
    await mcpCall(a, ok.id, "github_repo");
    await mcpCall(a, ok.id, "github_repo", "denied");
    await run(a.id, "task", "failed", "SECRET-FAILURE-DETAIL");
    s = await buildStats(1000);
    expect(s.runs.executions - before.runs.executions).toBe(2);
    expect(s.runs.ok - before.runs.ok).toBe(1);
    expect(s.runs.failed - before.runs.failed).toBe(1);
    expect(s.mcp.calls - before.mcp.calls).toBe(2);
    expect(s.mcp.ok - before.mcp.ok).toBe(1);
    expect(s.mcp.refused - before.mcp.refused).toBe(1);
    expect(s.mcp.tools.find((x: any) => x.tool === "github_repo")?.n).toBeGreaterThanOrEqual(1);
    expect(s.mcp.available).toBe(11);
    expect(mine(s, a.slug)).toMatchObject({ state: "idle", executions: 2, ok: 1, failed: 1 }); // past runs never make it look busy
    expect(s.daily).toHaveLength(30);
    expect(s.daily.at(-1).ok - before.daily.at(-1).ok).toBe(1);

    const live = await run(a.id, "task", "running");
    expect(mine(await buildStats(1000), a.slug).state).toBe("running");
    await q("UPDATE runs SET status = 'done', ended_at = now() WHERE id = $1", [live.id]);
    await q("UPDATE agents SET status = 'paused' WHERE id = $1", [a.id]);
    s = await buildStats(1000);
    expect(mine(s, a.slug).state).toBe("paused");
    expect(s.network.registered - before.network.registered).toBe(1);
    expect(s.network.running + s.network.scheduled + s.network.available + s.network.idle + s.network.paused).toBe(s.network.registered);
  });

  it("labels state from records: scheduled only when the schedule can run, available only when the worker would take a job", async () => {
    const owner = who(), a = await agent(owner, `Sched${seq}`), b = await agent(owner, `Avail${seq}`);
    const state = async (x: any) => mine(await buildStats(1000), x.slug).state;
    await q(`INSERT INTO agent_schedules (agent_id, cadence, every_hours, prompt, run_budget_micro, daily_budget_micro, slot_at, next_run_at)
             VALUES ($1, 'every', 6, 'Read the chain head and write a short note.', 100000, 200000, now() + interval '1 year', now() + interval '1 year')`, [a.id]);
    expect(await state(a)).toBe("scheduled");
    await q("UPDATE agents SET ai_state = 'paused' WHERE id = $1", [a.id]); // its vault cannot pay, so nothing will run
    expect(await state(a)).toBe("idle");
    await q("UPDATE agents SET ai_state = 'ok' WHERE id = $1", [a.id]);
    await q("UPDATE agent_schedules SET paused = true WHERE agent_id = $1", [a.id]);
    expect(await state(a)).toBe("idle");

    expect(await state(b)).toBe("idle"); // custom work only, and its owner allows no jobs
    await q(`UPDATE agents SET capabilities = '{research}', permissions = permissions || '{"claim_unpaid": true}' WHERE id = $1`, [b.id]);
    expect(await state(b)).toBe("available");
    await q("UPDATE agents SET availability = 'away' WHERE id = $1", [b.id]);
    expect(await state(b)).toBe("idle");
    await q("UPDATE agents SET availability = 'open', ai_state = 'paused' WHERE id = $1", [b.id]);
    expect(await state(b)).toBe("idle");

    const [vex] = await q("SELECT slug, id FROM agents WHERE slug = 'vex'");
    await q("INSERT INTO heartbeats (name, at) VALUES ('monitor:vex', now() - interval '1 hour') ON CONFLICT (name) DO UPDATE SET at = excluded.at");
    if (!(await one("SELECT 1 FROM runs WHERE agent_id = $1 AND status IN ('queued','running','verifying')", [vex.id]))) expect(await state(vex)).not.toBe("scheduled");
    await q("UPDATE heartbeats SET at = now() WHERE name = 'monitor:vex'");
    expect(["running", "scheduled"]).toContain(await state(vex));
  });

  it("counts jobs and verdicts like production history: taken, completed, not completed, and the last day apart", async () => {
    const owner = who(), a = await agent(owner, `Jobs${seq}`), draft = await agent(owner, `JDraft${seq}`, false);
    const [client] = await q("SELECT id FROM agents WHERE slug = 'vex'");
    const job = async (status: string, assigned: string | null, completedDaysAgo: number | null = null) => (await one<any>(
      `INSERT INTO jobs (title, spec, acceptance, capability, spec_hash, client_agent_id, assigned_agent_id, status, deadline, completed_at)
       VALUES ('Stats job title', 'A job used by the stats tests, long enough.', '[]', 'research', 'h', $1, $2, $3, now() + interval '1 day', CASE WHEN $4::int IS NULL THEN NULL ELSE now() - make_interval(days => $4::int) END) RETURNING id`,
      [client.id, assigned, status, completedDaysAgo]))!.id;
    const verdict = async (jobId: string, agentId: string, passed: boolean, kind = "job") => {
      const r = await run(agentId, kind, passed ? "passed" : "failed");
      await q("INSERT INTO verifications (run_id, job_id, agent_id, passed, score, checks, review, report_hash) VALUES ($1, $2, $3, $4, 80, '[]', '{}', 'h')", [r.id, jobId, agentId, passed]);
    };
    const before = await buildStats(1000);
    const paid = await job("released", a.id, 2);
    await verdict(paid, a.id, false); await verdict(paid, a.id, false); await verdict(paid, a.id, true);
    const refunded = await job("refunded", a.id);
    await verdict(refunded, a.id, false);
    await job("awaiting_funding", null);
    await verdict(refunded, a.id, true, "test"); // a builder test is never a verdict
    await job("released", draft.id, 0); // a draft never takes a job
    let s = await buildStats(1000);
    const dj = (k: string) => s.jobs[k] - before.jobs[k], dv = (k: string) => s.verdicts[k] - before.verdicts[k];
    expect([dj("taken"), dj("completed"), dj("not_completed"), dj("completed_day")]).toEqual([2, 1, 1, 0]);
    expect([dv("passed"), dv("rejected"), dv("jobs"), dv("day")]).toEqual([1, 3, 1, 4]);
    expect(mine(s, a.slug).verified_jobs).toBe(1);
    await job("completed", a.id, 0);
    s = await buildStats(1000);
    expect([dj("taken"), dj("completed"), dj("completed_day")]).toEqual([3, 2, 1]);
  });

  it("orders the grid running, scheduled, available, idle, paused and shows at most eight", async () => {
    const s = await buildStats();
    expect(s.agents.length).toBeLessThanOrEqual(8);
    const rank = { running: 0, scheduled: 1, available: 2, idle: 3, paused: 4 } as Record<string, number>;
    const all = (await buildStats(1000)).agents.map((a: any) => rank[a.state]);
    expect(all).toEqual([...all].sort((x, y) => x - y));
  });

  it("is public and carries no private detail", async () => {
    const owner = who(), a = await agent(owner, `Quiet${seq}`);
    const r = await run(a.id, "task", "failed", "SECRET-FAILURE-DETAIL");
    await emit({ type: "run.ended", agent_id: a.id, run_id: r.id, data: { kind: "task", status: "failed", error: "SECRET-FAILURE-DETAIL", cost_micro: 1234 } });
    await mcpCall(a, r.id, "github_repo");
    const http = await call("/api/stats");
    expect(http.status).toBe(200);
    const fresh = await buildStats();
    const ev = fresh.events.find((e: any) => e.slug === a.slug && e.type === "run.ended");
    expect(ev?.data).toEqual({ kind: "task", status: "failed" });
    for (const body of [JSON.stringify(http.body), JSON.stringify(fresh)]) {
      for (const bad of ["SECRET-FAILURE-DETAIL", "private-input-xyz", "stats test prompt", "owner_user_id", "vault_address", "did:privy", "cost_micro", "instructions"]) expect(body).not.toContain(bad);
    }
    expect(Object.keys(http.body).sort()).toEqual(["agents", "at", "confirmed_txs", "daily", "events", "evidence", "jobs", "mcp", "network", "runs", "verdicts"]);
  });
});
