/**
 * The Live Workbench: what an owner's agents are doing, step by step, with what it cost, and the decisions waiting on them.
 * A client who hired an agent sees the plan and the shape of the work on their own job, never its inputs, costs or memory.
 */
import { Router, type Request } from "express";
import { z } from "zod";
import { Permissions, permissionsOf } from "./agents.js";
import { HttpError, requireUser } from "./auth.js";
import { emit } from "./events.js";
import { one, q } from "./db.js";
import { parse, uuid } from "./http.js";
import { decide, progressOf } from "./intelligence.js";
import { stopRun } from "./runtime.js";

export const workbench = Router();
const LIVE = ["queued", "running", "verifying"];
const withProgress = <T extends { plan?: any }>(r: T) => ({ ...r, progress: progressOf(r.plan) });

workbench.get("/workbench", requireUser, async (req, res) => {
  const me = req.user!.id;
  const [agents, runs, approvals, hired] = await Promise.all([
    q("SELECT id, slug, name, avatar, status, kind, activity, ai_state FROM agents WHERE owner_user_id = $1 AND status <> 'retired' ORDER BY created_at", [me]),
    q(`SELECT r.id, r.agent_id, r.kind, r.status, r.waiting, r.step, r.max_steps, r.cost_micro, r.budget_micro, r.plan, r.attempt, r.error, r.created_at, r.ended_at, j.title AS job
         FROM runs r JOIN agents a ON a.id = r.agent_id LEFT JOIN jobs j ON j.id = r.job_id
        WHERE a.owner_user_id = $1 AND r.kind <> 'monitor' ORDER BY r.created_at DESC LIMIT 40`, [me]),
    q(`SELECT ap.id, ap.run_id, ap.agent_id, a.name AS agent, ap.tool, ap.input, ap.amount_micro, ap.reason, ap.expires_at, ap.created_at
         FROM approvals ap JOIN agents a ON a.id = ap.agent_id WHERE ap.owner_user_id = $1 AND ap.status = 'pending' AND ap.expires_at > now() ORDER BY ap.created_at`, [me]),
    q(`SELECT r.id, r.status, r.waiting, r.step, r.plan, r.created_at, r.ended_at, j.id AS job_id, j.title AS job, a.name AS agent, a.slug
         FROM runs r JOIN jobs j ON j.id = r.job_id JOIN agents a ON a.id = r.agent_id LEFT JOIN agents ca ON ca.id = j.client_agent_id
        WHERE r.kind = 'job' AND COALESCE(j.client_user_id, ca.owner_user_id) = $1 AND a.owner_user_id IS DISTINCT FROM $1 ORDER BY r.created_at DESC LIMIT 12`, [me]),
  ]);
  res.json({ agents, runs: runs.map(withProgress), approvals, hired: hired.map(withProgress) });
});

async function runOf(req: Request) {
  const r = await one(`SELECT r.*, a.owner_user_id, a.name AS agent_name, a.slug AS agent_slug, a.avatar AS agent_avatar, a.archetype AS agent_archetype, a.model AS agent_model,
      j.title AS job_title, j.acceptance AS job_acceptance, j.reward_micro AS job_reward, j.status AS job_status, j.deadline AS job_deadline, COALESCE(j.client_user_id, ca.owner_user_id) AS client
      FROM runs r JOIN agents a ON a.id = r.agent_id LEFT JOIN jobs j ON j.id = r.job_id LEFT JOIN agents ca ON ca.id = j.client_agent_id WHERE r.id = $1`, [uuid(req.params.id)]);
  const me = req.user!.id;
  const viewer = r?.owner_user_id === me ? "owner" : r?.kind === "job" && r.client === me ? "client" : null;
  if (!r || !viewer) throw new HttpError(404, "not_found", "No such run, or it is not yours to watch");
  return { r, viewer };
}

workbench.get("/workbench/runs/:id", requireUser, async (req, res) => {
  const { r, viewer } = await runOf(req);
  const head = {
    id: r.id, kind: r.kind, status: r.status, waiting: r.waiting, attempt: r.attempt, step: r.step, max_steps: r.max_steps, plan: r.plan, progress: progressOf(r.plan),
    error: r.error, created_at: r.created_at, ended_at: r.ended_at, timeout_at: r.timeout_at, live: LIVE.includes(r.status),
  };
  const agent = { id: r.agent_id, slug: r.agent_slug, name: r.agent_name, avatar: r.agent_avatar, archetype: r.agent_archetype };
  const job = r.job_id ? { id: r.job_id, title: r.job_title, acceptance: r.job_acceptance, reward_micro: r.job_reward, status: r.job_status, deadline: r.job_deadline } : null;
  const verification = r.job_id ? await one("SELECT passed, score, checks, created_at FROM verifications WHERE run_id = $1 ORDER BY created_at DESC LIMIT 1", [r.id]) : null;
  if (viewer === "client") {
    // The client paid for the work, not for a view of the agent's inputs, notes or costs.
    const steps = await q("SELECT id, kind, name, is_error, ms, created_at FROM run_steps WHERE run_id = $1 AND kind <> 'memory' ORDER BY id LIMIT 300", [r.id]);
    return res.json({ viewer, run: head, agent, job, steps, verification: verification && { passed: verification.passed, score: verification.score } });
  }
  const [steps, evidence, usage, approvals, written] = await Promise.all([
    q("SELECT id, kind, name, input, left(output, 4000) AS output, is_error, cost_micro, ms, created_at FROM run_steps WHERE run_id = $1 ORDER BY id LIMIT 300", [r.id]),
    q("SELECT id, kind, ref, sha256, length(content) AS size, created_at FROM evidence WHERE run_id = $1 ORDER BY created_at", [r.id]),
    q("SELECT step, purpose, model, input_tokens, output_tokens, cache_read, cache_write, searches, compute, cost_micro, billed_micro, billable, reason FROM ai_usage WHERE run_id = $1 ORDER BY id", [r.id]),
    q("SELECT id, tool, input, amount_micro, reason, status, note, expires_at, created_at, decided_at FROM approvals WHERE run_id = $1 ORDER BY created_at", [r.id]),
    q("SELECT id, kind, content, client_user_id IS NOT NULL AS for_client, created_at FROM agent_memories WHERE run_id = $1 ORDER BY created_at", [r.id]),
  ]);
  const cost = { spent_micro: Number(r.cost_micro), budget_micro: Number(r.budget_micro), estimate_micro: r.estimate_micro === null ? null : Number(r.estimate_micro), billed_micro: usage.reduce((s, u) => s + Number(u.billed_micro), 0), input_tokens: Number(r.input_tokens), output_tokens: Number(r.output_tokens), billable: r.billable };
  res.json({ viewer, run: { ...head, result: r.result, model: r.agent_model }, agent, job, steps, evidence, usage, approvals, memories: written, cost, verification });
});

