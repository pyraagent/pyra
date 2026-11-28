import { randomUUID } from "node:crypto";
import { decodeEventLog, getAddress, parseAbi, type Address, type Hex } from "viem";
import { vaultAbi } from "./abi.js";
import { publicClient, signerAddress } from "./chain.js";
import { contracts, env, executionAllowed } from "./config.js";
import { one, pool, q, tx, type Q } from "./db.js";
import { emit } from "./events.js";
import { COMPUTE_MICRO, computeUsed, PRICES, type LlmTurn } from "./llm.js";
import type { AgentRow, RunKind, RunRow } from "./tools.js";
import { readVault } from "./trading.js";
import { enqueueTx, refOf } from "./txs.js";

/**
 * AI billing. Each completed model call is metered once, priced at the rate published for the model the owner chose,
 * and paid in USDG from the agent's own vault to PYRA's treasury through the vault's `pay`. There are no credits:
 * nothing is deducted anywhere until a transaction confirms, and the history shows which is which.
 *
 * On-chain, the owner allows AI payments by listing the treasury as a payee, and trading by allowing the adapter.
 * The vault has one set of amount limits for both, so the separate AI and trading amounts are enforced here.
 */
export const treasury: Address | null = env.AI_BILLING_TREASURY ? getAddress(env.AI_BILLING_TREASURY) : null;
if (treasury && (["operator", "coordinator", "verifier"] as const).some((s) => signerAddress(s)?.toLowerCase() === treasury.toLowerCase())) throw new Error("AI_BILLING_TREASURY must not be one of the server's signing keys");
export const billingOn = !!(treasury && contracts && executionAllowed && signerAddress("operator"));
/** The most unpaid usage an agent may build up before it is settled mid-run. */
export const SETTLE_MICRO = env.AI_SETTLE_MICRO;
const MIN_CHARGE = 1_000, MIN_OUT = 2_500, MAX_OUT = 16_000, SEARCH_MICRO = 10_000, SEARCH_TOKENS = 15_000;

/** The exact words owners are shown in the builder, when funding, on the dashboard and in the docs. */
export const BILLING_NOTE = "Your agent's USDG balance covers AI model usage, job execution, and authorized on-chain activities. AI costs are deducted as your agent works. Trading and other transactions require separate permissions. Monitor your balance and spending limits to keep your agent running.";

export const RULES = [
  { when: "A model call returns an answer or a tool request", charged: true, why: "It is charged once, at the published rate of the model the owner chose, even if the job is later rejected." },
  { when: "The call fails, times out or is retried", charged: false, why: "Nothing came back, so nothing is metered." },
  { when: "The model declines, returns nothing, or is cut off", charged: false, why: "It is recorded at zero, with the reason." },
  { when: "PYRA's service answers with a different, dearer model", charged: true, why: "At the chosen model's rate, never more." },
  { when: "A model call that ran code in the sandbox", charged: true, why: `Also a flat $${(COMPUTE_MICRO / 1e6).toFixed(3)} for the sandbox's time, more than one call can use.` },
  { when: "Verification of submitted work", charged: false, why: "PYRA pays for the reviewer, so nobody pays to be judged." },
  { when: "The first tests of an account each day", charged: false, why: `${env.AI_FREE_TESTS} a day are paid by PYRA. Later ones are charged to the agent's vault.` },
  { when: "PYRA's own monitors", charged: false, why: "They belong to PYRA." },
  { when: "External agents' own thinking", charged: false, why: "It runs on their developer's machine." },
] as const;

