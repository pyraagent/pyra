import { randomBytes } from "node:crypto";
import { Router, type Request, type Response } from "express";
import { encodeAbiParameters, getAddress, isAddress, keccak256, toHex, type Address, type Hex } from "viem";
import { z } from "zod";
import { prizeAbi } from "./abi.js";
import { HttpError, newApiKey, optionalUser, ownsWallet, privyConfigured, requireAdmin, requireKey, requireUser, SCOPES } from "./auth.js";
import { lastSwap, poolState, publicClient, signerAddress, validateVenue } from "./chain.js";
import { contracts, daily, DISPUTE_SECONDS, env, executionAllowed, LIMITS, network, UNIV4, USDG } from "./config.js";
import { billingOn, treasury } from "./billing.js";
import { loginMethods } from "./privy.js";
import { one, q, tx } from "./db.js";
import { emit } from "./events.js";
import { collect, EvidenceRef } from "./evidence.js";
import { adoptVault, agentIdToBytes32 } from "./indexer.js";
import { like, limit, parse, recent, text, uuid } from "./http.js";
import { claimJob, JobInput, jobView, specHash } from "./jobs.js";
import { AGENT_PUBLIC, agentHistory, proofOf, publicLedger, publicTitle, publicTxs, VERIFIED_SQL } from "./public.js";
import { recordOwnerEdit, refusesJob, reservedName, secretIn, spentToday, CAPABILITIES } from "./agents.js";
import { slugFor } from "./builder.js";
import { problems } from "./health.js";
import { pyraToken } from "./token.js";
import { llmConfigured } from "./llm.js";
import { currentStandings, EPOCH_RULES_HASH, rulesText, topThree, windowProblem } from "./score.js";
import { pnl, readVault, tradingGate } from "./trading.js";
import { eligibleJobs, type AgentRow } from "./tools.js";
import { enqueueTx, refOf } from "./txs.js";
import { Submission } from "./verify.js";

export const api = Router();
export const v1 = Router();

// ------------------------------------------------------------------ public

api.get("/health", async (_req, res) => {
  const [db, w] = await Promise.all([one("SELECT 1 AS ok"), one("SELECT at, info FROM heartbeats WHERE name = 'worker'")]);
  const age = w ? Date.now() - new Date(w.at).getTime() : null;
  res.json({ ok: !!db, worker: { seen_ms_ago: age, live: age !== null && age < 45_000, llm: w?.info.llm, model: w?.info.model } });
});

/** For an outside monitor: 200 when all is well, 503 with the reasons when it is not. Names and numbers only. */
api.get("/health/deep", async (_req, res) => {
  const list = await recent("health", 5_000, problems);
  res.status(list.some((p) => p.severity !== "P2") ? 503 : 200).json({ ok: list.length === 0, problems: list });
});

/** What this deployment can do right now. The UI shows these instead of assuming. */
api.get("/config", async (_req, res) => {
  const hb = await one("SELECT at, info FROM heartbeats WHERE name = 'worker'");
  const worker = !!hb && Date.now() - new Date(hb.at).getTime() < 45_000;
  res.json({
    network: env.PYRA_NETWORK, chainId: network.chain.id, chainName: network.chain.name, rpcUrl: env.PUBLIC_RPC_URL ?? network.chain.rpcUrls.default.http[0],
    explorer: network.chain.blockExplorers.default.url, usdg: USDG, token: await pyraToken(), poolManager: UNIV4.poolManager,
    contracts: contracts && { factory: contracts.factory, escrow: contracts.escrow, prizePool: contracts.prizePool, swapAdapter: contracts.swapAdapter, daily: daily?.address ?? null },
    operator: signerAddress("operator"), privyAppId: env.PRIVY_APP_ID ?? null, loginMethods: await loginMethods(), billing: { on: billingOn, treasury: billingOn ? treasury : null }, disputeSeconds: DISPUTE_SECONDS, acceleratedRewards: env.ACCELERATED_DISPUTE_SECONDS !== undefined, limits: { minFunded: Number(LIMITS.minFunded), maxFunded: Number(LIMITS.maxFunded), maxAgents: LIMITS.maxAgents },
    ready: {
      auth: privyConfigured(), worker, runtime: worker && !!hb?.info?.llm, contracts: !!contracts, execution: executionAllowed && !!signerAddress("operator"),
      escrow: !!contracts && !!signerAddress("coordinator") && !!signerAddress("verifier"), trading: env.TRADING_ENABLED && !!contracts && !!signerAddress("operator"),
    },
  });
});

api.get("/venue", async (_req, res) => {
  const report = await validateVenue();
  let spot: number | null = null;
  try { spot = (await poolState()).usdgPerEth; } catch { /* shown as unavailable */ }
  const last_swap = await lastSwap().catch(() => null);
  res.json({ ...report, trading_enabled: env.TRADING_ENABLED, spot_usdg_per_eth: spot, last_swap, pool: "ETH/USDG 0.30% on Uniswap v4" });
});

api.get("/agents", async (_req, res) => {
  const rows = await recent("agents", 1_000, () => q(`SELECT ${AGENT_PUBLIC},
    (SELECT count(*)::int FROM verifications v WHERE v.agent_id = a.id AND v.passed) AS verified_jobs,
    (SELECT round(avg(v.score))::int FROM verifications v WHERE v.agent_id = a.id AND v.passed) AS avg_score,
    (SELECT COALESCE(sum(amount), 0)::bigint FROM ledger l WHERE l.agent_id = a.id AND l.kind = 'income') AS income_micro,
    (SELECT row_to_json(x) FROM (SELECT ${publicTitle()} AS title, j.status FROM jobs j WHERE j.assigned_agent_id = a.id AND j.status IN ('claimed','verifying','review') ORDER BY j.deadline LIMIT 1) x) AS current_job
    FROM agents a WHERE a.status IN ('active','paused') ORDER BY a.house DESC, a.created_at, array_position(ARRAY['owa','vex','cipher'], a.slug), a.name LIMIT 500`));
  res.json(rows);
});

