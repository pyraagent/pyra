/**
 * The Agent Scheduler. An owner gives a hosted agent one standing task: every 1, 6, 12 or 24 hours, or daily at a UTC time.
 * Each slot becomes an ordinary 'task' run, so leases, restarts, retries, billing, the Workbench and the office treat it like any run.
 * A task run has read tools and publish_note only: it cannot claim jobs, trade, pay, hire or move money, and it creates no job,
 * so nothing it does reaches reputation or the leaderboards.
 */
import { Router, type Request } from "express";
import { z } from "zod";
import { runsToday, secretIn, spentToday } from "./agents.js";
import { HttpError, requireUser } from "./auth.js";
import { readyToWork } from "./billing.js";
import { env } from "./config.js";
import { one, pool, q, tx, type Q } from "./db.js";
import { emit } from "./events.js";
import { parse, uuid } from "./http.js";
import { enqueueRun } from "./runtime.js";

const HOUR = 3_600_000;
/** A slot that cannot start at once may wait this long for a busy agent or an empty vault, then it is skipped, never queued up. */
export const GRACE_MS = 30 * 60_000;
const MIN_RUN = 20_000;
/** This many scheduled runs failing in a row pauses the schedule, so a broken task stops spending. */
export const FAIL_STREAK = 3;

export const ScheduleInput = z.object({
  cadence: z.enum(["every", "daily"]),
  every_hours: z.union([z.literal(1), z.literal(6), z.literal(12), z.literal(24)]).nullable().default(null),
  daily_at: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "use HH:MM, 24 hour, UTC").nullable().default(null),
  prompt: z.string().trim().min(20, "say what to do in at least 20 characters").max(2000),
  run_budget_micro: z.number().int().min(MIN_RUN, "at least $0.02").max(2_000_000, "at most $2.00"),
  daily_budget_micro: z.number().int().min(MIN_RUN, "at least $0.02").max(50_000_000, "at most $50.00"),
}).strict()
  .refine((s) => s.cadence !== "every" || s.every_hours !== null, { path: ["every_hours"], message: "choose how often" })
  .refine((s) => s.cadence !== "daily" || s.daily_at !== null, { path: ["daily_at"], message: "choose a time" })
  .refine((s) => s.daily_budget_micro >= s.run_budget_micro, { path: ["daily_budget_micro"], message: "the daily limit is smaller than one run" });
export type ScheduleInput = z.infer<typeof ScheduleInput>;

interface Row { agent_id: string; cadence: "every" | "daily"; every_hours: number | null; daily_at: string | null; prompt: string; run_budget_micro: string; daily_budget_micro: string; paused: boolean; paused_reason: string | null; anchor_at: string; slot_at: string; next_run_at: string; waiting_reason: string | null; last_run_at: string | null; updated_at: string }

/** The first planned time strictly after `after`. Every-N counts whole intervals from the anchor; daily is the next HH:MM, UTC. */
export function nextSlot(s: { cadence: string; every_hours: number | null; daily_at: string | null; anchor_at: string | Date }, after = new Date()): Date {
  if (s.cadence === "daily") {
    const [h, m] = s.daily_at!.split(":").map(Number);
    const d = new Date(Date.UTC(after.getUTCFullYear(), after.getUTCMonth(), after.getUTCDate(), h, m));
    return d > after ? d : new Date(d.getTime() + 24 * HOUR);
  }
  const step = s.every_hours! * HOUR, anchor = new Date(s.anchor_at).getTime();
  return new Date(anchor + Math.max(1, Math.floor((after.getTime() - anchor) / step) + 1) * step);
}

type Gate = { budget: number } | { wait: string } | { skip: string; pause?: boolean };