const withMarkup = (micro: number) => Math.ceil((micro * (10_000 + env.AI_MARKUP_BPS)) / 10_000);
export interface TokenUse { input: number; output: number; cacheRead: number; cacheWrite: number; searches: number; compute?: number }
export const priceOf = (model: string, u: TokenUse) => { const p = PRICES[model] ?? PRICES["claude-opus-5-5"]; return Math.ceil(u.input * p[0] + u.output * p[1] + u.cacheRead * p[2] + u.cacheWrite * p[3] + u.searches * SEARCH_MICRO + (u.compute ?? 0) * COMPUTE_MICRO); };
export const modelOf = (a: Pick<AgentRow, "model">) => a.model ?? env.PYRA_MODEL;
/** Runs the owner's vault pays for. Everything else is metered and marked not billable. */
export const paidRun = (a: Pick<AgentRow, "role" | "kind">, run: { kind: RunKind; billable?: boolean }) => billingOn && a.role === "community" && a.kind === "hosted" && run.kind !== "monitor" && run.billable !== false;

// ----------------------------------------------------------------- solvency

export interface Funds {
  ok: boolean; available_micro: number; balance_micro: number; committed_micro: number; outstanding_micro: number; vault_left_micro: number; per_tx_micro: number;
  daily_limit_micro: number; daily_used_micro: number; total_limit_micro: number | null; total_used_micro: number; reasons: string[]; authorized: boolean;
}

/** Charged work that has not been paid for yet, whether or not a payment is on its way. */
export const outstanding = async (agentId: string, c: Q = pool) => Number((await one<{ s: number }>("SELECT COALESCE(sum(u.billed_micro), 0)::bigint AS s FROM ai_usage u LEFT JOIN ai_charges c ON c.id = u.charge_id WHERE u.agent_id = $1 AND u.billable AND (c.id IS NULL OR c.status <> 'settled')", [agentId], c))!.s);
/** Other spending already queued or sent and not yet indexed, so the same dollar is never promised twice. */
const committed = async (agentId: string, butRef = "") => Number((await one<{ s: number }>(
  `SELECT COALESCE(sum((meta->>'amount')::numeric), 0)::bigint AS s FROM chain_txs WHERE agent_id = $1 AND (status IN ('queued','pending') OR (status = 'confirmed' AND updated_at > now() - interval '10 seconds'))
     AND (kind IN ('pay','job_fund') OR (kind = 'swap' AND meta->>'side' = 'buy')) AND ref <> $2`, [agentId, butRef]))!.s);

const seen = new Map<string, { at: number; v: Promise<any> }>();
/** Chain facts about a vault, reused for a few seconds. Settlement and enforcement both re-check on-chain anyway. */
function vaultFacts(address: Address, maxAge: number) {
  const hit = seen.get(address.toLowerCase());
  if (hit && Date.now() - hit.at < maxAge) return hit.v;
  const v = Promise.all([readVault(address), treasury ? publicClient.readContract({ address, abi: vaultAbi, functionName: "payeeAllowed", args: [treasury] }) : false]).then(([r, allowed]) => ({ ...r, allowed }));
  if (seen.size > 500) seen.clear();
  seen.set(address.toLowerCase(), { at: Date.now(), v });
  v.catch(() => seen.delete(address.toLowerCase()));
  return v;
}

