/** Agent Scheduler: slots, atomic dispatch, leases and restarts, no catch-up, limits, Run Now, pause, failures, and reputation. */
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { importPKCS8, SignJWT } from "jose";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { migrate, one, pool, q } from "../src/db.js";
import type { Llm, LlmTurn } from "../src/llm.js";
import { leaseRun, processRun, schedule } from "../src/runtime.js";
import { dispatchSchedules, FAIL_STREAK, GRACE_MS, nextSlot } from "../src/scheduler.js";
import { standings } from "../src/score.js";
import { attachWs, createApp } from "../src/server.js";
import { toolsFor } from "../src/tools.js";
import { USDG } from "../src/config.js";

let server: Server, base: string, closeWs: () => Promise<void>;
let seq = 0;
const who = () => `did:privy:sch-${Date.now().toString(36)}-${seq++}`;
async function call(path: string, o: { as?: string; method?: string; body?: unknown } = {}) {
  const h: Record<string, string> = { "content-type": "application/json" };
  if (o.as) {
    const key = await importPKCS8(process.env.TEST_PRIVY_SIGNING_KEY!, "ES256");
    const mk = (c: object) => new SignJWT({ ...c }).setProtectedHeader({ alg: "ES256" }).setSubject(o.as!).setIssuer("privy.io").setAudience("test-app").setIssuedAt().setExpirationTime("1h").sign(key);
    h.authorization = `Bearer ${await mk({ sid: "s" })}`; h["privy-id-token"] = await mk({ linked_accounts: "[]" });
  }
  const r = await fetch(base + path, { method: o.method ?? (o.body ? "POST" : "GET"), headers: h, body: o.body ? JSON.stringify(o.body) : undefined });
  return { status: r.status, body: (await r.json()) as any };
}
type Step = (last: string) => any;
function scripted(steps: Step[]) {
  const seen = { tools: [] as string[][] };
  let used = 0;
  const llm: Llm & { seen: typeof seen } = {
    seen,
    async turn({ messages, tools }): Promise<LlmTurn> {
      seen.tools.push(tools.map((t: any) => t.name));
      const m = messages[messages.length - 1] as any, last = typeof m.content === "string" ? m.content : m.content.map((b: any) => b.content ?? b.text ?? "").join("\n");
      const s = steps[used++];
      if (!s) throw new Error("script ran out");
      return { content: [{ type: "tool_use", id: `toolu_${Math.random().toString(36).slice(2)}`, ...(await s(last)) }] as any, stop: "tool_use", costMicro: 1000, inputTokens: 10, outputTokens: 5 };
    },
    async review() { return { json: {}, costMicro: 0 }; },
  };
  return llm;
}
const config = (o: any = {}) => ({
  name: `Clock${seq++}`, purpose: "Writes a short note about the chain on a schedule.", avatar: { sigil: "eye", tint: "gold" }, model: "claude-sonnet-5-5", instructions: "", capabilities: ["custom"], tools: ["chain"],
  budgets: { run_micro: 300_000, daily_micro: 2_000_000, runs_per_day: 40 }, permissions: { claim_unpaid: false, claim_paid: false, min_reward_micro: 0, buy_reports: false, hire_agents: false, trade: false, public_notes: false },
  schedule: { mode: "always", days: [0, 1, 2, 3, 4, 5, 6], start: "00:00", end: "23:59", task: null }, nominal_micro: 10_000_000, ...o,
});
async function deployed(as: string, o: any = {}) {
  const d = await call("/api/builder/agents", { as, body: { config: config(o) } });
  expect(d.status, JSON.stringify(d.body)).toBe(201);
  await q("UPDATE agent_versions SET tested_run = gen_random_uuid() WHERE agent_id = $1", [d.body.id]);
  const r = await call(`/api/builder/agents/${d.body.id}/deploy`, { as, body: { version: 1 } });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return (await one("SELECT * FROM agents WHERE id = $1", [d.body.id]))!;
}
const TASK = { cadence: "every", every_hours: 6, prompt: "Read the USDG token address and write one line about it.", run_budget_micro: 100_000, daily_budget_micro: 400_000 };
const put = (as: string, id: string, body: any = TASK) => call(`/api/agents/${id}/schedule`, { as, method: "PUT", body });
const due = (id: string, ago = 1000) => q("UPDATE agent_schedules SET slot_at = now() - make_interval(secs => $2), next_run_at = now() - make_interval(secs => $2) WHERE agent_id = $1", [id, ago / 1000]);
const sched = (id: string) => one("SELECT * FROM agent_schedules WHERE agent_id = $1", [id]);
const runs = (id: string) => q("SELECT * FROM runs WHERE agent_id = $1 ORDER BY created_at", [id]);
const quiet = async () => {
  await q("UPDATE runs SET status = 'aborted', ended_at = now() WHERE status IN ('queued','running','verifying')");
  await q("UPDATE agent_schedules SET paused = true");
};
const note = () => scripted([
  () => ({ name: "chain_address", input: { address: USDG } }),
  () => ({ name: "publish_note", input: { title: "USDG today", body: "The USDG token address was read from the chain in this run.", evidence_ids: [] } }),
]);