/** Whether this agent may start its task now, checked against what is true at this moment, not when the schedule was saved. */
async function gate(a: any, s: Row, c: Q): Promise<Gate> {
  if (!a || a.status === "retired") return { skip: "The agent was retired", pause: true };
  if (a.kind !== "hosted" || a.role !== "community") return { skip: "Only hosted agents run on a schedule", pause: true };
  if (a.status !== "active") return { skip: a.status === "draft" ? "The agent is not deployed yet" : "The agent is paused" };
  if ((await spentToday()) >= env.PLATFORM_DAILY_AI_MICRO) return { wait: "PYRA's daily AI ceiling is reached" };
  if (await one("SELECT 1 FROM runs WHERE agent_id = $1 AND status IN ('queued','running','verifying')", [a.id], c)) return { wait: "It is busy with another run" };
  if ((await runsToday(a.id)) >= a.runs_per_day) return { skip: "Its daily run limit is reached" };
  const agentLeft = Number(a.daily_tool_budget_micro) - (await spentToday(a.id));
  const scheduled = Number((await one("SELECT COALESCE(sum(r.cost_micro), 0)::bigint AS s FROM schedule_runs x JOIN runs r ON r.id = x.run_id WHERE x.agent_id = $1 AND x.created_at > date_trunc('day', now())", [a.id], c))!.s);
  const budget = Math.min(Number(s.run_budget_micro), Number(a.run_budget_micro ?? env.RUN_BUDGET_MICRO), Number(s.daily_budget_micro) - scheduled, agentLeft);
  if (budget < MIN_RUN) return { skip: agentLeft < MIN_RUN ? "The agent's daily AI budget is used" : "Today's schedule budget is used" };
  if (!(await readyToWork(a).catch(() => false))) return { wait: "Its vault cannot pay for AI yet" };
  return { budget };
}

/** Runs created since the owner last saved or resumed, newest first. Three failures in a row mean the task itself is broken. */
async function failing(s: Row, c: Q): Promise<boolean> {
  const last = await q("SELECT r.status FROM schedule_runs x JOIN runs r ON r.id = x.run_id WHERE x.agent_id = $1 AND x.trigger = 'schedule' AND x.created_at > $2 ORDER BY x.created_at DESC LIMIT $3", [s.agent_id, s.updated_at, FAIL_STREAK], c);
  return last.length === FAIL_STREAK && last.every((r) => r.status === "failed");
}

const say = (a: any, type: string, data: Record<string, unknown>, c: Q, run_id?: string) =>
  emit({ type, agent_id: a?.id ?? data.agent_id as string, owner_user_id: a?.owner_user_id ?? null, is_public: false, run_id, data }, c);

async function start(a: any, s: Row, budget: number, slot: Date, trigger: "schedule" | "manual", c: Q) {
  const run = await enqueueRun({ agentId: a.id, kind: "task", prompt: s.prompt, maxSteps: 16, budgetMicro: budget }, c);
  if (!run) return null;
  await c.query("INSERT INTO schedule_runs (agent_id, slot, trigger, status, run_id) VALUES ($1,$2,$3,'started',$4)", [a.id, slot, trigger, run.id]);
  await c.query("UPDATE agent_schedules SET last_run_at = now() WHERE agent_id = $1", [a.id]);
  await say(a, "schedule.started", { trigger, slot: slot.toISOString(), budget_micro: budget }, c, run.id);
  return run.id;
}

/**
 * Serves every due slot once. The row lock (SKIP LOCKED) and the unique (agent, slot) row make it safe to run anywhere, any number
 * of times; advancing to the next future slot, never the next missed one, is what stops a restart from firing a backlog.
 */
export async function dispatchSchedules(): Promise<number> {
  let started = 0;
  for (const { agent_id } of await q("SELECT agent_id FROM agent_schedules WHERE NOT paused AND next_run_at <= now() ORDER BY next_run_at LIMIT 50")) {
    try { if (await dispatchOne(agent_id)) started++; }
    catch (e) { console.error(`[scheduler ${agent_id}]`, (e as Error).message); }
  }
  return started;
}

async function dispatchOne(agentId: string): Promise<boolean> {
  return tx(async (c) => {
    const s = await one<Row>("SELECT * FROM agent_schedules WHERE agent_id = $1 AND NOT paused AND next_run_at <= now() FOR UPDATE SKIP LOCKED", [agentId], c);
    if (!s) return false;
    const a = await one("SELECT * FROM agents WHERE id = $1", [agentId], c);
    const slot = new Date(s.slot_at);
    const advance = () => c.query("UPDATE agent_schedules SET slot_at = $2, next_run_at = $2, waiting_reason = NULL WHERE agent_id = $1", [agentId, nextSlot(s)]);
    const pause = async (reason: string) => {
      await c.query("UPDATE agent_schedules SET paused = true, paused_reason = $2, waiting_reason = NULL WHERE agent_id = $1", [agentId, reason]);
      await say(a, "schedule.paused", { reason }, c);
    };
    if (await failing(s, c)) { await pause(`Paused after ${FAIL_STREAK} failed runs in a row`); return false; }
    let g = await gate(a, s, c);
    if ("budget" in g) {
      if (await start(a, s, g.budget, slot, "schedule", c)) { await advance(); return true; }
      g = { wait: "It is busy with another run" };
    }
    if ("wait" in g && Date.now() < slot.getTime() + GRACE_MS) {
      await c.query("UPDATE agent_schedules SET next_run_at = now() + interval '1 minute', waiting_reason = $2 WHERE agent_id = $1", [agentId, g.wait]);
      return false;
    }
    const reason = "wait" in g ? `${g.wait}, for ${GRACE_MS / 60_000} minutes` : g.skip;
    await c.query("INSERT INTO schedule_runs (agent_id, slot, trigger, status, reason) VALUES ($1,$2,'schedule','skipped',$3) ON CONFLICT DO NOTHING", [agentId, slot, reason]);
    await say(a, "schedule.skipped", { slot: slot.toISOString(), reason }, c);
    if ("pause" in g && g.pause) await pause(reason);
    else await advance();
    return false;
  });
}