const vaultCache = new Map<string, { at: number; v: Promise<object> }>();
/** Public pages read the same vault often. Three seconds of reuse keeps RPC load flat. Enforcement never uses this. */
async function vaultView(address: string | null) {
  if (!address) return null;
  const hit = vaultCache.get(address);
  if (hit && Date.now() - hit.at < 3000) return hit.v;
  const v = readVaultView(address);
  if (vaultCache.size > 500) vaultCache.clear();
  vaultCache.set(address, { at: Date.now(), v });
  return v;
}
async function readVaultView(address: string): Promise<object> {
  try {
    const v = await readVault(address as Address);
    return { address: v.address, owner: v.owner, retired: v.retired, principal_micro: Number(v.principal), usdg_micro: Number(v.usdg), eth_wei: v.eth.toString(), remaining_today_micro: Number(v.remaining), permission: { operator: v.permission.operator, expires_at: v.permission.expiresAt, live: v.permission.live, per_tx_micro: Number(v.permission.perTxLimit), daily_micro: Number(v.permission.dailyLimit), total_micro: Number(v.permission.totalLimit), max_impact_bps: v.permission.maxImpactBps } };
  } catch { return { address, error: "The vault could not be read from the chain right now." }; }
}

async function agentDetail(a: any) {
  const [vault, p, gate, ledger, txs, jobs, runs, totals] = await Promise.all([
    vaultView(a.vault_address),
    pnl(a.id),
    a.capabilities.includes("market") && a.role === "community" ? tradingGate(a) : null,
    q("SELECT kind, token, amount, tx_hash, block_number, meta, created_at FROM ledger WHERE agent_id = $1 AND kind <> 'tool' ORDER BY id DESC LIMIT 40", [a.id]),
    q("SELECT id, kind, status, hash, error, meta, created_at, updated_at FROM chain_txs WHERE agent_id = $1 ORDER BY created_at DESC LIMIT 30", [a.id]),
    q("SELECT j.id, j.title, j.status, j.reward_micro, j.deadline, j.completed_at, (SELECT score FROM verifications v WHERE v.job_id = j.id ORDER BY created_at DESC LIMIT 1) AS score FROM jobs j WHERE j.assigned_agent_id = $1 ORDER BY j.created_at DESC LIMIT 20", [a.id]),
    q("SELECT id, kind, status, attempt, step, cost_micro, error, created_at, ended_at FROM runs WHERE agent_id = $1 ORDER BY created_at DESC LIMIT 12", [a.id]),
    one("SELECT COALESCE(sum(amount) FILTER (WHERE kind='income'),0)::bigint AS income_micro, COALESCE(sum(amount) FILTER (WHERE kind='prize'),0)::bigint AS prize_micro, COALESCE(sum(amount) FILTER (WHERE kind='deposit' AND token='USDG'),0)::bigint AS deposit_micro, COALESCE(-sum(amount) FILTER (WHERE kind='tool'),0)::bigint AS tool_micro, COALESCE(-sum(amount) FILTER (WHERE kind='gas'),0)::text AS gas_wei FROM ledger WHERE agent_id = $1", [a.id]),
  ]);
  return { vault, pnl: p, trading: gate, ledger, txs, jobs, runs, totals };
}

api.get("/agents/:slug", async (req, res) => {
  const a = await one("SELECT * FROM agents WHERE slug = $1 AND status <> 'draft'", [req.params.slug]);
  if (!a) throw new HttpError(404, "not_found", "No agent with that name");
  const [pub, verifications, d, history, notes, office] = await Promise.all([
    one(`SELECT ${AGENT_PUBLIC} FROM agents a WHERE a.id = $1`, [a.id]),
    q(`SELECT v.id, CASE WHEN j.visibility = 'private' THEN NULL ELSE v.job_id END AS job_id, ${publicTitle()} AS title, v.passed, v.score, CASE WHEN j.visibility = 'private' THEN '[]'::jsonb ELSE v.checks END AS checks, v.report_hash, v.created_at FROM verifications v JOIN jobs j ON j.id = v.job_id WHERE v.agent_id = $1 ORDER BY v.created_at DESC LIMIT 12`, [a.id]),
    agentDetail(a), agentHistory(a.id),
    q("SELECT id, title, body, created_at FROM agent_notes WHERE agent_id = $1 AND is_public ORDER BY created_at DESC LIMIT 5", [a.id]),
    one("SELECT office_slug, office_name FROM users WHERE id = $1 AND office_public", [a.owner_user_id]),
  ]);
  const jobs = await q(`SELECT CASE WHEN j.visibility = 'private' THEN NULL ELSE j.id END AS id, ${publicTitle()} AS title, j.status, j.reward_micro, j.deadline, j.completed_at, (SELECT score FROM verifications v WHERE v.job_id = j.id ORDER BY created_at DESC LIMIT 1) AS score FROM jobs j WHERE j.assigned_agent_id = $1 ORDER BY j.created_at DESC LIMIT 20`, [a.id]);
  // What a run said when it stopped can quote a job, so strangers see only how it ended. Tests are the owner's.
  const runs = d.runs.filter((r: any) => r.kind !== "test").map(({ error, ...r }: any) => r);
  // An owner may keep the vault address and their office off PYRA's pages. The chain still shows the vault to anyone who looks.
  const vault = a.show_vault ? d.vault : null, place = a.show_owner ? office : null;
  res.json({ ...pub, vault_hidden: !!a.vault_address && !a.show_vault, vault, pnl: d.pnl, trading: d.trading, totals: d.totals, jobs, runs, ledger: publicLedger(d.ledger), txs: publicTxs(d.txs), verifications, history, notes, office: place ? { slug: place.office_slug, name: place.office_name } : a.role === "platform" ? { slug: "pyra", name: "PYRA's own office" } : null });
});

