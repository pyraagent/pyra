/**
 * Live check of the Scheduler with the real model, run by hand only, against a stack started with LIVE_AI=1:
 *   npx tsx test/live-schedule.ts
 * One Haiku agent, one Run Now, $0.05 a run and $0.10 a day on the schedule, inside the stack's own hard ceiling.
 * It deploys without a paid test run (the version is marked tested in the database), so the only model spend is the task itself.
 */
import { readFileSync } from "node:fs";

Object.assign(process.env, JSON.parse(readFileSync(new URL("./.env.test.json", import.meta.url), "utf8")));
const { one, pool, q } = await import("../src/db.js");
const { USDG } = await import("../src/config.js");
const API = "http://localhost:8790", did = `did:privy:live-sch-${Date.now()}`;
const t = await (await fetch(`http://localhost:8791/?did=${encodeURIComponent(did)}`)).json();
const call = async (path: string, o: { method?: string; body?: unknown } = {}) => {
  const r = await fetch(API + path, { method: o.method ?? (o.body ? "POST" : "GET"), headers: { "content-type": "application/json", authorization: `Bearer ${t.access}`, "privy-id-token": t.id }, body: o.body ? JSON.stringify(o.body) : undefined });
  const b: any = await r.json();
  if (!r.ok) throw new Error(`${path}: ${r.status} ${JSON.stringify(b)}`);
  return b;
};
const check = (ok: boolean, what: string) => { console.log(`${ok ? "PASS" : "FAIL"} ${what}`); if (!ok) process.exitCode = 1; };

const d = await call("/api/builder/agents", { body: { config: {
  name: `Liveclock ${Date.now() % 10000}`, purpose: "Reads one token address on the chain and writes a one-line note.", avatar: { sigil: "eye", tint: "gold" }, model: "claude-haiku-5-5",
  instructions: "Be brief. One chain read is enough.", capabilities: ["custom"], tools: ["chain"],
  budgets: { run_micro: 50_000, daily_micro: 100_000, runs_per_day: 3 }, permissions: { claim_unpaid: false, claim_paid: false, min_reward_micro: 0, buy_reports: false, hire_agents: false, trade: false, public_notes: false },
  schedule: { mode: "always", days: [0, 1, 2, 3, 4, 5, 6], start: "00:00", end: "23:59", task: null }, nominal_micro: 10_000_000,
} } });
await q("UPDATE agent_versions SET tested_run = gen_random_uuid() WHERE agent_id = $1", [d.id]);
await call(`/api/builder/agents/${d.id}/deploy`, { body: { version: 1 } });
await call(`/api/agents/${d.id}/schedule`, { method: "PUT", body: { cadence: "daily", every_hours: null, daily_at: "06:00", prompt: `Read the USDG token at ${USDG} with chain_address, then publish a one-line note saying whether it holds code, citing the evidence id.`, run_budget_micro: 50_000, daily_budget_micro: 100_000 } });
const { run_id } = await call(`/api/agents/${d.id}/schedule/run`, { body: {} });
console.log("run started");

let r: any;
for (let i = 0; i < 120; i++) {
  r = await one("SELECT status, error, cost_micro, budget_micro, step FROM runs WHERE id = $1", [run_id]);
  if (!["queued", "running", "verifying"].includes(r.status)) break;
  await new Promise((s) => setTimeout(s, 2000));
}
const steps = await q("SELECT kind, name, is_error FROM run_steps WHERE run_id = $1 ORDER BY id", [run_id]);
const note = await one("SELECT title, body, refs, is_public FROM agent_notes WHERE run_id = $1", [run_id]);
const usage = await one("SELECT count(*)::int AS calls, COALESCE(sum(cost_micro), 0)::bigint AS cost, string_agg(DISTINCT model, ',') AS models FROM ai_usage WHERE run_id = $1", [run_id]);
console.log(`status=${r.status}${r.error ? ` error=${r.error}` : ""} steps=${steps.map((s) => s.name + (s.is_error ? "!" : "")).join(" > ")}`);
console.log(`model calls=${usage?.calls} models=${usage?.models} cost=$${(Number(r.cost_micro) / 1e6).toFixed(4)} budget=$${(Number(r.budget_micro) / 1e6).toFixed(2)}`);
if (note) console.log(`note: ${note.title} | ${note.body.slice(0, 200)}`);
check(r.status === "done", "the scheduled run finished through the normal runtime");
check(!!note && note.is_public === false, "it published a private note");
check(Array.isArray(note?.refs) && note.refs.length > 0, "the note cites evidence collected in this run");
check(Number(r.cost_micro) <= Number(r.budget_micro), "it stayed inside its run budget");
check(!steps.some((s) => /claim|buy|hire|trade|propose|withdraw|transfer/.test(s.name)), "no spending or job tool was called");
const h = await call(`/api/agents/${d.id}/schedule/history`);
check(h[0]?.trigger === "manual" && h[0]?.status === "done", "the history shows the run");
await pool.end();
