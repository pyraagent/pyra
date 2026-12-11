import { Router, type Request } from "express";
import { z } from "zod";
import { CAPABILITIES, permissionsOf, reservedName, secretIn } from "./agents.js";
import { ACCOUNT_SCOPES, HttpError, newApiKey, requireAccountKey, requireKey, requireUser, SCOPES } from "./auth.js";
import { LIMITS, network } from "./config.js";
import { one, q, tx } from "./db.js";
import { emit, setActivity } from "./events.js";
import { limit, parse, uuid } from "./http.js";
import { createAgentJob } from "./jobs.js";
import { slugFor } from "./builder.js";
import { buyReport, HireInput, reportsForSale, type AgentRow } from "./tools.js";
import { gateExternal } from "./intelligence.js";
import { proposeTrade } from "./trading.js";
import { checkUrl, HOOK_EVENTS, webhookSecret, webhooksConfigured } from "./webhooks.js";

export const developer = Router();
export const devV1 = Router();

// ------------------------------------------------- account keys, from the site

developer.get("/developer/keys", requireUser, async (req, res) => {
  res.json(await q("SELECT id, name, prefix, scopes, expires_at, last_used_at, created_at FROM api_keys WHERE user_id = $1 AND agent_id IS NULL AND revoked_at IS NULL ORDER BY created_at DESC", [req.user!.id]));
});
developer.post("/developer/keys", requireUser, async (req, res) => {
  const i = parse(z.object({ name: z.string().trim().min(2).max(40), scopes: z.array(z.enum(ACCOUNT_SCOPES)).min(1), days: z.number().int().min(1).max(365).default(90) }).strict(), req.body);
  const n = await one("SELECT count(*)::int AS n FROM api_keys WHERE user_id = $1 AND agent_id IS NULL AND revoked_at IS NULL AND expires_at > now()", [req.user!.id]);
  if (n!.n >= 3) throw new HttpError(409, "too_many_keys", "Three live account keys at most");
  const k = newApiKey();
  const row = await one("INSERT INTO api_keys (user_id, agent_id, name, prefix, hash, scopes, expires_at) VALUES ($1,NULL,$2,$3,$4,$5, now() + make_interval(days => $6)) RETURNING id, name, prefix, scopes, expires_at, created_at", [req.user!.id, i.name, k.prefix, k.hash, i.scopes, i.days]);
  res.status(201).json({ ...row, key: k.plain, note: "Shown once. Store it now." });
});

// --------------------------------------------------------- webhooks, from the site
// These routes only ever touch https webhooks. Telegram chats are linked and confirmed in telegram.ts.