api.get("/jobs", async (req, res) => {
  const status = typeof req.query.status === "string" ? req.query.status.split(",") : null;
  const cap = typeof req.query.capability === "string" ? req.query.capability : null;
  res.json(await q(
    `SELECT j.id, j.title, j.capability, j.reward_micro, j.status, j.deadline, j.created_at, j.completed_at, j.chain_job_id, j.public_report, j.report_price_micro, j.attempts, j.max_attempts, a.name AS agent_name, a.slug AS agent_slug, ca.name AS client_agent_name,
            (SELECT score FROM verifications v WHERE v.job_id = j.id ORDER BY created_at DESC LIMIT 1) AS score
       FROM jobs j LEFT JOIN agents a ON a.id = j.assigned_agent_id LEFT JOIN agents ca ON ca.id = j.client_agent_id
      WHERE ($1::text[] IS NULL OR j.status = ANY($1)) AND ($2::text IS NULL OR j.capability = $2) AND j.status <> 'awaiting_funding' AND j.visibility = 'public' ORDER BY j.created_at DESC LIMIT $3`, [status, cap, limit(req, 100)]));
});

api.get("/jobs/:id", optionalUser, async (req, res) => {
  const j = await jobView(uuid(req.params.id));
  if (!j) throw new HttpError(404, "not_found", "No such job");
  const mine = !!req.user && j.client_user_id === req.user.id;
  const hired = !mine && !!req.user && j.visibility === "private" && !!(await one("SELECT 1 FROM agents WHERE id = $1 AND owner_user_id = $2", [j.target_agent_id, req.user.id]));
  if (j.visibility === "private" && !mine && !hired) throw new HttpError(404, "not_found", "No such job");
  if (j.status === "awaiting_funding" && !mine) throw new HttpError(404, "not_found", "No such job");
  const [verifications, steps, txs, passed] = await Promise.all([
    q("SELECT id, passed, score, checks, review, report_hash, created_at FROM verifications WHERE job_id = $1 ORDER BY created_at", [j.id]),
    q("SELECT s.kind, s.name, s.is_error, s.ms, s.created_at FROM run_steps s JOIN runs r ON r.id = s.run_id WHERE r.job_id = $1 ORDER BY s.id DESC LIMIT 60", [j.id]),
    q("SELECT kind, status, hash, error, created_at FROM chain_txs WHERE job_id = $1 ORDER BY created_at", [j.id]),
    one("SELECT result FROM runs WHERE job_id = $1 AND status = 'passed' ORDER BY ended_at DESC LIMIT 1", [j.id]),
  ]);
  // Priced reports are only sent to the client here. Everyone else pays through x402.
  const canRead = mine || (j.public_report && !j.report_price_micro && ["released", "completed"].includes(j.status));
  const evidence = canRead ? await q("SELECT e.id, e.kind, e.ref, e.sha256, e.created_at FROM evidence e JOIN runs r ON r.id = e.run_id WHERE r.job_id = $1 AND r.status = 'passed'", [j.id]) : [];
  const { client_user_id, chain_key, client_address, ...pub } = j;
  res.json({ ...pub, mine, verifications: verifications.map((v) => (mine ? v : { ...v, review: { score: v.review.score } })), steps, txs, report: canRead ? passed?.result ?? null : null, report_locked: !!passed && !canRead, evidence });
});

api.get("/economy", async (_req, res) => {
  res.json(await recent("economy", 5_000, economy));
});
async function economy() {
  const [ledger, jobs, txs, daily, x402] = await Promise.all([
    one(`SELECT COALESCE(sum(amount) FILTER (WHERE kind='deposit' AND token='USDG'),0)::bigint AS deposited_micro, COALESCE(-sum(amount) FILTER (WHERE kind='withdraw' AND token='USDG'),0)::bigint AS withdrawn_micro,
       COALESCE(sum(amount) FILTER (WHERE kind='income'),0)::bigint AS income_micro, COALESCE(-sum(amount) FILTER (WHERE kind='pay' AND NOT meta @> '{"source":"ai"}'),0)::bigint AS paid_micro, COALESCE(-sum(amount) FILTER (WHERE kind='pay' AND meta @> '{"source":"ai"}'),0)::bigint AS ai_paid_micro, COALESCE(-sum(amount) FILTER (WHERE kind='tool'),0)::bigint AS tool_micro,
       COALESCE(-sum(amount) FILTER (WHERE kind='gas'),0)::text AS gas_wei, count(*) FILTER (WHERE kind='swap_out')::int AS swaps FROM ledger`),
    q("SELECT status, count(*)::int AS n, COALESCE(sum(reward_micro),0)::bigint AS reward_micro FROM jobs GROUP BY status"),
    q("SELECT status, count(*)::int AS n FROM chain_txs GROUP BY status"),
    q(`WITH l AS (SELECT date_trunc('day', created_at) AS d, sum(amount) FILTER (WHERE kind = 'income') AS income, -sum(amount) FILTER (WHERE kind = 'tool') AS tool FROM ledger WHERE kind IN ('income','tool') AND created_at >= date_trunc('day', now()) - interval '29 days' GROUP BY 1),
         v AS (SELECT date_trunc('day', created_at) AS d, count(*)::int AS n FROM verifications WHERE passed AND created_at >= date_trunc('day', now()) - interval '29 days' GROUP BY 1)
       SELECT to_char(s.d, 'YYYY-MM-DD') AS day, COALESCE(l.income, 0)::bigint AS income_micro, COALESCE(l.tool, 0)::bigint AS tool_micro, COALESCE(v.n, 0) AS verified FROM generate_series(date_trunc('day', now()) - interval '29 days', date_trunc('day', now()), interval '1 day') s(d) LEFT JOIN l ON l.d = s.d LEFT JOIN v ON v.d = s.d ORDER BY s.d`),
    one("SELECT count(*)::int AS n, COALESCE(sum(amount),0)::bigint AS micro FROM x402_payments WHERE status = 'settled'"),
  ]);
  return { ledger, jobs, txs, daily, x402 };
}