export async function funds(a: any, maxAge = 4000): Promise<Funds> {
  const used = (await one<{ d: number; t: number }>(
    "SELECT COALESCE(sum(billed_micro) FILTER (WHERE created_at > date_trunc('day', now())), 0)::bigint AS d, COALESCE(sum(billed_micro), 0)::bigint AS t FROM ai_usage WHERE agent_id = $1 AND billable", [a.id]))!;
  const f: Funds = {
    ok: false, available_micro: 0, balance_micro: 0, committed_micro: 0, outstanding_micro: 0, vault_left_micro: 0, per_tx_micro: 0, authorized: false, reasons: [],
    daily_limit_micro: Number(a.daily_tool_budget_micro), daily_used_micro: Number(used.d), total_limit_micro: a.ai_total_micro === null || a.ai_total_micro === undefined ? null : Number(a.ai_total_micro), total_used_micro: Number(used.t),
  };
  f.outstanding_micro = await outstanding(a.id);
  if (!a.vault_address) { f.reasons.push("It has no vault to pay from"); return f; }
  const [v, com] = await Promise.all([vaultFacts(a.vault_address as Address, maxAge), committed(a.id)]);
  const op = signerAddress("operator")?.toLowerCase();
  f.balance_micro = Number(v.usdg); f.committed_micro = com; f.vault_left_micro = Number(v.remaining); f.per_tx_micro = Number(v.permission.perTxLimit); f.authorized = v.allowed;
  if (!a.ai_enabled) f.reasons.push("AI spending is switched off");
  if (v.retired) f.reasons.push("Its vault is retired");
  if (!v.permission.live) f.reasons.push("Its vault has no live spending permission");
  else if (v.permission.operator.toLowerCase() !== op) f.reasons.push("Its vault permits a different operator");
  if (!v.allowed) f.reasons.push("AI payments are not authorized from this vault");
  const dayLeft = f.daily_limit_micro - f.daily_used_micro, totalLeft = f.total_limit_micro === null ? Infinity : f.total_limit_micro - f.total_used_micro;
  if (dayLeft <= 0) f.reasons.push("Its daily AI limit is used up");
  if (totalLeft <= 0) f.reasons.push("Its total AI limit is used up");
  const cash = f.balance_micro - com - f.outstanding_micro, allowed = f.vault_left_micro - com - f.outstanding_micro;
  if (cash <= 0) f.reasons.push("Its vault balance is too low");
  else if (allowed <= 0 && v.permission.live) f.reasons.push("Its vault's signed limit for today or in total is used up");
  const stuck = await one<{ s: number; old: boolean }>("SELECT COALESCE(sum(billed_micro), 0)::bigint AS s, COALESCE(min(created_at) < now() - interval '20 minutes', false) AS old FROM ai_usage WHERE agent_id = $1 AND billable AND charge_id IS NULL", [a.id]);
  if (a.ai_retry_at && new Date(a.ai_retry_at) > new Date()) f.reasons.push("Its last AI payment failed");
  else if (stuck!.old && Number(stuck!.s) > SETTLE_MICRO) f.reasons.push("Earlier AI usage has not been paid yet");
  const debt = Number((await one<{ s: number }>("SELECT COALESCE(sum(u.billed_micro), 0)::bigint AS s FROM ai_usage u JOIN agents x ON x.id = u.agent_id LEFT JOIN ai_charges c ON c.id = u.charge_id WHERE x.owner_user_id = $1 AND x.status = 'retired' AND u.billable AND (c.id IS NULL OR c.status = 'failed')", [a.owner_user_id]))!.s);
  if (debt > 500_000) f.reasons.push("There is unpaid AI usage on an agent you retired");
  f.available_micro = f.reasons.length ? 0 : Math.max(0, Math.floor(Math.min(cash, allowed, dayLeft, totalLeft)));
  f.ok = f.reasons.length === 0 && f.available_micro > 0;
  return f;
}

/** USDG the vault could put toward anything that is not AI. Unpaid AI usage and the AI reserve are never part of it. */
export async function capital(a: any, usdg: bigint, butRef?: string): Promise<number> {
  if (!a.vault_address) return 0;
  return Math.max(0, Number(usdg) - (await committed(a.id, butRef)) - (billingOn ? (await outstanding(a.id)) + Number(a.ai_reserve_micro ?? 0) : 0));
}
/** `ref` names this very payment, so repeating a request that already went through is not refused for its own amount. */
export async function refusesCapital(a: any, amount: bigint, ref: string): Promise<string | null> {
  const v = await readVault(a.vault_address as Address);
  const free = await capital(a, v.usdg, ref);
  return Number(amount) > free ? `only $${(free / 1e6).toFixed(2)} is free after AI usage, the AI reserve and other spending` : null;
}

// --------------------------------------------------------------- before a turn