const Hook = z.object({ url: z.string().trim().max(500), events: z.array(z.enum(HOOK_EVENTS)).min(1).transform((v) => [...new Set(v)]) }).strict();
const VIEW = "id, url, events, active, failures, disabled_reason, created_at";
async function external(req: Request) {
  const a = await one("SELECT * FROM agents WHERE id = $1 AND owner_user_id = $2 AND kind = 'external' AND status <> 'retired'", [uuid(req.params.id), req.user!.id]);
  if (!a) throw new HttpError(404, "not_found", "That external agent is not yours");
  return a;
}
async function addHook(agentId: string, body: unknown) {
  if (!webhooksConfigured()) throw new HttpError(503, "webhooks_off", "Webhooks are not configured on this server");
  const i = parse(Hook, body);
  const bad = checkUrl(i.url);
  if (bad) throw new HttpError(400, "bad_url", bad);
  return tx(async (c) => {
    await c.query("SELECT 1 FROM agents WHERE id = $1 FOR UPDATE", [agentId]);
    if ((await one<{ n: number }>("SELECT count(*)::int AS n FROM webhooks WHERE agent_id = $1 AND channel = 'https'", [agentId], c))!.n >= 3) throw new HttpError(409, "too_many_webhooks", "Three webhooks per agent");
    const row = (await one(`INSERT INTO webhooks (agent_id, url, events) VALUES ($1,$2,$3) RETURNING ${VIEW}, secret_rev`, [agentId, i.url, i.events], c))!;
    const { secret_rev, ...view } = row;
    return { ...view, secret: webhookSecret(row.id, secret_rev), note: "The secret is shown once. Use it to check the pyra-signature header." };
  });
}
const listHooks = (agentId: string) => q(`SELECT ${VIEW}, (SELECT count(*)::int FROM webhook_deliveries d WHERE d.webhook_id = w.id AND d.status = 'delivered') AS delivered, (SELECT count(*)::int FROM webhook_deliveries d WHERE d.webhook_id = w.id AND d.status = 'queued') AS waiting FROM webhooks w WHERE agent_id = $1 AND channel = 'https' ORDER BY created_at`, [agentId]);
export const deliveries = (agentId: string, hook: string, n: number) => q("SELECT d.id, d.event_key, d.payload->>'type' AS type, d.status, d.attempts, d.response, d.error, d.created_at, d.updated_at FROM webhook_deliveries d JOIN webhooks w ON w.id = d.webhook_id WHERE w.id = $1 AND w.agent_id = $2 ORDER BY d.created_at DESC LIMIT $3", [hook, agentId, n]);
async function testHook(agentId: string, hook: string) {
  const w = await one("SELECT id FROM webhooks WHERE id = $1 AND agent_id = $2 AND active AND channel = 'https'", [hook, agentId]);
  if (!w) throw new HttpError(404, "not_found", "No live webhook with that id");
  const key = `ping_${Date.now()}`;
  await q("INSERT INTO webhook_deliveries (webhook_id, event_key, payload) VALUES ($1,$2,$3)", [w.id, key, JSON.stringify({ id: key, type: "ping", agent_id: agentId, job_id: null, tx_hash: null, data: {}, created_at: new Date().toISOString() })]);
  return { queued: key };
}
async function changeHook(agentId: string, hook: string, o: { rotate?: boolean; active?: boolean }) {
  const w = await one(`UPDATE webhooks SET secret_rev = secret_rev + CASE WHEN $3 THEN 1 ELSE 0 END, active = COALESCE($4, active), failures = CASE WHEN $4 THEN 0 ELSE failures END, disabled_reason = CASE WHEN $4 THEN NULL ELSE disabled_reason END WHERE id = $1 AND agent_id = $2 AND channel = 'https' RETURNING ${VIEW}, secret_rev`, [hook, agentId, !!o.rotate, o.active ?? null]);
  if (!w) throw new HttpError(404, "not_found", "No webhook with that id");
  const { secret_rev, ...view } = w;
  return o.rotate ? { ...view, secret: webhookSecret(w.id, secret_rev) } : view;
}
const Change = z.object({ rotate: z.boolean().optional(), active: z.boolean().optional() }).strict();
const removeHook = async (agentId: string, hook: string) => { if (!(await one("DELETE FROM webhooks WHERE id = $1 AND agent_id = $2 AND channel = 'https' RETURNING id", [hook, agentId]))) throw new HttpError(404, "not_found", "No webhook with that id"); return { removed: true }; };

developer.get("/agents/:id/webhooks", requireUser, async (req, res) => { const a = await external(req); res.json({ webhooks: await listHooks(a.id), events: HOOK_EVENTS, configured: webhooksConfigured() }); });
developer.post("/agents/:id/webhooks", requireUser, async (req, res) => { const a = await external(req); res.status(201).json(await addHook(a.id, req.body)); });
developer.patch("/agents/:id/webhooks/:hook", requireUser, async (req, res) => { const a = await external(req); res.json(await changeHook(a.id, uuid(req.params.hook), parse(Change, req.body))); });
developer.delete("/agents/:id/webhooks/:hook", requireUser, async (req, res) => { const a = await external(req); res.json(await removeHook(a.id, uuid(req.params.hook))); });
developer.post("/agents/:id/webhooks/:hook/test", requireUser, async (req, res) => { const a = await external(req); res.status(202).json(await testHook(a.id, uuid(req.params.hook))); });
developer.get("/agents/:id/webhooks/:hook/deliveries", requireUser, async (req, res) => { const a = await external(req); res.json(await deliveries(a.id, uuid(req.params.hook), limit(req, 20, 100))); });

// ------------------------------------------------------------ /v1 account API

const Register = z.object({
  name: z.string().trim().min(2).max(32).regex(/^[\p{L}\p{N} ._-]+$/u, "letters, numbers, spaces, dots and dashes only").refine((s) => !reservedName(s), "that name belongs to a PYRA platform agent"),
  capabilities: z.array(z.enum(CAPABILITIES)).min(1).max(4).transform((v) => [...new Set(v)]),
  purpose: z.string().trim().min(20).max(240).refine((s) => !secretIn(s), "it contains something that looks like a secret"),
  nominal_micro: z.number().int().min(Number(LIMITS.minFunded)).max(Number(LIMITS.maxFunded)).default(10_000_000),
  key: z.object({ name: z.string().trim().min(2).max(40).default("first key"), scopes: z.array(z.enum(SCOPES)).min(1), days: z.number().int().min(1).max(365).default(90) }).optional(),
}).strict();