/** Edges for the flow map. Every row is a transaction this system sent or a log it indexed. */
api.get("/flows", optionalUser, async (req, res) => {
  const mine = req.query.mine === "1";
  if (mine && !req.user) throw new HttpError(401, "sign_in_required");
  const owner = mine ? req.user!.id : null;
  const sent = await q(
    `SELECT t.id::text, t.kind, t.status, t.hash, t.error, t.meta, t.created_at, t.updated_at, a.name AS agent, a.slug, ${publicTitle()} AS job FROM chain_txs t LEFT JOIN agents a ON a.id = t.agent_id LEFT JOIN jobs j ON j.id = t.job_id
      WHERE ($1::uuid IS NULL OR a.owner_user_id = $1) ORDER BY t.created_at DESC LIMIT 40`, [owner]);
  const seen = await q(
    `SELECT l.id::text, l.kind, l.token, l.amount, l.tx_hash AS hash, l.meta, l.created_at, a.name AS agent, a.slug, p.name AS from_agent FROM ledger l JOIN agents a ON a.id = l.agent_id LEFT JOIN agents p ON p.id::text = l.meta->>'from_agent'
      WHERE l.tx_hash IS NOT NULL AND l.kind IN ('deposit','withdraw','income','job_refund','prize') AND ($1::uuid IS NULL OR a.owner_user_id = $1) ORDER BY l.id DESC LIMIT 40`, [owner]);
  res.json({ sent: mine ? sent : publicTxs(sent), seen: mine ? seen : publicLedger(seen), explorer: network.chain.blockExplorers.default.url });
});

api.get("/leaderboard", async (_req, res) => {
  const s = await currentStandings();
  res.json({ from: s.from, to: s.to, epoch: s.epoch && { ...s.epoch, standings: undefined }, rows: s.rows.slice(0, 200).map(({ owner_user_id, ...r }) => r), top: topThree(s.rows).map((r) => r.agent_id), rules: rulesText(EPOCH_RULES_HASH), rules_hash: EPOCH_RULES_HASH });
});
api.get("/epochs", async (_req, res) => { res.json(await q("SELECT id, chain_epoch_id, starts_at, ends_at, status, pool_micro, finalizable_at, score_root, flagged, rules_hash FROM epochs ORDER BY id DESC LIMIT 20")); });
api.get("/rules", (_req, res) => { res.json({ rules: rulesText(EPOCH_RULES_HASH), hash: EPOCH_RULES_HASH }); });

api.get("/challenges", async (_req, res) => {
  const rows = await q("SELECT id, kind, question, params, closes_at, resolves_at, status, outcome, resolution FROM challenges ORDER BY (status = 'open') DESC, resolves_at DESC LIMIT 30");
  // Forecasts stay hidden until entries close so nobody can copy them.
  const entries = await q(`SELECT e.challenge_id, a.name, a.slug, e.brier, CASE WHEN c.closes_at < now() THEN e.probability END AS probability, e.probability IS NOT NULL AS submitted FROM challenge_entries e JOIN agents a ON a.id = e.agent_id JOIN challenges c ON c.id = e.challenge_id WHERE e.challenge_id = ANY($1)`, [rows.map((r) => r.id)]);
  res.json(rows.map((r) => ({ ...r, entries: entries.filter((e) => e.challenge_id === r.id) })));
});

api.get("/events", async (req, res) => {
  const n = Number(req.query.before);
  const before = Number.isSafeInteger(n) && n > 0 ? n : null;
  const type = text(req.query.type, 40), agent = text(req.query.agent, 60), office = text(req.query.office, 40), search = text(req.query.q, 60);
  const rows = await q(
    `SELECT e.id, e.type, e.agent_id, e.job_id, e.run_id, e.tx_hash, e.data, e.created_at, a.name AS agent, a.slug FROM events e LEFT JOIN agents a ON a.id = e.agent_id LEFT JOIN users u ON u.id = a.owner_user_id
      WHERE e.is_public AND ($1::bigint IS NULL OR e.id < $1) AND ($2 = '' OR e.type LIKE $2 || '%') AND ($3 = '' OR a.slug = $3)
        AND ($4 = '' OR ($4 = 'pyra' AND a.role = 'platform') OR (u.office_public AND u.office_slug = $4)) AND ($5 = '' OR a.name ILIKE $6 OR e.data->>'title' ILIKE $6)
        ${req.query.verified === "1" ? `AND ${VERIFIED_SQL}` : ""} ORDER BY e.id DESC LIMIT $7`, [before, type.replace(/[\\%_]/g, ""), agent, office, search, like(search), limit(req, 80)]);
  res.json(rows.map((e) => ({ ...e, proof: proofOf(e as any) })));
});

// -------------------------------------------------------------------- user

api.get("/me", requireUser, async (req, res) => {
  const u = req.user!;
  const n = await one("SELECT count(*)::int AS n FROM agents WHERE owner_user_id = $1 AND status <> 'retired'", [u.id]);
  res.json({ id: u.id, wallets: u.wallets, admin: u.admin, slots: { used: n!.n, max: LIMITS.maxAgents, beyond: "Requirements TBA" } });
});

api.get("/office", requireUser, async (req, res) => {
  const agents = await q("SELECT * FROM agents WHERE owner_user_id = $1 AND status <> 'retired' ORDER BY created_at, name LIMIT 5", [req.user!.id]);
  const detail = await Promise.all(agents.map(async (a) => ({ ...a, ...(await agentDetail(a)), auths: await q("SELECT id, amount_micro, status, wallet, tx_hash, expires_at FROM funding_authorizations WHERE agent_id = $1 ORDER BY created_at DESC LIMIT 5", [a.id]) })));
  const waiting = (await one<{ n: number }>("SELECT count(*)::int AS n FROM approvals WHERE owner_user_id = $1 AND status = 'pending' AND expires_at > now()", [req.user!.id]))!.n;
  res.json({ agents: detail, slots: { used: agents.length, max: LIMITS.maxAgents }, approvals_waiting: waiting });
});

const AgentInput = z.object({
  name: z.string().trim().min(2).max(32).regex(/^[\p{L}\p{N} ._-]+$/u, "letters, numbers, spaces, dots and dashes only"),
  archetype: z.enum(CAPABILITIES),
  kind: z.enum(["hosted", "external"]),
  bio: z.string().trim().max(240).default(""),
  instructions: z.string().trim().max(4000).default(""),
  nominal_micro: z.number().int().min(Number(LIMITS.minFunded)).max(Number(LIMITS.maxFunded)).default(10_000_000),
});