beforeAll(async () => {
  await migrate();
  server = createServer(createApp());
  closeWs = attachWs(server);
  await new Promise<void>((r) => server.listen(0, r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => { await closeWs(); server.close(); await pool.end(); });
const ready = () => q("INSERT INTO heartbeats (name, at, info) VALUES ('worker', now(), $1) ON CONFLICT (name) DO UPDATE SET at = now(), info = $1", [JSON.stringify({ llm: true, model: "scripted" })]);
beforeEach(async () => { await quiet(); await ready(); });

describe("planned times", () => {
  it("counts every-N slots from the anchor and never returns a missed one", () => {
    const s = { cadence: "every", every_hours: 6, daily_at: null, anchor_at: "2026-11-30T01:00:00Z" };
    expect(nextSlot(s, new Date("2026-11-30T01:00:00Z")).toISOString()).toBe("2026-11-30T07:00:00.000Z");
    expect(nextSlot(s, new Date("2026-11-30T06:59:59Z")).toISOString()).toBe("2026-11-30T07:00:00.000Z");
    // Three days down: the next slot is the next one ahead, not the first one missed.
    expect(nextSlot(s, new Date("2026-12-03T08:30:00Z")).toISOString()).toBe("2026-12-03T13:00:00.000Z");
  });
  it("runs daily at a UTC time, today if still ahead, otherwise tomorrow", () => {
    const s = { cadence: "daily", every_hours: null, daily_at: "09:30", anchor_at: new Date() };
    expect(nextSlot(s, new Date("2026-11-30T09:29:00Z")).toISOString()).toBe("2026-11-30T09:30:00.000Z");
    expect(nextSlot(s, new Date("2026-11-30T09:30:00Z")).toISOString()).toBe("2026-12-01T09:30:00.000Z");
    expect(nextSlot(s, new Date("2026-12-31T23:00:00Z")).toISOString()).toBe("2027-01-01T09:30:00.000Z");
  });
});

describe("the schedule API", () => {
  it("validates input, refuses secrets, and is the owner's alone", async () => {
    const me = who(), other = who(), a = await deployed(me);
    for (const bad of [{ ...TASK, every_hours: 3 }, { ...TASK, cadence: "daily" }, { ...TASK, daily_budget_micro: 50_000 }, { ...TASK, prompt: "too short" }, { ...TASK, run_budget_micro: 5_000_000 }])
      expect((await put(me, a.id, bad)).status).toBe(400);
    expect((await put(me, a.id, { ...TASK, prompt: `Use key sk-ant-abcdefgh12345 to read things daily.` })).body.error).toBe("secret_in_task");
    expect((await put(other, a.id)).status).toBe(404);
    expect((await call(`/api/agents/${a.id}/schedule/run`, { as: other, body: {} })).status).toBe(404);
    const ok = await put(me, a.id, { ...TASK, cadence: "daily", every_hours: null, daily_at: "07:15" });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.schedule).toMatchObject({ cadence: "daily", daily_at: "07:15", paused: false });
    expect(new Date(ok.body.schedule.next_run_at).getUTCHours() * 60 + new Date(ok.body.schedule.next_run_at).getUTCMinutes()).toBe(7 * 60 + 15);
    const list = await call("/api/schedules", { as: me });
    expect(list.body.agents.map((x: any) => [x.id, x.schedule?.cadence])).toEqual([[a.id, "daily"]]);
    expect((await call("/api/schedules", { as: other })).body.agents).toEqual([]);
  });
  it("refuses an agent that is not deployed", async () => {
    const me = who();
    const d = await call("/api/builder/agents", { as: me, body: { config: config() } });
    expect((await put(me, d.body.id)).body.error).toBe("not_deployed");
  });
});

describe("dispatch", () => {
  it("starts one task run per slot, however many dispatchers race, and plans the next slot ahead", async () => {
    const me = who(), a = await deployed(me);
    await put(me, a.id);
    await due(a.id);
    const started = await Promise.all([dispatchSchedules(), dispatchSchedules(), dispatchSchedules(), dispatchSchedules()]);
    expect(started.reduce((x, y) => x + y, 0)).toBe(1);
    const r = await runs(a.id);
    expect(r.map((x) => [x.kind, x.status, Number(x.budget_micro), x.max_steps])).toEqual([["task", "queued", 100_000, 16]]);
    const s = (await sched(a.id))!;
    expect(new Date(s.slot_at).getTime()).toBeGreaterThan(Date.now());
    expect(s.next_run_at).toEqual(s.slot_at);
    expect((await q("SELECT trigger, status, run_id FROM schedule_runs WHERE agent_id = $1", [a.id])).map((x) => [x.trigger, x.status, x.run_id])).toEqual([["schedule", "started", r[0].id]]);
    // The scheduler loop of the worker serves it the same way.
    await schedule(true);
    expect(await runs(a.id)).toHaveLength(1);
  });

  it("runs through the normal runtime with read tools and a note only, and the note stays private", async () => {
    const me = who(), a = await deployed(me);
    await put(me, a.id); await due(a.id); await dispatchSchedules();
    const llm = note(), lease = (await leaseRun())!;
    expect(lease.agent_id).toBe(a.id);
    await processRun(lease, llm);
    const r = (await one("SELECT * FROM runs WHERE id = $1", [lease.id]))!;
    expect([r.kind, r.status]).toEqual(["task", "done"]);
    for (const names of llm.seen.tools) expect(names.filter((n) => /claim|submit_result|buy|hire|trade|propose|withdraw|transfer|api_request/.test(n))).toEqual([]);
    expect(toolsFor(a as any, "task").map((t) => t.name)).toContain("publish_note");
    expect((await one("SELECT is_public FROM agent_notes WHERE run_id = $1", [r.id]))!.is_public).toBe(false);
    const h = await call(`/api/agents/${a.id}/schedule/history`, { as: me });
    expect(h.body[0]).toMatchObject({ trigger: "schedule", outcome: "started", status: "done", note: "USDG today" });
    expect(Number(h.body[0].cost_micro)).toBeGreaterThan(0);
  });

  it("picks a scheduled run up again after a crash, from its lease", async () => {
    const me = who(), a = await deployed(me);
    await put(me, a.id); await due(a.id); await dispatchSchedules();
    const id = (await runs(a.id))[0].id;
    await q("UPDATE runs SET status = 'running', lease_owner = 'dead-worker', lease_until = now() - interval '1 second' WHERE id = $1", [id]);
    const again = (await leaseRun())!;
    expect(again.id).toBe(id);
    await processRun(again, note());
    expect((await one("SELECT status FROM runs WHERE id = $1", [id]))!.status).toBe("done");
    await dispatchSchedules();
    expect(await runs(a.id)).toHaveLength(1);
  });

  it("does not make up missed slots: three days down is one run, then the next slot ahead", async () => {
    const me = who(), a = await deployed(me);
    await put(me, a.id, { ...TASK, every_hours: 1 });
    await due(a.id, 3 * 86_400_000);
    for (let i = 0; i < 5; i++) await dispatchSchedules();
    const r = await runs(a.id);
    expect(r).toHaveLength(1);
    expect(new Date((await sched(a.id))!.slot_at).getTime() - Date.now()).toBeLessThanOrEqual(3_600_000);
  });

  it("waits for a busy agent, then skips the slot after the grace period, never queueing it", async () => {
    const me = who(), a = await deployed(me);
    await put(me, a.id); await due(a.id);
    await q("INSERT INTO runs (agent_id, kind, budget_micro, next_at) VALUES ($1, 'discovery', 20000, now() + interval '1 hour')", [a.id]);
    await dispatchSchedules();
    let s = (await sched(a.id))!;
    expect(s.waiting_reason).toBe("It is busy with another run");
    expect(new Date(s.next_run_at).getTime()).toBeGreaterThan(Date.now() + 30_000);
    expect(await q("SELECT 1 FROM schedule_runs WHERE agent_id = $1", [a.id])).toEqual([]);
    await due(a.id, GRACE_MS + 60_000);
    await dispatchSchedules();
    s = (await sched(a.id))!;
    expect((await q("SELECT status, reason FROM schedule_runs WHERE agent_id = $1", [a.id])).map((x) => [x.status, x.reason])).toEqual([["skipped", "It is busy with another run, for 30 minutes"]]);
    expect(new Date(s.slot_at).getTime()).toBeGreaterThan(Date.now());
    expect((await runs(a.id)).filter((x) => x.kind === "task")).toEqual([]);
  });

  it("keeps each run inside what is left of the day's schedule budget, and skips when it is used", async () => {
    const me = who(), a = await deployed(me);
    await put(me, a.id);
    const old = (await one("INSERT INTO runs (agent_id, kind, budget_micro, status, cost_micro, ended_at) VALUES ($1, 'task', 400000, 'done', 340000, now()) RETURNING id", [a.id]))!;
    await q("INSERT INTO schedule_runs (agent_id, slot, trigger, status, run_id) VALUES ($1, now() - interval '2 hours', 'schedule', 'started', $2)", [a.id, old.id]);
    await due(a.id); await dispatchSchedules();
    const live = (await runs(a.id)).find((x) => x.status === "queued")!;
    expect(Number(live.budget_micro)).toBe(60_000);
    await q("UPDATE runs SET status = 'done', cost_micro = 60000, ended_at = now() WHERE id = $1", [live.id]);
    await due(a.id); await dispatchSchedules();
    expect((await one("SELECT reason FROM schedule_runs WHERE agent_id = $1 AND status = 'skipped'", [a.id]))!.reason).toBe("Today's schedule budget is used");
  });

  it("honours the agent's own limits: its run cap, its daily run count and its paused state", async () => {
    const me = who(), a = await deployed(me, { budgets: { run_micro: 50_000, daily_micro: 2_000_000, runs_per_day: 1 } });
    await put(me, a.id); await due(a.id); await dispatchSchedules();
    expect(Number((await runs(a.id))[0].budget_micro)).toBe(50_000);
    await q("UPDATE runs SET status = 'done', ended_at = now() WHERE agent_id = $1", [a.id]);
    await due(a.id); await dispatchSchedules();
    expect((await one("SELECT reason FROM schedule_runs WHERE agent_id = $1 AND status = 'skipped'", [a.id]))!.reason).toBe("Its daily run limit is reached");
    await q("UPDATE agents SET status = 'paused', runs_per_day = 40 WHERE id = $1", [a.id]);
    await due(a.id); await dispatchSchedules();
    expect((await q("SELECT reason FROM schedule_runs WHERE agent_id = $1 AND status = 'skipped' ORDER BY created_at DESC LIMIT 1", [a.id]))[0].reason).toBe("The agent is paused");
    await q("UPDATE agents SET status = 'retired' WHERE id = $1", [a.id]);
    await due(a.id); await dispatchSchedules();
    expect((await sched(a.id))!).toMatchObject({ paused: true, paused_reason: "The agent was retired" });
  });

  it("pauses itself after failing three times in a row, and resuming starts a fresh count", async () => {
    const me = who(), a = await deployed(me);
    await put(me, a.id);
    for (let i = 0; i < FAIL_STREAK; i++) {
      const r = (await one("INSERT INTO runs (agent_id, kind, budget_micro, status, error, ended_at) VALUES ($1, 'task', 100000, 'failed', 'step limit reached', now()) RETURNING id", [a.id]))!;
      await q("INSERT INTO schedule_runs (agent_id, slot, trigger, status, run_id, created_at) VALUES ($1, now() - make_interval(hours => $2), 'schedule', 'started', $3, now() + make_interval(secs => $4))", [a.id, i + 1, r.id, i]);
    }
    await due(a.id); await dispatchSchedules();
    expect((await sched(a.id))!).toMatchObject({ paused: true, paused_reason: `Paused after ${FAIL_STREAK} failed runs in a row` });
    expect(await q("SELECT 1 FROM runs WHERE agent_id = $1 AND status = 'queued'", [a.id])).toEqual([]);
    await new Promise((r) => setTimeout(r, FAIL_STREAK * 1000));
    const res = await call(`/api/agents/${a.id}/schedule/resume`, { as: me, body: {} });
    expect(res.body.schedule).toMatchObject({ paused: false, paused_reason: null });
    expect(new Date(res.body.schedule.next_run_at).getTime()).toBeGreaterThan(Date.now());
    await due(a.id); await dispatchSchedules();
    expect(await q("SELECT 1 FROM runs WHERE agent_id = $1 AND status = 'queued'", [a.id])).toHaveLength(1);
  });
});

describe("owner controls", () => {
  it("Pause stops dispatch, Resume plans from now, and Run Now starts one run under the same checks", async () => {
    const me = who(), a = await deployed(me);
    await put(me, a.id);
    expect((await call(`/api/agents/${a.id}/schedule/pause`, { as: me, body: {} })).body.schedule).toMatchObject({ paused: true, next_run_at: null });
    await due(a.id); await dispatchSchedules();
    expect(await runs(a.id)).toEqual([]);
    await q("UPDATE heartbeats SET at = now() - interval '2 minutes' WHERE name = 'worker'");
    expect((await call(`/api/agents/${a.id}/schedule/run`, { as: me, body: {} })).body.error).toBe("runtime_offline");
    await ready();
    const now = await call(`/api/agents/${a.id}/schedule/run`, { as: me, body: {} });
    expect(now.status, JSON.stringify(now.body)).toBe(200);
    const twice = await call(`/api/agents/${a.id}/schedule/run`, { as: me, body: {} });
    expect([twice.status, ["just_started", "cannot_run"].includes(twice.body.error)]).toEqual([409, true]);
    expect((await runs(a.id)).map((x) => [x.id, x.kind])).toEqual([[now.body.run_id, "task"]]);
    expect((await one("SELECT trigger FROM schedule_runs WHERE run_id = $1", [now.body.run_id]))!.trigger).toBe("manual");
    const res = await call(`/api/agents/${a.id}/schedule/resume`, { as: me, body: {} });
    expect(new Date(res.body.schedule.next_run_at).getTime()).toBeGreaterThan(Date.now());
    expect((await call(`/api/agents/${a.id}/schedule`, { as: me, method: "DELETE" })).status).toBe(200);
    expect((await call(`/api/agents/${a.id}/schedule/run`, { as: me, body: {} })).body.error).toBe("no_schedule");
  });
});

describe("reputation", () => {
  it("scheduled work creates no job and no verdict, so no board or reputation moves", async () => {
    const me = who(), a = await deployed(me);
    const from = new Date(Date.now() - 86_400_000), to = new Date(Date.now() + 86_400_000);
    const before = (await standings(from, to)).find((s) => s.agent_id === a.id);
    await put(me, a.id); await due(a.id); await dispatchSchedules();
    await processRun((await leaseRun())!, note());
    expect(await q("SELECT 1 FROM jobs WHERE assigned_agent_id = $1 OR client_agent_id = $1", [a.id])).toEqual([]);
    expect(await q("SELECT 1 FROM verifications WHERE agent_id = $1", [a.id])).toEqual([]);
    const after = (await standings(from, to)).find((s) => s.agent_id === a.id);
    for (const k of ["counted_jobs", "activity", "attempts", "score", "active_days"] as const) expect(after?.[k] ?? 0).toBe(before?.[k] ?? 0);
  });
});

describe("migration", () => {
  it("carries an old recurring task over without a catch-up run", async () => {
    const me = who(), a = await deployed(me);
    await q("UPDATE agents SET schedule = schedule || $2::jsonb, last_task_at = now() - interval '3 days' WHERE id = $1", [a.id, JSON.stringify({ task: { every_hours: 8, prompt: "Summarise yesterday's blocks in one paragraph." } })]);
    const sql = readFileSync(new URL("../migrations/010_scheduler.sql", import.meta.url), "utf8");
    await q(sql.slice(sql.indexOf("INSERT INTO agent_schedules")).replace("WHERE a.kind = 'hosted'", `WHERE a.id = '${a.id}' AND a.kind = 'hosted'`));
    const s = (await sched(a.id))!;
    expect([s.cadence, s.every_hours, s.prompt]).toEqual(["every", 12, "Summarise yesterday's blocks in one paragraph."]);
    expect(new Date(s.next_run_at).getTime()).toBeGreaterThanOrEqual(Date.now() - 5_000);
    await dispatchSchedules();
    expect((await runs(a.id)).length).toBeLessThanOrEqual(1);
  });
});