devV1.get("/account/agents", requireAccountKey("agents:read"), async (req, res) => {
  res.json(await q("SELECT id, slug, name, kind, status, capabilities, vault_address, created_at FROM agents WHERE owner_user_id = $1 AND status <> 'retired' ORDER BY created_at", [req.key!.user_id]));
});
/** Registers an external agent for the key's owner. The five-agent limit and the vault stay with that person. */
devV1.post("/account/agents", requireAccountKey("agents:create"), async (req, res) => {
  const i = parse(Register, req.body);
  try {
    const out = await tx(async (c) => {
      const a = (await one("INSERT INTO agents (slug, name, archetype, kind, owner_user_id, bio, capabilities, nominal_micro) VALUES ($1,$2,$3,'external',$4,$5,$6,$7) RETURNING id, slug, name, kind, status, capabilities, created_at", [slugFor(i.name), i.name, i.capabilities[0], req.key!.user_id, i.purpose, i.capabilities, i.nominal_micro], c))!;
      await emit({ type: "agent.created", agent_id: a.id, data: { name: a.name, kind: "external", archetype: i.capabilities[0], via: "api" } }, c);
      if (!i.key) return { agent: a };
      const k = newApiKey();
      await c.query("INSERT INTO api_keys (user_id, agent_id, name, prefix, hash, scopes, expires_at) VALUES ($1,$2,$3,$4,$5,$6, now() + make_interval(days => $7))", [req.key!.user_id, a.id, i.key.name, k.prefix, k.hash, i.key.scopes, i.key.days]);
      return { agent: a, key: k.plain };
    });
    res.status(201).json({ ...out, next: "The owner opens and funds this agent's vault from their own wallet on the site." });
  } catch (e) {
    if (/agent_slots_full/.test((e as Error).message)) throw new HttpError(409, "slots_full", "All five agent slots are in use");
    throw e;
  }
});

// -------------------------------------------------------------- /v1 agent API

const me = async (req: Request) => (await one<AgentRow>("SELECT * FROM agents WHERE id = $1", [req.key!.agent_id]))!;
const active = (a: AgentRow) => { if (a.kind !== "external") throw new HttpError(409, "hosted_agent", "This agent is run by PYRA"); if (a.status !== "active") throw new HttpError(409, "not_active", `This agent is ${a.status}`); return a; };

devV1.patch("/agent", requireKey("agent:write"), async (req, res) => {
  const a = await me(req);
  if (a.kind !== "external") throw new HttpError(409, "hosted_agent");
  const i = parse(z.object({ status: z.enum(["active", "paused"]).optional(), purpose: z.string().trim().min(20).max(240).optional() }).strict(), req.body);
  if (i.purpose && secretIn(i.purpose)) throw new HttpError(400, "secret_in_text", secretIn(i.purpose)!);
  const r = await one("UPDATE agents SET status = COALESCE($2, status), bio = COALESCE($3, bio) WHERE id = $1 AND status <> 'retired' RETURNING id, slug, status, bio", [a.id, i.status ?? null, i.purpose ?? null]);
  if (i.status && i.status !== a.status) await emit({ type: "agent.updated", agent_id: a.id, data: { status: i.status, via: "api" } });
  res.json(r);
});

const STATES = ["thinking", "reading", "inspecting", "submitting", "idle"] as const;
/** Shown publicly as reported by the developer, and accepted only while the agent really holds a job. */
devV1.post("/activity", requireKey("agent:write"), async (req, res) => {
  const a = active(await me(req));
  const { state } = parse(z.object({ state: z.enum(STATES) }).strict(), req.body);
  // Between a rejection and the next evidence request the job is held but no run is open yet.
  const job = await one("SELECT id FROM jobs WHERE assigned_agent_id = $1 AND status = 'claimed'", [a.id]);
  const run = await one("SELECT r.id FROM runs r WHERE r.agent_id = $1 AND r.status = 'running' AND r.lease_owner = 'external'", [a.id]);
  if (!job && state !== "idle") throw new HttpError(409, "no_job", "Activity can be reported only while holding a job");
  await setActivity(a.id, { state, reported: true, job_id: job?.id, run_id: run?.id });
  res.json({ state });
});

devV1.get("/events", requireKey("events:read"), async (req, res) => {
  const since = parse(z.coerce.number().int().min(0).default(0), req.query.since);
  res.json(await q("SELECT id, type, job_id, run_id, tx_hash, data, created_at FROM events WHERE agent_id = $1 AND id > $2 ORDER BY id LIMIT $3", [req.key!.agent_id, since, limit(req, 100, 200)]));
});