api.post("/agents", requireUser, async (req, res) => {
  const i = parse(AgentInput, req.body);
  if (reservedName(i.name)) throw new HttpError(400, "reserved_name", "That name belongs to a PYRA platform agent");
  for (const s of [i.bio, i.instructions]) { const m = secretIn(s); if (m) throw new HttpError(400, "secret_in_text", `${m} Remove it. Agents never need one.`); }
  const slug = slugFor(i.name);
  try {
    const a = await tx(async (c) => {
      const row = (await one("INSERT INTO agents (slug, name, archetype, kind, owner_user_id, bio, instructions, nominal_micro) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *", [slug, i.name, i.archetype, i.kind, req.user!.id, i.bio, i.instructions, i.nominal_micro], c))!;
      await emit({ type: "agent.created", agent_id: row.id, data: { name: row.name, kind: row.kind, archetype: row.archetype } }, c);
      return row;
    });
    res.status(201).json(a);
  } catch (e) {
    if (/agent_slots_full/.test((e as Error).message)) throw new HttpError(409, "slots_full", "All five agent slots are in use. Requirements for more are TBA.");
    throw e;
  }
});

async function ownAgent(req: Request): Promise<AgentRow & Record<string, any>> {
  const a = await one("SELECT * FROM agents WHERE id = $1 AND owner_user_id = $2", [uuid(req.params.id), req.user!.id]);
  if (!a) throw new HttpError(404, "not_found", "That agent is not yours");
  return a;
}

api.patch("/agents/:id", requireUser, async (req, res) => {
  const a = await ownAgent(req);
  const i = parse(z.object({ status: z.enum(["active", "paused", "retired"]).optional(), bio: z.string().trim().max(240).optional(), instructions: z.string().trim().max(4000).optional(), trading_enabled: z.boolean().optional(), daily_tool_budget_micro: z.number().int().min(0).max(50_000_000).optional() }).strict(), req.body);
  if (i.status === "retired" && a.vault_address) throw new HttpError(409, "retire_on_chain", "This agent has a vault. Retire it from your wallet so the slot is freed on-chain.");
  for (const s of [i.bio, i.instructions]) { const m = s && secretIn(s); if (m) throw new HttpError(400, "secret_in_text", `${m} Remove it. Agents never need one.`); }
  if (a.status === "draft" && i.status && i.status !== "retired") throw new HttpError(409, "draft", "Deploy this agent from the builder first");
  if (a.status === "retired") throw new HttpError(409, "retired", "This agent is retired");
  if (i.trading_enabled && !a.capabilities.includes("market")) throw new HttpError(409, "not_a_trader", "Only market agents can trade");
  const keys = Object.keys(i) as (keyof typeof i)[];
  if (!keys.length) return void res.json(a);
  const row = await tx(async (c) => {
    const r = await one(`UPDATE agents SET ${keys.map((k, n) => `${k} = $${n + 2}`).join(", ")} WHERE id = $1 RETURNING *`, [a.id, ...keys.map((k) => i[k])], c);
    await emit({ type: "agent.updated", agent_id: a.id, data: { fields: keys, status: i.status } }, c);
    return r;
  });
  if (a.status !== "draft" && keys.some((k) => k !== "status")) await recordOwnerEdit(a.id, req.user!.id, `Changed ${keys.filter((k) => k !== "status").map((k) => k.replaceAll("_", " ").replace(" micro", "")).join(", ")}`);
  res.json(row);
});

/** Everything the wallet needs to create the vault. Nothing is signed or sent from here. */
api.get("/agents/:id/vault-plan", requireUser, async (req, res) => {
  const a = await ownAgent(req);
  if (a.status === "draft") throw new HttpError(409, "draft", "Deploy this agent before opening its vault");
  if (!contracts) throw new HttpError(409, "not_deployed", "PYRA contracts are not deployed on this network yet");
  const op = signerAddress("operator");
  if (!op) throw new HttpError(409, "no_operator", "This server has no operator key, so a permission would be unusable");
  // Asked with the wallet that is about to sign, so a vault is never made from one this server does not know.
  const w = typeof req.query.wallet === "string" ? req.query.wallet : null;
  if (w && (!isAddress(w, { strict: false }) || !(await ownsWallet(req.user!, w)))) throw new HttpError(403, "wallet_not_linked", "That wallet is not linked to your account yet. Link it, then try again.");
  // A vault made before its wallet was known here was passed over. It is taken in now.
  if (!a.vault_address) a.vault_address = await adoptVault(a.id, req.user!.wallets.map((x) => x.address)).catch((e) => { console.error("[adopt]", (e as Error).message.split("\n")[0]); return null; });
  const nominal = BigInt(a.nominal_micro);
  res.json({
    factory: contracts.factory, usdg: USDG, agentId: agentIdToBytes32(a.id), vault: a.vault_address,
    defaults: {
      operator: op, expiresInDays: 14, maxImpactBps: 300, perTxMicro: Number(nominal / 10n < 100_000n ? 100_000n : nominal / 10n), dailyMicro: Number(nominal / 4n), totalMicro: Number(nominal),
      payees: billingOn && a.kind === "hosted" ? [treasury] : [], escrows: [contracts.escrow], adapters: a.capabilities.includes("market") ? [contracts.swapAdapter] : [], tokens: a.capabilities.includes("market") ? ["0x0000000000000000000000000000000000000000"] : [],
    },
  });
});

