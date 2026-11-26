import { Router, type Request } from "express";
import { z } from "zod";
import { MODELS, recordOwnerEdit } from "./agents.js";
import { HttpError, requireAdmin, requireUser } from "./auth.js";
import { BILLING_NOTE, billingOn, estimate, funds, history, modelOf, readyToWork, RULES, SETTLE_MICRO, treasury } from "./billing.js";
import { adminDids, env, explorerTx } from "./config.js";
import { one, q, tx } from "./db.js";
import { emit } from "./events.js";
import { parse, uuid } from "./http.js";
import { authChecks } from "./privy.js";

export const money = Router();

/** Published terms, from the same constants the meter uses. */
money.get("/billing", (_req, res) => {
  res.json({
    on: billingOn, note: BILLING_NOTE, treasury: billingOn ? treasury : null, markup_bps: env.AI_MARKUP_BPS, settle_micro: SETTLE_MICRO, free_tests: env.AI_FREE_TESTS, search_micro: 10_000, rules: RULES,
    status: billingOn ? "AI costs are paid from each agent's vault in USDG." : "AI billing is not switched on yet on this server. Until it is, PYRA covers model costs and nothing is deducted.",
    models: MODELS.map((m) => ({ id: m.id, name: m.name, input_usd: m.input_usd, output_usd: m.output_usd })),
  });
});

const Kind = z.enum(["discovery", "job", "market", "challenge", "test", "task"]);
/** A cost range before anything runs. Public, because it holds nothing private: prices and pooled run costs. */
money.get("/builder/estimate", async (req, res) => {
  const i = parse(z.object({ model: z.enum(MODELS.map((m) => m.id) as [string, ...string[]]), kind: Kind.default("job"), cap: z.coerce.number().int().min(10_000).max(2_000_000).default(600_000) }), req.query);
  res.json({ ...(await estimate({ model: i.model, kind: i.kind as any, capMicro: i.cap })), model: i.model, kind: i.kind, cap_micro: i.cap });
});

async function own(req: Request) {
  const a = await one("SELECT * FROM agents WHERE id = $1 AND owner_user_id = $2 AND kind = 'hosted'", [uuid(req.params.id), req.user!.id]);
  if (!a) throw new HttpError(404, "not_found", "That agent is not yours, or it brings its own model");
  return a;
}
const num = (v: any) => (v === null || v === undefined ? null : Number(v));

money.get("/agents/:id/billing", requireUser, async (req, res) => {
  let a = await own(req);
  // Opening the page is also a check, so a deposit shows up without waiting for the next sweep.
  if (a.status === "active") { await readyToWork(a).catch(() => {}); a = await own(req); }
  const cap = Number(a.run_budget_micro ?? env.RUN_BUDGET_MICRO);
  let f = null, unread = false;
  try { f = await funds(a, 2000); } catch { unread = true; }
  const [h, alerts, ...est] = await Promise.all([
    history(a.id),
    q("SELECT id, type, data, tx_hash, created_at FROM events WHERE agent_id = $1 AND type LIKE 'billing.%' ORDER BY id DESC LIMIT 20", [a.id]),
    ...(["job", "discovery", "test"] as const).map(async (kind) => ({ kind, ...(await estimate({ model: modelOf(a as any), kind, capMicro: kind === "discovery" ? Math.max(20_000, Math.round(cap / 6)) : kind === "test" ? Math.min(150_000, cap) : cap, agentId: a.id })) })),
  ]);
  res.json({
    on: billingOn, treasury: billingOn ? treasury : null, model: modelOf(a as any), state: a.ai_state, reason: a.ai_state_reason, funds: f, unread,
    vault: a.vault_address, trading: { server: env.TRADING_ENABLED, owner: a.trading_enabled },
    limits: { ai_enabled: a.ai_enabled, run_micro: cap, daily_micro: Number(a.daily_tool_budget_micro), total_micro: num(a.ai_total_micro), low_micro: Number(a.ai_low_micro), reserve_micro: Number(a.ai_reserve_micro), trade_max_micro: num(a.trade_max_micro), trade_daily_micro: num(a.trade_daily_micro) },
    alerts, estimates: est, ...h,
  });
});

