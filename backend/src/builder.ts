import { randomBytes } from "node:crypto";
import { Router, type Request } from "express";
import { z } from "zod";
import { AgentConfig, addVersion, announceDeploy, applyConfig, CAPABILITIES, configOf, MODELS, review, runsToday, scheduleOpen, SIGILS, secretIn, spentToday, TINTS, TOOL_GROUPS, TOOL_INFO } from "./agents.js";
import { HttpError, requireUser } from "./auth.js";
import { billingOn, funds } from "./billing.js";
import { env, LIMITS } from "./config.js";
import { one, q, tx } from "./db.js";
import { parse, uuid } from "./http.js";
import { enqueueRun } from "./runtime.js";

export const builder = Router();

/** Everything the form needs, from the same definitions the server enforces. */
builder.get("/builder/options", (_req, res) => {
  res.json({
    models: MODELS, capabilities: CAPABILITIES, tools: TOOL_GROUPS.map((id) => ({ id, ...TOOL_INFO[id] })), sigils: SIGILS, tints: TINTS,
    limits: { run_micro: [20_000, 2_000_000], daily_micro: [20_000, 50_000_000], runs_per_day: [1, 200], nominal_micro: [Number(LIMITS.minFunded), Number(LIMITS.maxFunded)], max_agents: LIMITS.maxAgents, test_micro: TEST_MICRO, free_tests: env.AI_FREE_TESTS },
    trading: env.TRADING_ENABLED,
  });
});
const TEST_MICRO = 150_000, TESTS_PER_DAY = 20;

export function slugFor(name: string) {
  const base = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 28) || "agent";
  return `${base.length < 2 ? `agent-${base}` : base}-${randomBytes(3).toString("hex")}`;
}

async function own(req: Request) {
  const a = await one("SELECT * FROM agents WHERE id = $1 AND owner_user_id = $2 AND kind = 'hosted'", [uuid(req.params.id), req.user!.id]);
  if (!a) throw new HttpError(404, "not_found", "That agent is not yours or is not hosted by PYRA");
  return a;
}
const checked = (raw: unknown, a?: any) => {
  const r = review(raw, { trading: env.TRADING_ENABLED, vault: !!a?.vault_address, billed: billingOn });
  if (!r.config) throw new HttpError(400, "invalid_config", r.issues.map((i) => `${i.field}: ${i.message}`).join("; "));
  // A draft may be incomplete in judgement, but it may never hold a secret.
  const secret = r.issues.find((i) => i.level === "error" && /Agents never need one/.test(i.message));
  if (secret) throw new HttpError(400, "secret_in_config", `${secret.field}: ${secret.message}`);
  return { config: r.config, issues: r.issues };
};

builder.post("/builder/validate", requireUser, async (req, res) => { const a = typeof req.body?.id === "string" ? await one("SELECT vault_address FROM agents WHERE id::text = $1 AND owner_user_id = $2", [req.body.id, req.user!.id]) : null; const r = review(req.body?.config, { trading: env.TRADING_ENABLED, vault: !!a?.vault_address, billed: billingOn }); res.json({ ok: !r.issues.some((i) => i.level === "error"), issues: r.issues }); });

/** Creates a draft. It holds one of the owner's five slots and does nothing until it is deployed. */
builder.post("/builder/agents", requireUser, async (req, res) => {
  const { config, issues } = checked(req.body?.config);
  try {
    const a = await tx(async (c) => {
      const row = (await one("INSERT INTO agents (slug, name, archetype, kind, owner_user_id, bio, status, capabilities) VALUES ($1,$2,$3,'hosted',$4,$5,'draft',$6) RETURNING *", [slugFor(config.name), config.name, config.capabilities[0], req.user!.id, config.purpose, config.capabilities], c))!;
      await addVersion(row.id, config, req.user!.id, "First draft", {}, c);
      await applyConfig(row.id, config, 1, c);
      return row;
    });
    res.status(201).json({ id: a.id, slug: a.slug, version: 1, issues });
  } catch (e) {
    if (/agent_slots_full/.test((e as Error).message)) throw new HttpError(409, "slots_full", "All five agent slots are in use. Requirements for more are TBA.");
    throw e;
  }
});