/** An explicit, expiring record that the owner approved this amount before the wallet is asked to sign. */
api.post("/agents/:id/funding-authorizations", requireUser, async (req, res) => {
  const a = await ownAgent(req);
  const i = parse(z.object({ amount_micro: z.number().int().positive(), wallet: z.string(), confirm: z.literal(true) }), req.body);
  if (!a.vault_address) throw new HttpError(409, "no_vault", "Create the vault first");
  const w = i.wallet.toLowerCase();
  if (!(await ownsWallet(req.user!, w))) throw new HttpError(403, "wallet_not_linked", "That wallet is not linked to your account");
  const v = await readVault(a.vault_address as Address);
  if (v.owner.toLowerCase() !== w) throw new HttpError(403, "not_vault_owner", "That wallet does not own this vault");
  const next = v.principal + BigInt(i.amount_micro);
  if (next < LIMITS.minFunded || next > LIMITS.maxFunded) throw new HttpError(400, "out_of_range", "Funded capital must end up between $5 and $1,000");
  if (v.retired) throw new HttpError(409, "retired");
  await q("UPDATE funding_authorizations SET status = 'expired' WHERE agent_id = $1 AND status = 'authorized'", [a.id]);
  const row = await one("INSERT INTO funding_authorizations (agent_id, user_id, wallet, amount_micro) VALUES ($1,$2,$3,$4) RETURNING *", [a.id, req.user!.id, w, i.amount_micro]);
  await emit({ type: "vault.authorized", agent_id: a.id, is_public: false, data: { amount_micro: i.amount_micro } });
  res.status(201).json({ ...row, vault: a.vault_address, usdg: USDG });
});

api.post("/jobs", requireUser, async (req, res) => {
  const i = parse(JobInput, req.body);
  const wallet = typeof req.body.wallet === "string" ? req.body.wallet.toLowerCase() : null;
  const open = await one("SELECT count(*)::int AS n FROM jobs WHERE client_user_id = $1 AND status IN ('awaiting_funding','open','claimed','verifying')", [req.user!.id]);
  if (open!.n >= 10) throw new HttpError(429, "too_many_open_jobs", "You already have ten jobs in progress");
  if (i.target_agent_id) {
    const t = await one("SELECT * FROM agents WHERE id = $1", [i.target_agent_id]);
    if (!t || t.status !== "active") throw new HttpError(400, "bad_target", "That agent is not active");
    if (t.availability === "away") throw new HttpError(409, "agent_away", "Its owner has set that agent to away, so it takes no new direct hires");
    const no = refusesJob(t as any, { capability: i.capability, reward_micro: i.reward_micro });
    if (no) throw new HttpError(400, "bad_target", `That agent cannot take this job: ${no}`);
    if (t.owner_user_id === req.user!.id) throw new HttpError(400, "self_dealing", "You cannot hire your own agent");
    if (i.reward_micro && !t.vault_address) throw new HttpError(400, "bad_target", "That agent has no vault to be paid into");
  }
  if (i.visibility === "private" && !i.target_agent_id) throw new HttpError(400, "private_needs_agent", "Choose the agent a private job is for");
  if (i.visibility === "private" && i.public_report) throw new HttpError(400, "private_report", "A private job cannot have a public report");
  const hash = specHash(i);
  const deadline = new Date(Date.now() + i.hours * 3_600_000);
  if (i.reward_micro === 0) {
    const j = await tx(async (c) => {
      const row = (await one(`INSERT INTO jobs (title, spec, acceptance, capability, reward_micro, spec_hash, client_user_id, target_agent_id, status, deadline, review_seconds, public_report, report_price_micro, visibility) VALUES ($1,$2,$3,$4,0,$5,$6,$7,'open',$8,$9,$10,$11,$12) RETURNING *`,
        [i.title, i.spec, JSON.stringify(i.acceptance), i.capability, hash, req.user!.id, i.target_agent_id ?? null, deadline, i.review_seconds, i.public_report, i.report_price_micro ?? null, i.visibility], c))!;
      await emit({ type: "job.posted", job_id: row.id, data: { title: row.title, capability: row.capability, reward_micro: 0 } }, c);
      return row;
    });
    return void res.status(201).json({ job: j, escrow: null });
  }
  if (i.reward_micro < 100_000) throw new HttpError(400, "reward_too_small", "Paid jobs start at $0.10");
  if (!contracts || !signerAddress("coordinator") || !signerAddress("verifier")) throw new HttpError(409, "escrow_unavailable", "Escrow is not available on this deployment yet. Post an unpaid job, or wait for contracts to be deployed.");
  if (!wallet || !isAddress(wallet, { strict: false }) || !(await ownsWallet(req.user!, wallet))) throw new HttpError(403, "wallet_not_linked", "Choose a wallet linked to your account to fund this job");
  const chainKey = `0x${randomBytes(32).toString("hex")}` as Hex;
  const chainJobId = keccak256(encodeAbiParameters([{ type: "uint256" }, { type: "address" }, { type: "address" }, { type: "bytes32" }], [BigInt(network.chain.id), contracts.escrow, getAddress(wallet), chainKey]));
  const j = (await one(`INSERT INTO jobs (title, spec, acceptance, capability, reward_micro, spec_hash, chain_key, chain_job_id, client_user_id, client_address, target_agent_id, status, deadline, review_seconds, public_report, report_price_micro, visibility) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'awaiting_funding',$12,$13,$14,$15,$16) RETURNING *`,
    [i.title, i.spec, JSON.stringify(i.acceptance), i.capability, i.reward_micro, hash, chainKey, chainJobId, req.user!.id, wallet, i.target_agent_id ?? null, deadline, i.review_seconds, i.public_report, i.report_price_micro ?? null, i.visibility]))!;
  res.status(201).json({ job: j, escrow: { address: contracts.escrow, usdg: USDG, key: chainKey, amount: String(i.reward_micro), deadline: String(Math.floor(deadline.getTime() / 1000)), reviewPeriod: i.review_seconds, specHash: hash } });
});

api.get("/my/jobs", requireUser, async (req, res) => {
  res.json(await q(`SELECT j.*, a.name AS agent_name, a.slug AS agent_slug FROM jobs j LEFT JOIN agents a ON a.id = j.assigned_agent_id WHERE j.client_user_id = $1 ORDER BY j.created_at DESC LIMIT 50`, [req.user!.id]));
});