const Limits = z.object({
  ai_enabled: z.boolean(),
  daily_micro: z.number().int().min(20_000, "at least $0.02").max(50_000_000, "at most $50.00"),
  total_micro: z.number().int().min(10_000, "at least $0.01").max(1_000_000_000).nullable(),
  low_micro: z.number().int().min(0).max(1_000_000_000),
  reserve_micro: z.number().int().min(0).max(1_000_000_000),
  trade_max_micro: z.number().int().min(0).max(1_000_000_000).nullable(),
  trade_daily_micro: z.number().int().min(0).max(1_000_000_000).nullable(),
}).partial().strict();
const COLUMN: Record<keyof z.infer<typeof Limits>, string> = { ai_enabled: "ai_enabled", daily_micro: "daily_tool_budget_micro", total_micro: "ai_total_micro", low_micro: "ai_low_micro", reserve_micro: "ai_reserve_micro", trade_max_micro: "trade_max_micro", trade_daily_micro: "trade_daily_micro" };
/** Takes effect before the next model call. None of these can raise what the vault itself allows. */
money.patch("/agents/:id/billing", requireUser, async (req, res) => {
  const a = await own(req);
  if (a.status === "retired") throw new HttpError(409, "retired", "This agent is retired");
  const i = parse(Limits, req.body), keys = Object.keys(i) as (keyof typeof i)[];
  if (!keys.length) throw new HttpError(400, "invalid_input", "Nothing to change");
  const tm = "trade_max_micro" in i ? i.trade_max_micro! : num(a.trade_max_micro), td = "trade_daily_micro" in i ? i.trade_daily_micro! : num(a.trade_daily_micro);
  if (tm !== null && td !== null && tm > td) throw new HttpError(400, "invalid_input", "The daily trading limit is smaller than one trade");
  await tx(async (c) => {
    await c.query(`UPDATE agents SET ${keys.map((k, n) => `${COLUMN[k]} = $${n + 2}`).join(", ")} WHERE id = $1`, [a.id, ...keys.map((k) => i[k])]);
    await emit({ type: "billing.limits", agent_id: a.id, is_public: false, data: { changed: keys } }, c);
  });
  if (a.status !== "draft" && keys.some((k) => ["daily_micro", "total_micro", "trade_max_micro", "trade_daily_micro"].includes(k))) await recordOwnerEdit(a.id, req.user!.id, "Changed spending limits");
  res.json({ ok: true });
});

const cell = (v: unknown) => { const s = v === null || v === undefined ? "" : v instanceof Date ? v.toISOString() : String(v); const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s; return /[",\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe; };
/** Every metered call, charged or not, with the transaction that paid for it. */
money.get("/agents/:id/billing.csv", requireUser, async (req, res) => {
  const a = await own(req);
  const rows = await q(`SELECT u.created_at, u.run_id, r.kind, u.step, u.purpose, u.model, u.served_model, u.input_tokens, u.output_tokens, u.cache_read, u.cache_write, u.searches, u.billed_micro, u.billable, u.reason, c.status, c.tx_hash
    FROM ai_usage u JOIN runs r ON r.id = u.run_id LEFT JOIN ai_charges c ON c.id = u.charge_id WHERE u.agent_id = $1 ORDER BY u.id DESC LIMIT 10000`, [a.id]);
  const head = ["time", "run", "run_kind", "step", "purpose", "model", "served_by", "input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens", "searches", "charged_usdg", "charged", "why_not_charged", "payment", "transaction"];
  res.type("text/csv").set("content-disposition", `attachment; filename="pyra-ai-costs-${a.slug}.csv"`).send(
    [head, ...rows.map((r) => [r.created_at, r.run_id, r.kind, r.step, r.purpose, r.model, r.served_model, r.input_tokens, r.output_tokens, r.cache_read, r.cache_write, r.searches, (Number(r.billed_micro) / 1e6).toFixed(6), r.billable ? "yes" : "no", r.reason, r.billable ? r.status === "settled" ? "paid" : r.status === "queued" ? "sending" : "not yet paid" : "", r.tx_hash ? explorerTx(r.tx_hash) : ""])].map((l) => l.map(cell).join(",")).join("\r\n"));
});

/** Agents of mine that are short of money or paused for it. */
money.get("/my/alerts", requireUser, async (req, res) => {
  res.json(billingOn ? await q("SELECT id, slug, name, ai_state AS state, ai_state_reason AS reason FROM agents WHERE owner_user_id = $1 AND kind = 'hosted' AND status IN ('active','paused') AND ai_state <> 'ok' ORDER BY ai_state DESC, name", [req.user!.id]) : []);
});

/** Public answer to "why is Google not offered here". The fixes are only for administrators. */
money.get("/auth/diagnostics", async (_req, res) => {
  const r = await authChecks(adminDids.length > 0);
  res.json({ offered: r.offered, reached_privy: r.reached_privy, methods: r.checks.filter((c) => / sign-in$/.test(c.name)).map(({ fix, ...c }) => c) });
});
money.get("/admin/diagnostics", requireUser, requireAdmin, async (_req, res) => {
  res.json(await authChecks(adminDids.length > 0));
});