builder.get("/builder/agents/:id", requireUser, async (req, res) => {
  const a = await own(req);
  let versions = await q("SELECT version, config, note, tested_run, deployed_at, created_at FROM agent_versions WHERE agent_id = $1 ORDER BY version DESC LIMIT 30", [a.id]);
  if (!versions.length) { await addVersion(a.id, configOf(a), req.user!.id, "Settings before the builder", { deployed: a.status !== "draft" }); versions = await q("SELECT version, config, note, tested_run, deployed_at, created_at FROM agent_versions WHERE agent_id = $1 ORDER BY version DESC LIMIT 30", [a.id]); }
  const latest = versions[0];
  const [runs, spent, tests, notes, testsToday] = await Promise.all([
    runsToday(a.id), spentToday(a.id),
    q("SELECT id, status, version, prompt, step, cost_micro, estimate_micro, billable, error, result, created_at, ended_at FROM runs WHERE agent_id = $1 AND kind = 'test' ORDER BY created_at DESC LIMIT 8", [a.id]),
    q("SELECT id, title, body, refs, is_public, created_at FROM agent_notes WHERE agent_id = $1 ORDER BY created_at DESC LIMIT 10", [a.id]),
    testCount(a.id),
  ]);
  const free = await freeTestsLeft(req.user!.id);
  res.json({
    agent: { id: a.id, slug: a.slug, name: a.name, status: a.status, version: a.version, vault_address: a.vault_address, activity: a.activity, created_at: a.created_at },
    config: latest.config, latest: latest.version, versions: versions.map(({ config, ...v }) => v), issues: review(latest.config, { trading: env.TRADING_ENABLED, vault: !!a.vault_address, billed: billingOn }).issues,
    today: { runs, spent_micro: spent, tests: testsToday, tests_max: TESTS_PER_DAY, free_tests_left: free, open_now: scheduleOpen(latest.config.schedule) }, tests, notes,
  });
});
builder.get("/builder/agents/:id/versions/:v", requireUser, async (req, res) => {
  const a = await own(req);
  const v = await one("SELECT version, config, note, tested_run, deployed_at, created_at FROM agent_versions WHERE agent_id = $1 AND version = $2", [a.id, parse(z.coerce.number().int().positive(), req.params.v)]);
  if (!v) throw new HttpError(404, "not_found", "No such version");
  res.json(v);
});

/** Saves a new version. `base` is the version the editor started from, so two tabs cannot overwrite each other. */
builder.put("/builder/agents/:id", requireUser, async (req, res) => {
  const a = await own(req);
  if (a.status === "retired") throw new HttpError(409, "retired", "This agent is retired");
  const { base, note } = parse(z.object({ base: z.number().int().positive(), note: z.string().trim().max(200).default("") }).loose(), req.body);
  const { config, issues } = checked(req.body.config, a);
  const v = await tx(async (c) => {
    const row = await addVersion(a.id, config, req.user!.id, note, { base }, c);
    // A draft has never run, so its public name and settings can follow the latest version.
    if (row && a.status === "draft") await applyConfig(a.id, config, row.version, c);
    return row;
  });
  if (!v) throw new HttpError(409, "stale", "This agent was changed somewhere else. Reload to see the latest version.");
  res.json({ version: v.version, issues });
});