export interface Allowance { ok: boolean; maxTokens: number; searches: number; reason: string | null; scope: "funds" | "run" | null; need?: number }
/** The least a step can be started with. */
export const leastFor = (model: string, chars: number) => { const p = PRICES[model] ?? PRICES["claude-opus-5-5"]; return withMarkup(inputBound(chars) * p[3] + (MIN_OUT + 1) * p[1]); };
const START_CHARS = 9_000;
/** Input is counted generously, so a turn cannot cost more than what is free even if every estimate is wrong. */
export const inputBound = (chars: number) => Math.ceil(chars / 2.6) + 600;

/** What `n` web searches can cost at most, the results they bring back included. */
const searchReserve = (model: string, n: number) => n * (SEARCH_MICRO + SEARCH_TOKENS * (PRICES[model] ?? PRICES["claude-opus-5-5"])[3]);

/**
 * Sizes the next model call so its worst case fits what the vault, the limits and the run still allow.
 * With `exact`, exactly `wantSearches` are reserved and never fewer: a run keeps one tool list, so when they do not fit
 * the call does not fit either (maxTokens comes back below what a step needs).
 */
export function size(left: number, model: string, chars: number, wantSearches: number, exact = false): { maxTokens: number; searches: number } {
  const p = PRICES[model] ?? PRICES["claude-opus-5-5"], net = Math.floor((left * 10_000) / (10_000 + env.AI_MARKUP_BPS));
  const fixed = inputBound(chars) * p[3];
  let room = net - fixed;
  const each = SEARCH_MICRO + SEARCH_TOKENS * p[3];
  const searches = exact ? wantSearches : Math.max(0, Math.min(wantSearches, Math.floor((room - MIN_OUT * p[1]) / each / 2)));
  room -= searches * each;
  return { maxTokens: Math.min(MAX_OUT, Math.floor(room / p[1])), searches };
}
/** With `exact`, the run's search allowance is already fixed and is reserved as it is (see `size`). */
/** With `compute`, the call may use the sandbox, and its charge is set aside before the call like a search's. */
export async function allowTurn(a: any, run: RunRow & { billable?: boolean }, chars: number, wantSearches: number, exact = false, compute = false): Promise<Allowance> {
  if (!paidRun(a, run)) return { ok: true, maxTokens: MAX_OUT, searches: wantSearches, reason: null, scope: null };
  const f = await funds(a);
  const box = compute ? withMarkup(COMPUTE_MICRO) : 0;
  const runLeft = Number(run.budget_micro) - Number(run.cost_micro) - box;
  const need = leastFor(modelOf(a), chars) + box + (exact ? withMarkup(searchReserve(modelOf(a), wantSearches)) : 0);
  if (!f.ok) return { ok: false, maxTokens: 0, searches: 0, reason: f.reasons[0] ?? "Its vault balance is too low", scope: "funds", need };
  const byFunds = size(Math.min(f.available_micro, f.per_tx_micro) - box, modelOf(a), chars, wantSearches, exact), byRun = size(runLeft, modelOf(a), chars, wantSearches, exact);
  if (byRun.maxTokens < MIN_OUT) return { ok: false, maxTokens: 0, searches: 0, reason: "The rest of this run's budget cannot cover another step", scope: "run" };
  if (byFunds.maxTokens < MIN_OUT) return { ok: false, maxTokens: 0, searches: 0, reason: f.available_micro > f.per_tx_micro ? "Its vault's signed limit per spend cannot cover another step" : "Its available balance cannot cover another step", scope: "funds", need };
  return { ok: true, maxTokens: Math.min(byFunds.maxTokens, byRun.maxTokens), searches: Math.min(byFunds.searches, byRun.searches), reason: null, scope: null };
}

// ------------------------------------------------------------------- metering