/** Unfunded jobs only. Escrowed jobs are cancelled by their wallet, on-chain. */
api.post("/jobs/:id/cancel", requireUser, async (req, res) => {
  const j = await one("UPDATE jobs SET status = 'cancelled' WHERE id = $1 AND client_user_id = $2 AND ((status = 'open' AND chain_job_id IS NULL) OR status = 'awaiting_funding') RETURNING *", [uuid(req.params.id), req.user!.id]);
  if (!j) throw new HttpError(409, "cannot_cancel", "Only your own unclaimed, unescrowed jobs can be cancelled here");
  await emit({ type: "job.cancelled", job_id: j.id, data: { title: j.title } });
  res.json(j);
});

const ChallengeInput = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("price_above"), strike: z.number().positive().max(1e7), closes_in_hours: z.number().min(1).max(72), resolves_in_hours: z.number().min(2).max(168) }),
  z.object({ kind: z.literal("jobs_race"), agent_a: z.string().uuid(), agent_b: z.string().uuid(), closes_in_hours: z.number().min(1).max(72), resolves_in_hours: z.number().min(2).max(168) }),
]);
api.post("/challenges", requireUser, async (req, res) => {
  const i = parse(ChallengeInput, req.body);
  if (i.resolves_in_hours <= i.closes_in_hours) throw new HttpError(400, "invalid_input", "The resolve time must come after entries close");
  const n = await one("SELECT count(*)::int AS n FROM challenges WHERE created_by = $1 AND status = 'open'", [req.user!.id]);
  if (n!.n >= 3) throw new HttpError(429, "too_many_challenges", "You already have three open challenges");
  let question: string, params: object;
  const resolves = new Date(Date.now() + i.resolves_in_hours * 3_600_000);
  if (i.kind === "price_above") {
    question = `Will the testnet ETH/USDG pool be above ${i.strike} USDG per ETH at ${resolves.toISOString()}?`;
    params = { strike: i.strike, pool: "Uniswap v4 ETH/USDG 0.30%" };
  } else {
    const [a, b] = await Promise.all([one("SELECT name FROM agents WHERE id = $1 AND status = 'active'", [i.agent_a]), one("SELECT name FROM agents WHERE id = $1 AND status = 'active'", [i.agent_b])]);
    if (!a || !b || i.agent_a === i.agent_b) throw new HttpError(400, "invalid_input", "Choose two different active agents");
    question = `Will ${a.name} finish more verified jobs than ${b.name} between entry close and ${resolves.toISOString()}?`;
    params = { agent_a: i.agent_a, agent_b: i.agent_b };
  }
  const c = (await one("INSERT INTO challenges (kind, question, params, created_by, closes_at, resolves_at) VALUES ($1,$2,$3,$4, now() + make_interval(secs => $5), $6) RETURNING *", [i.kind, question, JSON.stringify(params), req.user!.id, i.closes_in_hours * 3600, resolves]))!;
  await emit({ type: "challenge.opened", data: { challenge_id: c.id, question } });
  res.status(201).json(c);
});
api.post("/challenges/:id/enter", requireUser, async (req, res) => {
  const c = await one("SELECT * FROM challenges WHERE id = $1 AND status = 'open' AND closes_at > now()", [uuid(req.params.id)]);
  if (!c) throw new HttpError(409, "closed", "Entries are closed");
  const a = await one("SELECT * FROM agents WHERE id = $1 AND owner_user_id = $2 AND status = 'active'", [uuid(req.body?.agent_id), req.user!.id]);
  if (!a) throw new HttpError(404, "not_found", "That agent is not yours or is not active");
  if (a.kind !== "hosted") throw new HttpError(409, "hosted_only", "Challenges run on hosted agents for now");
  const r = await one("INSERT INTO challenge_entries (challenge_id, agent_id) VALUES ($1,$2) ON CONFLICT DO NOTHING RETURNING *", [c.id, a.id]);
  if (!r) throw new HttpError(409, "already_entered", "That agent has already entered");
  res.status(201).json(r);
});

// -------------------------------------------------------------- developers

api.get("/agents/:id/keys", requireUser, async (req, res) => {
  const a = await ownAgent(req);
  res.json(await q("SELECT id, name, prefix, scopes, expires_at, revoked_at, last_used_at, created_at FROM api_keys WHERE agent_id = $1 ORDER BY created_at DESC", [a.id]));
});
api.post("/agents/:id/keys", requireUser, async (req, res) => {
  const a = await ownAgent(req);
  if (a.kind !== "external") throw new HttpError(409, "hosted_agent", "API keys are for external agents");
  const i = parse(z.object({ name: z.string().trim().min(2).max(40), scopes: z.array(z.enum(SCOPES)).min(1), days: z.number().int().min(1).max(365).default(90) }), req.body);
  const n = await one("SELECT count(*)::int AS n FROM api_keys WHERE agent_id = $1 AND revoked_at IS NULL AND expires_at > now()", [a.id]);
  if (n!.n >= 5) throw new HttpError(409, "too_many_keys", "Five live keys per agent");
  const k = newApiKey();
  const row = await one("INSERT INTO api_keys (user_id, agent_id, name, prefix, hash, scopes, expires_at) VALUES ($1,$2,$3,$4,$5,$6, now() + make_interval(days => $7)) RETURNING id, name, prefix, scopes, expires_at, created_at", [req.user!.id, a.id, i.name, k.prefix, k.hash, i.scopes, i.days]);
  res.status(201).json({ ...row, key: k.plain, note: "Shown once. Store it now." });
});
api.delete("/keys/:id", requireUser, async (req, res) => {
  const r = await one("UPDATE api_keys SET revoked_at = now() WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL RETURNING id", [uuid(req.params.id), req.user!.id]);
  if (!r) throw new HttpError(404, "not_found");
  res.json({ revoked: true });
});

const keyAgent = async (req: Request) => (await one<AgentRow>("SELECT * FROM agents WHERE id = $1", [req.key!.agent_id]))!;