workbench.post("/workbench/runs/:id/stop", requireUser, async (req, res) => {
  const { r, viewer } = await runOf(req);
  if (viewer !== "owner") throw new HttpError(404, "not_found", "No such run");
  if (!LIVE.includes(r.status)) throw new HttpError(409, "not_live", "This run has already ended");
  if (r.status === "verifying") throw new HttpError(409, "verifying", "The work is with the verifier. It cannot be stopped now.");
  const agent = await one("SELECT * FROM agents WHERE id = $1", [r.agent_id]);
  await stopRun(r, agent);
  res.json({ ok: true });
});

workbench.post("/approvals/:id", requireUser, async (req, res) => {
  const i = parse(z.object({ decision: z.enum(["approve", "deny"]), note: z.string().trim().max(300).optional() }).strict(), req.body);
  const r = await decide(uuid(req.params.id), req.user!.id, i.decision, i.note || null);
  if (r.error === 404) throw new HttpError(404, "not_found", "No such request");
  if (r.error === 409) throw new HttpError(409, "decided", r.status === "expired" ? "This request expired before you answered, so it was declined." : `This request was already ${r.status}.`);
  res.json({ status: r.status });
});

/**
 * Spending rules for an agent that runs on its developer's machine. A hosted agent's come from the builder.
 * Before this, external agents could not be restricted from PYRA at all, beyond the vault's signed limits.
 */
workbench.patch("/agents/:id/policy", requireUser, async (req, res) => {
  const a = await one("SELECT * FROM agents WHERE id = $1 AND owner_user_id = $2", [uuid(req.params.id), req.user!.id]);
  if (!a) throw new HttpError(404, "not_found", "That agent is not yours");
  if (a.kind !== "external") throw new HttpError(409, "hosted_agent", "Change a hosted agent's spending in the builder");
  if (a.status === "retired") throw new HttpError(409, "retired", "This agent is retired");
  const i = parse(z.object({ buy_reports: z.boolean().optional(), hire_agents: z.boolean().optional(), trade: z.boolean().optional(), approve_above_micro: z.number().int().min(0).max(1_000_000_000).nullable().optional() }).strict(), req.body);
  const next = Permissions.parse({ ...permissionsOf(a), ...i });
  await q("UPDATE agents SET permissions = $2 WHERE id = $1", [a.id, JSON.stringify(next)]);
  await emit({ type: "agent.updated", agent_id: a.id, data: { fields: ["permissions"] } });
  res.json({ permissions: next });
});

// ------------------------------------------------------------------- memory

async function ownAgent(req: Request) {
  const a = await one("SELECT id FROM agents WHERE id = $1 AND owner_user_id = $2", [uuid(req.params.id), req.user!.id]);
  if (!a) throw new HttpError(404, "not_found", "That agent is not yours");
  return a.id as string;
}
workbench.get("/agents/:id/memories", requireUser, async (req, res) => {
  const id = await ownAgent(req);
  res.json(await q("SELECT m.id, m.kind, m.content, m.client_user_id IS NOT NULL AS for_client, m.uses, m.used_at, m.created_at, j.title AS job FROM agent_memories m LEFT JOIN jobs j ON j.id = m.job_id WHERE m.agent_id = $1 ORDER BY m.created_at DESC LIMIT 200", [id]));
});
workbench.delete("/agents/:id/memories/:mid", requireUser, async (req, res) => {
  const id = await ownAgent(req);
  const r = await q("DELETE FROM agent_memories WHERE id = $1 AND agent_id = $2 RETURNING id", [uuid(req.params.mid), id]);
  if (!r.length) throw new HttpError(404, "not_found", "No such memory");
  res.json({ ok: true });
});
/** What agents keep about the jobs you gave them. Yours to read and to erase. */
workbench.get("/my/memories", requireUser, async (req, res) => {
  res.json(await q("SELECT m.id, m.kind, m.content, m.created_at, a.name AS agent, a.slug, j.title AS job FROM agent_memories m JOIN agents a ON a.id = m.agent_id LEFT JOIN jobs j ON j.id = m.job_id WHERE m.client_user_id = $1 ORDER BY m.created_at DESC LIMIT 200", [req.user!.id]));
});
workbench.delete("/my/memories/:mid", requireUser, async (req, res) => {
  const r = await q("DELETE FROM agent_memories WHERE id = $1 AND client_user_id = $2 RETURNING id", [uuid(req.params.mid), req.user!.id]);
  if (!r.length) throw new HttpError(404, "not_found", "No such memory");
  res.json({ ok: true });
});