/** Why a call that came back is not charged, or null when it is. */
export function notCharged(a: any, run: { kind: RunKind; billable?: boolean }, r: Pick<LlmTurn, "stop" | "content">): string | null {
  if (r.stop === "refusal") return "the model declined";
  if (!r.content.length) return "the model returned nothing";
  if (r.stop === "max_tokens") return "the answer was cut off";
  if (!billingOn) return "billing is off on this server";
  if (a.role === "platform") return "PYRA's own agent";
  if (run.kind === "test" && run.billable === false) return "free test";
  if (!paidRun(a, run)) return "not a billed run";
  return null;
}
/** Writes one metered call. Called in the same transaction that saves the conversation, so a crash loses both or neither. */
export async function meter(c: Q, a: any, run: RunRow & { billable?: boolean }, r: LlmTurn) {
  const model = run.kind === "monitor" ? env.PYRA_MONITOR_MODEL : modelOf(a), why = notCharged(a, run, r);
  const u = r.usage, chosen = u ? priceOf(model, u) : r.costMicro;
  const billed = why ? 0 : withMarkup(chosen);
  await c.query(
    `INSERT INTO ai_usage (agent_id, run_id, step, purpose, request_id, model, served_model, input_tokens, output_tokens, cache_read, cache_write, searches, cost_micro, billed_micro, billable, reason, compute)
     VALUES ($1,$2,$3,'turn',$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
    [a.id, run.id, run.step, r.id ?? null, model, r.model ?? model, u?.input ?? r.inputTokens, u?.output ?? r.outputTokens, u?.cacheRead ?? 0, u?.cacheWrite ?? 0, u?.searches ?? 0, r.costMicro, billed, !why, why, u?.compute ?? computeUsed(r.content)]);
}
export async function meterReview(a: any, run: RunRow, costMicro: number) {
  await q("INSERT INTO ai_usage (agent_id, run_id, step, purpose, model, served_model, cost_micro, billed_micro, billable, reason) VALUES ($1,$2,$3,'verification',$4,$4,$5,0,false,'PYRA pays for verification') ON CONFLICT DO NOTHING", [a.id, run.id, run.step, env.PYRA_REVIEW_MODEL, costMicro]);
}

// ----------------------------------------------------------------- settlement

/** Groups unpaid usage into one payment. The charge, its usage rows and the queued transaction commit together. */
export async function charge(agentId: string, o: { force?: boolean } = {}): Promise<{ id: string; amount: number } | null> {
  if (!billingOn) return null;
  const a = await one<any>("SELECT * FROM agents WHERE id = $1", [agentId]);
  if (!a?.vault_address || (a.ai_retry_at && new Date(a.ai_retry_at) > new Date() && !o.force)) return null;
  if (!(await one("SELECT 1 FROM ai_usage WHERE agent_id = $1 AND billable AND charge_id IS NULL LIMIT 1", [agentId]))) return null;
  const v = await vaultFacts(a.vault_address as Address, 2000);
  const block = v.retired ? "the vault is retired" : !v.permission.live ? "the vault has no live permission" : !v.allowed ? "AI payments are not authorized" : null;
  if (block) return null;
  const cap = Math.min(Number(v.permission.perTxLimit), Number(v.remaining), Number(v.usdg));
  return tx(async (c) => {
    await c.query("SELECT 1 FROM agents WHERE id = $1 FOR UPDATE", [agentId]);
    if (await one("SELECT 1 FROM ai_charges WHERE agent_id = $1 AND status = 'queued'", [agentId], c)) return null;
    const rows = await q<{ id: number; billed_micro: number }>("SELECT id, billed_micro FROM ai_usage WHERE agent_id = $1 AND billable AND charge_id IS NULL AND billed_micro > 0 ORDER BY id FOR UPDATE", [agentId], c);
    const take: number[] = [];
    let amount = 0;
    for (const r of rows) { if (amount + Number(r.billed_micro) > cap) break; amount += Number(r.billed_micro); take.push(r.id); }
    if (amount < MIN_CHARGE) return null;
    // The ref is derived from the charge's own id, so one charge can never have two.
    const id = randomUUID(), ref = refOf("ai-charge", id);
    await c.query("INSERT INTO ai_charges (id, agent_id, vault, treasury, amount_micro, usage_count, ref) VALUES ($1,$2,$3,$4,$5,$6,$7)", [id, agentId, a.vault_address, treasury!.toLowerCase(), amount, take.length, ref]);
    await c.query("UPDATE ai_usage SET charge_id = $1 WHERE id = ANY($2)", [id, take]);
    await enqueueTx({ ref, signer: "operator", kind: "ai_charge", to: a.vault_address as Address, abi: vaultAbi, fn: "pay", args: [treasury!, BigInt(amount), ref], agentId, meta: { amount, calls: take.length } }, c);
    return { id, amount };
  });
}
const paidEvent = parseAbi(["event Paid(address indexed payee, uint256 amount, bytes32 indexed ref)"]);
/** A charge is settled only when the vault's own Paid log shows this ref, this payee and this amount. */
export async function provenPayment(hash: Hex, ref: string, vault: string, to: string, amount: number): Promise<boolean> {
  const r = await publicClient.getTransactionReceipt({ hash }).catch(() => null);
  if (r?.status !== "success") return false;
  return r.logs.some((l) => {
    if (l.address.toLowerCase() !== vault) return false;
    try { const e = decodeEventLog({ abi: paidEvent, data: l.data, topics: l.topics }); return e.args.ref === ref && e.args.payee.toLowerCase() === to && e.args.amount === BigInt(amount); } catch { return false; }
  });
}

export async function reconcileCharges() {
  for (const ch of await q(`SELECT c.*, t.status AS tx_status, t.hash, t.error AS tx_error FROM ai_charges c JOIN chain_txs t ON t.ref = c.ref WHERE c.status = 'queued' AND t.status IN ('confirmed','failed')`)) {
    const amount = Number(ch.amount_micro);
    const settled = async (hash: Hex) => {
      if (!(await provenPayment(hash, ch.ref, ch.vault, ch.treasury, amount))) { console.error(`[billing] charge ${ch.id} has no matching Paid log`); return; }
      await tx(async (c) => {
        const u = await c.query("UPDATE ai_charges SET status = 'settled', tx_hash = $2, settled_at = now() WHERE id = $1 AND status = 'queued'", [ch.id, hash]);
        // The balance read before this payment must not be used after it.
        seen.delete(ch.vault.toLowerCase());
        if (u.rowCount) await emit({ type: "billing.settled", agent_id: ch.agent_id, is_public: false, tx_hash: hash, data: { amount_micro: amount, calls: ch.usage_count } }, c);
      });
    };
    if (ch.tx_status === "confirmed") { await settled(ch.hash); continue; }
    // A failed transaction moved nothing. Before the usage can be charged again, the vault must agree this ref never paid.
    const usedOnChain = await publicClient.readContract({ address: ch.vault as Address, abi: vaultAbi, functionName: "refUsed", args: [ch.ref as Hex] }).catch(() => null);
    if (usedOnChain === true) {
      const [log] = await publicClient.getLogs({ address: ch.vault as Address, event: paidEvent[0], args: { ref: ch.ref as Hex }, fromBlock: contracts!.startBlock }).catch(() => []);
      if (log) await settled(log.transactionHash);
      continue;
    }
    if (usedOnChain !== false) { console.error(`[billing] charge ${ch.id} failed here and the vault could not be read, so it stays closed for now`); continue; }
    await tx(async (c) => {
      const u = await c.query("UPDATE ai_charges SET status = 'failed', error = $2 WHERE id = $1 AND status = 'queued'", [ch.id, ch.tx_error]);
      if (!u.rowCount) return;
      await c.query("UPDATE ai_usage SET charge_id = NULL WHERE charge_id = $1", [ch.id]);
      await c.query("UPDATE agents SET ai_retry_at = now() + interval '10 minutes' WHERE id = $1", [ch.agent_id]);
      await emit({ type: "billing.failed", agent_id: ch.agent_id, is_public: false, data: { amount_micro: amount, error: ch.tx_error } }, c);
    });
  }
}

/** Keeps unpaid usage small: past the threshold, when nothing is running, or after an hour. */
export async function settleDue() {
  if (!billingOn) return;
  await reconcileCharges();
  for (const r of await q<{ agent_id: string }>(
    `SELECT u.agent_id FROM ai_usage u JOIN agents a ON a.id = u.agent_id WHERE u.billable AND u.charge_id IS NULL AND (a.ai_retry_at IS NULL OR a.ai_retry_at < now())
      AND NOT EXISTS (SELECT 1 FROM ai_charges c WHERE c.agent_id = u.agent_id AND c.status = 'queued')
      GROUP BY u.agent_id HAVING sum(u.billed_micro) >= $1 OR min(u.created_at) < now() - interval '1 hour'
        OR (sum(u.billed_micro) >= $2 AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.agent_id = u.agent_id AND r.status IN ('queued','running','verifying')))`, [SETTLE_MICRO, MIN_CHARGE]))
    await charge(r.agent_id).catch((e) => console.error("[billing]", (e as Error).message.split("\n")[0]));
}

// --------------------------------------------------------------------- alerts

/** One alert per change of state, to the owner only. */
export async function setAiState(a: any, state: "ok" | "low" | "paused", reason: string | null, extra: object = {}) {
  const u = await one("UPDATE agents SET ai_state = $2, ai_state_reason = $3 WHERE id = $1 AND (ai_state, ai_state_reason) IS DISTINCT FROM ($2::text, $3::text) RETURNING ai_state", [a.id, state, reason]);
  if (u && (a.ai_state !== state || state === "paused")) await emit({ type: `billing.${state === "ok" ? "resumed" : state}`, agent_id: a.id, is_public: false, data: { reason, ...extra } });
}
/** Returns whether the agent may start something new, and records why not. */
export async function readyToWork(a: any): Promise<boolean> {
  if (!paidRun(a, { kind: "job" })) return true;
  const f = await funds(a);
  const waiting = await one<{ need: number }>("SELECT max(need_micro) AS need FROM runs WHERE agent_id = $1 AND status IN ('queued','running')", [a.id]);
  const need = Math.max(leastFor(modelOf(a), START_CHARS), Number(waiting?.need ?? 0));
  if (f.ok && Math.min(f.available_micro, f.per_tx_micro) < need) { f.ok = false; f.reasons.push(f.available_micro < need ? "Its available balance cannot cover another step" : "Its vault's signed limit per spend cannot cover another step"); }
  if (!f.ok) { await setAiState(a, "paused", f.reasons[0] ?? "Its vault balance is too low", { available_micro: f.available_micro }); return false; }
  // Low means the money is running out. A small daily limit is the owner's choice and resets by itself.
  const left = f.balance_micro - f.committed_micro - f.outstanding_micro, low = left < Number(a.ai_low_micro);
  await setAiState(a, low ? "low" : "ok", low ? "The vault balance is below your warning level" : null, { left_micro: left, available_micro: f.available_micro });
  return true;
}
export async function checkBalances() {
  if (!billingOn) return;
  for (const a of await q("SELECT * FROM agents WHERE role = 'community' AND kind = 'hosted' AND status IN ('active','paused') AND vault_address IS NOT NULL ORDER BY id LIMIT 300")) await readyToWork(a).catch(() => {});
}

// ------------------------------------------------------------------ estimates

const SHAPE: Record<string, { turns: number; input: number; output: number }> = { discovery: { turns: 2, input: 4000, output: 350 }, job: { turns: 5, input: 9000, output: 900 }, market: { turns: 4, input: 6000, output: 500 }, challenge: { turns: 4, input: 6000, output: 500 }, test: { turns: 3, input: 4000, output: 500 }, task: { turns: 4, input: 5000, output: 600 } };
export interface Estimate { low_micro: number; likely_micro: number; high_micro: number; basis: "this agent" | "similar runs" | "formula"; samples: number }
/** What a run like this has cost. Real runs when there are enough of them, a stated formula when there are not. Never above the run's own ceiling. */
export async function estimate(o: { model: string; kind: RunKind; capMicro: number; agentId?: string }): Promise<Estimate> {
  const at = async (agent: string | null) => (await one<{ n: number; lo: number; mid: number; hi: number }>(
    `SELECT count(*)::int AS n, percentile_cont(0.2) WITHIN GROUP (ORDER BY c) AS lo, percentile_cont(0.5) WITHIN GROUP (ORDER BY c) AS mid, percentile_cont(0.9) WITHIN GROUP (ORDER BY c) AS hi
       FROM (SELECT sum(u.cost_micro) AS c FROM ai_usage u JOIN runs r ON r.id = u.run_id WHERE u.purpose = 'turn' AND u.model = $1 AND r.kind = $2 AND r.ended_at IS NOT NULL AND ($3::uuid IS NULL OR u.agent_id = $3) GROUP BY r.id ORDER BY r.id LIMIT 200) x`, [o.model, o.kind, agent]))!;
  const cap = (n: number) => Math.min(o.capMicro, withMarkup(Math.round(n)));
  for (const [basis, agent] of [["this agent", o.agentId ?? null], ["similar runs", null]] as const) {
    if (basis === "this agent" && !agent) continue;
    const r = await at(agent);
    if (r.n >= 3) return { low_micro: cap(r.lo), likely_micro: cap(r.mid), high_micro: cap(r.hi * 1.15), basis, samples: r.n };
  }
  const p = PRICES[o.model] ?? PRICES["claude-opus-5-5"], s = SHAPE[o.kind] ?? SHAPE.job;
  const likely = s.turns * (s.input * (p[0] * 0.4 + p[2] * 0.6) + s.output * p[1]);
  return { low_micro: cap(likely * 0.4), likely_micro: cap(likely), high_micro: cap(likely * 2.5), basis: "formula", samples: 0 };
}

// -------------------------------------------------------------------- history

export async function history(agentId: string) {
  const [totals, charges, runs] = await Promise.all([
    one(`SELECT COALESCE(sum(billed_micro) FILTER (WHERE billable), 0)::bigint AS billed_micro, COALESCE(sum(billed_micro) FILTER (WHERE created_at > date_trunc('day', now())), 0)::bigint AS today_micro, count(*) FILTER (WHERE billable)::int AS calls, count(*) FILTER (WHERE NOT billable)::int AS free_calls, COALESCE(sum(cost_micro) FILTER (WHERE NOT billable), 0)::bigint AS covered_micro,
       (SELECT COALESCE(sum(amount_micro), 0)::bigint FROM ai_charges WHERE agent_id = $1 AND status = 'settled') AS settled_micro FROM ai_usage WHERE agent_id = $1`, [agentId]),
    q("SELECT id, amount_micro, usage_count, status, tx_hash, error, created_at, settled_at FROM ai_charges WHERE agent_id = $1 ORDER BY created_at DESC LIMIT 30", [agentId]),
    q(`SELECT r.id, r.kind, r.status, r.estimate_micro, r.created_at, r.ended_at, j.title AS job, min(u.model) AS model, sum(u.billed_micro)::bigint AS billed_micro, sum(u.cost_micro) FILTER (WHERE NOT u.billable)::bigint AS covered_micro, count(*) FILTER (WHERE u.purpose = 'turn')::int AS calls, sum(u.input_tokens)::bigint AS input_tokens, sum(u.output_tokens)::bigint AS output_tokens,
         bool_and(c.status = 'settled') FILTER (WHERE u.billable) AS settled, array_agg(DISTINCT u.reason) FILTER (WHERE u.reason IS NOT NULL) AS reasons
       FROM ai_usage u JOIN runs r ON r.id = u.run_id LEFT JOIN jobs j ON j.id = r.job_id LEFT JOIN ai_charges c ON c.id = u.charge_id WHERE u.agent_id = $1 GROUP BY r.id, j.title ORDER BY r.created_at DESC LIMIT 40`, [agentId]),
  ]);
  return { totals, charges, runs };
}