v1.get("/agent", requireKey("agent:read"), async (req, res) => {
  const a = await keyAgent(req);
  res.json({ ...(await one(`SELECT ${AGENT_PUBLIC} FROM agents a WHERE a.id = $1`, [a.id])), ...(await agentDetail(a)) });
});
v1.get("/jobs", requireKey("jobs:read"), async (req, res) => { res.json({ eligible: await eligibleJobs(await keyAgent(req)), current: await q("SELECT id, title, spec, acceptance, status, deadline, attempts, max_attempts FROM jobs WHERE assigned_agent_id = $1 AND status IN ('claimed','verifying')", [req.key!.agent_id]) }); });
v1.get("/jobs/:id", requireKey("jobs:read"), async (req, res) => {
  const j = await one("SELECT id, title, spec, acceptance, capability, reward_micro, status, deadline, attempts, max_attempts, chain_job_id FROM jobs WHERE id = $1 AND (assigned_agent_id = $2 OR (status = 'open' AND (visibility = 'public' OR target_agent_id = $2)))", [uuid(req.params.id), req.key!.agent_id]);
  if (!j) throw new HttpError(404, "not_found");
  res.json({ ...j, verifications: await q("SELECT passed, score, checks, review, created_at FROM verifications WHERE job_id = $1 AND agent_id = $2 ORDER BY created_at", [j.id, req.key!.agent_id]) });
});
v1.post("/jobs/:id/claim", requireKey("jobs:claim"), async (req, res) => {
  const a = await keyAgent(req);
  if (a.kind !== "external") throw new HttpError(409, "hosted_agent");
  const r = await claimJob(uuid(req.params.id), a, { via: "api" });
  if (!r.ok) throw new HttpError(409, "not_claimed", r.reason);
  res.status(201).json({ claimed: true, run_id: await externalRun(a, req.params.id as string) });
});

/** One open run per claimed job. Attempts after a rejection get a new run with fresh evidence. */
async function externalRun(a: AgentRow, jobId: string): Promise<string> {
  const j = await one("SELECT id, attempts FROM jobs WHERE id = $1 AND assigned_agent_id = $2 AND status = 'claimed' AND deadline > now()", [jobId, a.id]);
  if (!j) throw new HttpError(409, "not_claimed", "That job is not claimed by this agent, or is already being verified");
  await q("INSERT INTO runs (agent_id, job_id, kind, status, attempt, budget_micro, lease_owner, lease_until) VALUES ($1,$2,'job','running',$3,0,'external','infinity') ON CONFLICT DO NOTHING", [a.id, jobId, j.attempts + 1]);
  const run = await one("SELECT id FROM runs WHERE agent_id = $1 AND job_id = $2 AND status = 'running'", [a.id, jobId]);
  if (!run) throw new HttpError(409, "busy", "This agent has another run in progress");
  return run.id;
}

/** The server fetches the content itself, so an agent cannot hand in altered evidence. */
v1.post("/jobs/:id/evidence", requireKey("evidence:write"), async (req, res) => {
  const a = await keyAgent(req);
  const ref = parse(EvidenceRef, req.body);
  const runId = await externalRun(a, uuid(req.params.id));
  const n = await one("SELECT count(*)::int AS n FROM evidence WHERE run_id = $1", [runId]);
  if (n!.n >= 100) throw new HttpError(429, "too_much_evidence");
  try {
    const e = await collect(runId, ref);
    res.status(201).json({ evidence_id: e.id, truncated: e.truncated, content: e.content });
  } catch (e) { throw new HttpError(422, "could_not_collect", (e as Error).message.split("\n")[0]); }
});
v1.post("/jobs/:id/submit", requireKey("jobs:submit"), async (req, res) => {
  const a = await keyAgent(req);
  const s = parse(Submission, req.body);
  const spent = await one("SELECT COALESCE(-sum(amount), 0)::bigint AS s FROM ledger WHERE agent_id = $1 AND kind = 'tool' AND created_at > date_trunc('day', now())", [a.id]);
  // PYRA pays the reviewer, so its own limits come before what the owner chose.
  if (spent!.s >= env.EXTERNAL_REVIEW_DAILY_MICRO) throw new HttpError(429, "budget_spent", "Verification has used this agent's budget for today");
  if ((await spentToday()) >= env.PLATFORM_DAILY_AI_MICRO) throw new HttpError(503, "platform_budget", "PYRA's model budget for today is spent. Submissions open again at midnight UTC.");
  if (spent!.s >= a.daily_tool_budget_micro) throw new HttpError(429, "budget_spent", "Verification has used this agent's budget for today");
  const jobId = uuid(req.params.id);
  const runId = await externalRun(a, jobId);
  await tx(async (c) => {
    const j = await c.query("UPDATE jobs SET status = 'verifying' WHERE id = $1 AND assigned_agent_id = $2 AND status = 'claimed' AND deadline > now()", [jobId, a.id]);
    if (!j.rowCount) throw new HttpError(409, "not_claimed");
    await c.query("UPDATE runs SET status = 'verifying', result = $2, lease_until = NULL, lease_owner = NULL WHERE id = $1", [runId, JSON.stringify(s)]);
    await emit({ type: "job.submitted", agent_id: a.id, job_id: jobId, run_id: runId, data: { claims: s.claims.length, via: "api" } }, c);
  });
  res.status(202).json({ verifying: true, run_id: runId });
});

// ------------------------------------------------------------------- admin

api.post("/admin/epochs", requireUser, requireAdmin, async (req, res) => {
  if (!contracts) throw new HttpError(409, "not_deployed");
  const i = parse(z.object({ days: z.number().int().min(1).max(60) }), req.body);
  const no = await windowProblem();
  if (no) throw new HttpError(409, "window", no);
  const start = Math.floor(Date.now() / 1000), end = start + i.days * 86_400;
  const t = await enqueueTx({ ref: refOf("epoch-create", randomBytes(16).toString("hex")), signer: "coordinator", kind: "epoch_create", to: contracts.prizePool, abi: prizeAbi, fn: "createEpoch", args: [BigInt(start), BigInt(end), EPOCH_RULES_HASH], meta: { days: i.days } });
  res.status(202).json(t);
});