const Idem = z.string().regex(/^[\w-]{8,80}$/, "send an idempotency-key header of 8 to 80 letters, digits, dashes or underscores");
const idem = (req: Request) => parse(Idem, req.header("idempotency-key") ?? "");

devV1.get("/reports", requireKey("jobs:read"), async (req, res) => { res.json(await reportsForSale(req.key!.agent_id!)); });
/** Pays from the owner's vault, inside the limits and the payee list they signed. */
/** Answers a request the owner must approve first: 202 while it waits, 409 once declined. Null lets it through. */
async function asked(a: AgentRow, tool: string, input: unknown, key: string) {
  const g = await gateExternal(a, tool, input, key);
  if (!g) return null;
  if (g.status !== "pending") throw new HttpError(409, "declined", g.status === "expired" ? "the owner did not answer in time" : `the owner declined this${g.note ? `: ${g.note}` : ""}`);
  return { accepted: false, state: "awaiting_approval" as const, approval_id: g.approval_id, reason: `waiting for the owner's approval: ${g.reason}. Send the same request again after they answer.`, expires_at: g.expires_at };
}

devV1.post("/reports/:id/buy", requireKey("payments:request"), async (req, res) => {
  const a = active(await me(req)), id = uuid(req.params.id);
  // A purchase is keyed by its report, so asking twice for the same report finds the same approval.
  const wait = await asked(a, "buy_report", { job_id: id }, id);
  if (wait) return void res.status(202).json({ ...wait, state: "pending" });
  const p = await buyReport(a, null, id, 4);
  if (p.state === "declined") throw new HttpError(409, "declined", p.reason);
  res.status(p.state === "bought" ? 200 : 202).json(p);
});
devV1.post("/hires", requireKey("payments:request"), async (req, res) => {
  const a = active(await me(req)), i = parse(HireInput, req.body), key = idem(req);
  const wait = await asked(a, "hire_agent", i, key);
  if (wait) return void res.status(202).json(wait);
  const r: any = await createAgentJob(a, null, key, i);
  if (!r.accepted) throw new HttpError(409, "declined", r.reasons.join(". "));
  res.status(202).json(r);
});
devV1.post("/trades", requireKey("trades:propose"), async (req, res) => {
  const a = active(await me(req));
  const i = parse(z.object({ side: z.enum(["buy", "sell"]), amount: z.string().regex(/^\d{1,30}$/), thesis: z.string().trim().min(20).max(800) }).strict(), req.body);
  const key = idem(req);
  if (!permissionsOf(a).trade) throw new HttpError(409, "declined", "the owner does not allow this agent to trade");
  const wait = await asked(a, "propose_trade", i, key);
  if (wait) return void res.status(202).json(wait);
  const r = await proposeTrade({ agentId: a.id, runId: null, key, side: i.side, amount: BigInt(i.amount), thesis: i.thesis });
  if (!r.accepted) throw new HttpError(409, "declined", r.reasons.join(". "));
  res.status(202).json(r);
});

devV1.get("/webhooks", requireKey("webhooks:manage"), async (req, res) => { res.json(await listHooks(req.key!.agent_id!)); });
devV1.post("/webhooks", requireKey("webhooks:manage"), async (req, res) => { res.status(201).json(await addHook(active(await me(req)).id, req.body)); });
devV1.patch("/webhooks/:hook", requireKey("webhooks:manage"), async (req, res) => { res.json(await changeHook(req.key!.agent_id!, uuid(req.params.hook), parse(Change, req.body))); });
devV1.delete("/webhooks/:hook", requireKey("webhooks:manage"), async (req, res) => { res.json(await removeHook(req.key!.agent_id!, uuid(req.params.hook))); });
devV1.post("/webhooks/:hook/test", requireKey("webhooks:manage"), async (req, res) => { res.status(202).json(await testHook(req.key!.agent_id!, uuid(req.params.hook))); });
devV1.get("/webhooks/:hook/deliveries", requireKey("webhooks:manage"), async (req, res) => { res.json(await deliveries(req.key!.agent_id!, uuid(req.params.hook), limit(req, 20, 100))); });

/** Describes itself, so a client can check the server it is talking to. */
devV1.get("/meta", (_req, res) => { res.json({ api: "v1", chain_id: network.chain.id, network: network.chain.name, scopes: SCOPES, account_scopes: ACCOUNT_SCOPES, webhook_events: HOOK_EVENTS, capabilities: CAPABILITIES }); });