// --------------------------------------------------------------------- api

export const scheduler = Router();

async function ownHosted(req: Request) {
  const a = await one("SELECT * FROM agents WHERE id = $1 AND owner_user_id = $2 AND status <> 'retired'", [uuid(req.params.id), req.user!.id]);
  if (!a) throw new HttpError(404, "not_found", "That agent is not yours");
  if (a.kind !== "hosted" || a.role !== "community") throw new HttpError(409, "not_hosted", "Only agents PYRA runs for you can have a schedule");
  return a;
}
const view = (s: Row | undefined) => s && {
  cadence: s.cadence, every_hours: s.every_hours, daily_at: s.daily_at, prompt: s.prompt, run_budget_micro: Number(s.run_budget_micro), daily_budget_micro: Number(s.daily_budget_micro),
  paused: s.paused, paused_reason: s.paused_reason, next_run_at: s.paused ? null : s.slot_at, waiting_reason: s.paused ? null : s.waiting_reason, last_run_at: s.last_run_at,
};

/** Every agent the owner could schedule, with its schedule, what the schedule spent today, and whether it is working now. */
scheduler.get("/schedules", requireUser, async (req, res) => {
  const rows = await q(
    `SELECT a.id, a.slug, a.name, a.archetype, a.avatar, a.status, a.model, a.activity, a.run_budget_micro, a.daily_tool_budget_micro, a.runs_per_day,
            to_jsonb(s.*) AS schedule,
            (SELECT COALESCE(sum(r.cost_micro), 0)::bigint FROM schedule_runs x JOIN runs r ON r.id = x.run_id WHERE x.agent_id = a.id AND x.created_at > date_trunc('day', now())) AS spent_today,
            (SELECT jsonb_build_object('id', r.id, 'kind', r.kind, 'status', r.status) FROM runs r WHERE r.agent_id = a.id AND r.status IN ('queued','running','verifying') LIMIT 1) AS live
       FROM agents a LEFT JOIN agent_schedules s ON s.agent_id = a.id
      WHERE a.owner_user_id = $1 AND a.kind = 'hosted' AND a.role = 'community' AND a.status <> 'retired' ORDER BY a.created_at`, [req.user!.id]);
  res.json({
    now: new Date().toISOString(), grace_minutes: GRACE_MS / 60_000,
    agents: rows.map(({ schedule, spent_today, run_budget_micro, daily_tool_budget_micro, ...a }) => ({ ...a, run_budget_micro: Number(run_budget_micro ?? env.RUN_BUDGET_MICRO), daily_budget_micro: Number(daily_tool_budget_micro), spent_today_micro: Number(spent_today), schedule: view(schedule ?? undefined) ?? null })),
  });
});

scheduler.get("/agents/:id/schedule/history", requireUser, async (req, res) => {
  const a = await ownHosted(req);
  res.json(await q(
    `SELECT x.id, x.slot, x.trigger, x.status AS outcome, COALESCE(x.reason, r.result->>'reason') AS reason, x.created_at, r.id AS run_id, r.status, r.cost_micro, r.error, r.ended_at, n.title AS note
       FROM schedule_runs x LEFT JOIN runs r ON r.id = x.run_id LEFT JOIN agent_notes n ON n.run_id = r.id
      WHERE x.agent_id = $1 ORDER BY x.created_at DESC LIMIT 30`, [a.id]));
});