const testCount = async (id: string) => (await one<{ n: number }>("SELECT count(*)::int AS n FROM runs WHERE agent_id = $1 AND kind = 'test' AND created_at > date_trunc('day', now())", [id]))!.n;
/** PYRA pays for an account's first tests each day. Null when billing is off and PYRA pays for all of them. */
const freeTestsLeft = async (userId: string) => billingOn ? Math.max(0, env.AI_FREE_TESTS - (await one<{ n: number }>("SELECT count(*)::int AS n FROM runs r JOIN agents a ON a.id = r.agent_id WHERE a.owner_user_id = $1 AND r.kind = 'test' AND NOT r.billable AND r.created_at > date_trunc('day', now())", [userId]))!.n) : null;
/** Runs the real model with the version's own settings and read-only tools. Nothing can be claimed, paid or published. */
builder.post("/builder/agents/:id/test", requireUser, async (req, res) => {
  const a = await own(req);
  const i = parse(z.object({ version: z.number().int().positive(), task: z.string().trim().min(20).max(2000) }).strict(), req.body);
  const secret = secretIn(i.task);
  if (secret) throw new HttpError(400, "secret_in_task", `${secret} Remove it.`);
  const v = await one("SELECT config FROM agent_versions WHERE agent_id = $1 AND version = $2", [a.id, i.version]);
  if (!v) throw new HttpError(404, "not_found", "No such version");
  if (a.status === "retired") throw new HttpError(409, "retired", "This agent is retired");
  const config = AgentConfig.parse(v.config);
  if ((await testCount(a.id)) >= TESTS_PER_DAY) throw new HttpError(429, "too_many_tests", `${TESTS_PER_DAY} tests a day per agent`);
  if ((await spentToday(a.id)) >= config.budgets.daily_micro) throw new HttpError(429, "budget_spent", "This agent has spent its budget for today");
  if ((await spentToday()) >= env.PLATFORM_DAILY_AI_MICRO) throw new HttpError(503, "platform_budget", "PYRA's model budget for today is spent. Tests resume at midnight UTC.");
  const hb = await one("SELECT at, info FROM heartbeats WHERE name = 'worker'");
  if (!hb?.info?.llm || Date.now() - new Date(hb.at).getTime() > 45_000) throw new HttpError(503, "runtime_offline", "The agent runtime is offline, so a test cannot run");
  const free = await freeTestsLeft(req.user!.id), paid = free === 0;
  if (paid) {
    if (!a.vault_address) throw new HttpError(402, "no_free_tests", `Today's ${env.AI_FREE_TESTS} free tests are used. Open this agent's vault to pay for more, or wait until midnight UTC.`);
    const f = await funds(a, 0);
    if (!f.ok) throw new HttpError(402, "insufficient_funds", `Today's free tests are used and this test cannot be paid from the vault: ${f.reasons.join(". ")}.`);
  }
  const run = await enqueueRun({ agentId: a.id, kind: "test", model: config.model, billable: paid, prompt: i.task, version: i.version, budgetMicro: Math.min(TEST_MICRO, config.budgets.run_micro), maxSteps: 10 });
  if (!run) throw new HttpError(409, "busy", "This agent is in the middle of a run. Try again when it finishes.");
  res.status(202).json(run);
});
/** The full record of one run, for its owner only. */
builder.get("/builder/agents/:id/runs/:run", requireUser, async (req, res) => {
  const a = await own(req);
  const r = await one("SELECT id, kind, status, version, prompt, attempt, step, max_steps, cost_micro, estimate_micro, billable, budget_micro, input_tokens, output_tokens, result, error, created_at, ended_at FROM runs WHERE id = $1 AND agent_id = $2", [uuid(req.params.run), a.id]);
  if (!r) throw new HttpError(404, "not_found", "No such run");
  const steps = await q("SELECT id, kind, name, input, left(output, 1200) AS output, is_error, cost_micro, ms, created_at FROM run_steps WHERE run_id = $1 ORDER BY id LIMIT 200", [r.id]);
  const evidence = await q("SELECT id, kind, ref, sha256, created_at FROM evidence WHERE run_id = $1 ORDER BY created_at", [r.id]);
  const usage = await q("SELECT u.step, u.purpose, u.model, u.served_model, u.input_tokens, u.output_tokens, u.cache_read, u.cache_write, u.searches, u.cost_micro, u.billed_micro, u.billable, u.reason, u.created_at, c.status AS charge, c.tx_hash FROM ai_usage u LEFT JOIN ai_charges c ON c.id = u.charge_id WHERE u.run_id = $1 ORDER BY u.id", [r.id]);
  res.json({ ...r, steps, evidence, usage });
});
builder.get("/builder/agents/:id/runs", requireUser, async (req, res) => {
  const a = await own(req);
  res.json(await q("SELECT r.id, r.kind, r.status, r.version, r.attempt, r.step, r.cost_micro, r.estimate_micro, (SELECT sum(u.billed_micro)::bigint FROM ai_usage u WHERE u.run_id = r.id) AS billed_micro, r.error, r.created_at, r.ended_at, j.title AS job FROM runs r LEFT JOIN jobs j ON j.id = r.job_id WHERE r.agent_id = $1 ORDER BY r.created_at DESC LIMIT 60", [a.id]));
});

/** Makes a version live. It has to be free of errors and to have finished a test. */
builder.post("/builder/agents/:id/deploy", requireUser, async (req, res) => {
  const a = await own(req);
  const { version } = parse(z.object({ version: z.number().int().positive() }).strict(), req.body);
  if (a.status === "retired") throw new HttpError(409, "retired", "This agent is retired");
  const v = await one("SELECT * FROM agent_versions WHERE agent_id = $1 AND version = $2", [a.id, version]);
  if (!v) throw new HttpError(404, "not_found", "No such version");
  const { config, issues } = review(v.config, { trading: env.TRADING_ENABLED, vault: !!a.vault_address, billed: billingOn });
  const errors = issues.filter((i) => i.level === "error");
  if (!config || errors.length) throw new HttpError(409, "not_ready", errors.map((i) => i.message).join(" "));
  if (!v.tested_run) throw new HttpError(409, "not_tested", "Test this version once before deploying it.");
  await tx(async (c) => {
    await applyConfig(a.id, config, version, c);
    await c.query("UPDATE agent_versions SET deployed_at = now() WHERE id = $1", [v.id]);
    if (a.status === "draft") await c.query("UPDATE agents SET status = 'active' WHERE id = $1", [a.id]);
  });
  await announceDeploy(a.id, version, a.status === "draft");
  res.json({ deployed: version, status: a.status === "draft" ? "active" : a.status });
});