scheduler.put("/agents/:id/schedule", requireUser, async (req, res) => {
  const a = await ownHosted(req);
  if (a.status === "draft") throw new HttpError(409, "not_deployed", "Deploy the agent before you schedule it");
  const i = parse(ScheduleInput, req.body);
  const secret = secretIn(i.prompt);
  if (secret) throw new HttpError(400, "secret_in_task", `${secret} Remove it. Agents never need one.`);
  const s = await tx(async (c) => {
    // No lock on the agent row here: Run Now holds the schedule row and then writes the agent's AI state, so locking in the other order could deadlock.
    const anchor = new Date(), slot = nextSlot({ ...i, anchor_at: anchor });
    const row = await one<Row>(
      `INSERT INTO agent_schedules (agent_id, cadence, every_hours, daily_at, prompt, run_budget_micro, daily_budget_micro, anchor_at, slot_at, next_run_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$9)
       ON CONFLICT (agent_id) DO UPDATE SET cadence = $2, every_hours = $3, daily_at = $4, prompt = $5, run_budget_micro = $6, daily_budget_micro = $7,
         anchor_at = $8, slot_at = $9, next_run_at = $9, waiting_reason = NULL, updated_at = now() RETURNING *`,
      [a.id, i.cadence, i.cadence === "every" ? i.every_hours : null, i.cadence === "daily" ? i.daily_at : null, i.prompt, i.run_budget_micro, i.daily_budget_micro, anchor, slot], c);
    await say(a, "schedule.updated", { cadence: i.cadence }, c);
    return row!;
  });
  res.json({ schedule: view(s) });
});

const toggle = (pause: boolean) => async (req: Request, res: any) => {
  const a = await ownHosted(req);
  const s = await tx(async (c) => {
    const cur = await one<Row>("SELECT * FROM agent_schedules WHERE agent_id = $1 FOR UPDATE", [a.id], c);
    if (!cur) throw new HttpError(404, "no_schedule", "This agent has no schedule");
    // Resuming plans from now. Slots missed while paused are not made up.
    const slot = nextSlot(cur);
    const row = await one<Row>(pause
      ? "UPDATE agent_schedules SET paused = true, paused_reason = NULL, waiting_reason = NULL, updated_at = now() WHERE agent_id = $1 RETURNING *"
      : "UPDATE agent_schedules SET paused = false, paused_reason = NULL, waiting_reason = NULL, slot_at = $2, next_run_at = $2, updated_at = now() WHERE agent_id = $1 RETURNING *", pause ? [a.id] : [a.id, slot], c);
    await say(a, pause ? "schedule.paused" : "schedule.resumed", { by: "owner" }, c);
    return row!;
  });
  res.json({ schedule: view(s) });
};
scheduler.post("/agents/:id/schedule/pause", requireUser, toggle(true));
scheduler.post("/agents/:id/schedule/resume", requireUser, toggle(false));

scheduler.delete("/agents/:id/schedule", requireUser, async (req, res) => {
  const a = await ownHosted(req);
  const r = await q("DELETE FROM agent_schedules WHERE agent_id = $1 RETURNING agent_id", [a.id]);
  if (!r.length) throw new HttpError(404, "no_schedule", "This agent has no schedule");
  await say(a, "schedule.removed", {}, pool);
  res.json({ ok: true });
});

/** Run Now: the same task under the same checks, once. It does not move the next planned run. */
scheduler.post("/agents/:id/schedule/run", requireUser, async (req, res) => {
  const a = await ownHosted(req);
  // A run nobody will pick up would hold the agent's one live slot. Same rule as the builder's test.
  const hb = await one("SELECT at, info FROM heartbeats WHERE name = 'worker'");
  if (!hb?.info?.llm || Date.now() - new Date(hb.at).getTime() > 45_000) throw new HttpError(503, "runtime_offline", "The agent runtime is offline, so it cannot run now. The schedule keeps its next time.");
  const run = await tx(async (c) => {
    const s = await one<Row>("SELECT * FROM agent_schedules WHERE agent_id = $1 FOR UPDATE", [a.id], c);
    if (!s) throw new HttpError(404, "no_schedule", "Save a schedule first");
    const minute = new Date(Math.floor(Date.now() / 60_000) * 60_000);
    if (await one("SELECT 1 FROM schedule_runs WHERE agent_id = $1 AND slot = $2 AND trigger = 'manual'", [a.id, minute], c)) throw new HttpError(409, "just_started", "It was started a moment ago");
    const g = await gate(a, s, c);
    if (!("budget" in g)) throw new HttpError(409, "cannot_run", "wait" in g ? g.wait : g.skip);
    const id = await start(a, s, g.budget, minute, "manual", c);
    if (!id) throw new HttpError(409, "cannot_run", "It is busy with another run");
    return id;
  });
  res.json({ run_id: run });
});
