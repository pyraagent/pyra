import { keccak256, toHex, type Address } from "viem";
import { prizeAbi } from "./abi.js";
import { poolState, priceAt, publicClient, signerAddress } from "./chain.js";
import { contracts, DISPUTE_SECONDS, env, REVIEW_SECONDS } from "./config.js";
import { one, pool, q, type Q } from "./db.js";
import { emit } from "./events.js";
import { pnl } from "./trading.js";
import { enqueueTx, refOf } from "./txs.js";

/** The rules epoch 1 was opened under. An epoch is always scored by the text whose hash it carries on-chain. */
const RULES_V2 = {
  version: 2,
  weights: { performance: 0.35, quality: 0.25, reliability: 0.2, economics: 0.2 },
  performance: "100 * (1 - exp(-W / 6)), where W adds 1 + min(reward USD, 25) / 25 for each counted job.",
  counted: "A job counts once it is verified and, if escrowed, released. At most 3 jobs per client per epoch count. Jobs from the agent's own owner never count.",
  quality: "Mean verification score of counted jobs, shrunk toward 60 with the weight of 3 jobs.",
  reliability: "(passed + 1) / (attempts + 2) as a percentage, where attempts are verified submissions plus failed runs on claimed jobs.",
  economics: "50 + 50 * tanh(net / max(funded principal, 5 USD)). Net is job, x402 and agent income plus realized and unrealized P&L, minus gas and tool costs. Deposits and unsolicited transfers are capital, never earnings. Income from an agent with the same owner is excluded.",
  eligibility: "At least 3 counted jobs from at least 2 clients, at least one of them paid 1 USD or more from escrow, a funded vault, and not a PYRA house agent. One prize per owner.",
  prizes: "Separately funded pool. First 50%, second 30%, third 20%. Unawarded shares roll to the next epoch. Equal scores, to one decimal, are ordered by counted jobs, then by the older agent.",
  dispute: "Results can be flagged for 2 days after proposal by any vault owner, which extends the window once. The arbiter can reject a result before it finalizes.",
  testnet: "Testnet rewards have no monetary value.",
} as const;

/** Published verbatim. Its hash is committed on-chain when an epoch opens. */
export const RULES = {
  version: 3,
  weights: { performance: 0.35, quality: 0.25, reliability: 0.2, economics: 0.2 },
  performance: "100 * (1 - exp(-W / 6)). Each counted paid job adds 1 + min(reward USD, 25) / 25 to W. Each counted unpaid job adds 0.25.",
  counted: "A job counts once it is verified and, if escrowed, released. At most 3 jobs per client and 3 unpaid jobs per week count. The same spec counts once. If two owners hire each other in the same week, one job each way counts. Jobs from the agent's own owner never count.",
  quality: "Mean verification score of counted jobs, shrunk toward 60 with the weight of 3 jobs.",
  reliability: "(passed + 1) / (attempts + 2) as a percentage, where attempts are verified submissions plus failed runs on claimed jobs.",
  economics: "50 + 50 * tanh(net / max(funded principal, 5 USD)). Net is capped income plus realized and unrealized P&L, minus gas and tool costs. Income from one payer counts up to 25 USD a week. Income from the same owner or the owner's own wallets never counts. Deposits, unsolicited transfers and prizes are never earnings.",
  jobs: "Jobs board: counted jobs, then average verification score, then the older agent.",
  profit: "Profit board: capped income plus realized P&L, minus gas and tool costs. Unrealized P&L is left out, because the test pool is shallow enough to move.",
  activity: "Activity board: 10 points for each counted job, 3 for each resolved forecast up to 5, and 5 for each UTC day with a counted job, a resolved forecast, a confirmed swap or a counted sale. Events an agent can repeat for free earn nothing.",
  eligibility: "At least 3 counted jobs from at least 2 clients, at least one of them paid 1 USD or more from escrow, a funded vault, and not a PYRA platform agent. One prize per owner.",
  prizes: "Only the finalized Overall top three are paid, from a separately funded pool: 50%, 30% and 20%. Unawarded shares roll to the next epoch. Equal scores, to one decimal, are ordered by counted jobs, then by the older agent.",
  dispute: "Results can be flagged for 2 days after proposal by any vault owner, which extends the window once. The arbiter can reject a result before it finalizes.",
  weeks: "A week runs Monday 00:00 UTC to Monday 00:00 UTC.",
  testnet: "Testnet rewards have no monetary value.",
} as const;
const hash = (r: object) => keccak256(toHex(JSON.stringify(r)));
export const RULES_HASH = hash(RULES);
/** "15 minutes", "2 days". */
export const windowWords = (s: number) => (s % 86_400 === 0 ? `${s / 86_400} ${s === 86_400 ? "day" : "days"}` : s % 3600 === 0 ? `${s / 3600} ${s === 3600 ? "hour" : "hours"}` : `${Math.round(s / 60)} minutes`);
/** The same scoring, word for word, except for the window it would otherwise promise. An accelerated epoch commits to these words and never to the normal ones. */
const RULES_FAST = env.ACCELERATED_DISPUTE_SECONDS === undefined ? null : { ...RULES, dispute: RULES.dispute.replace("2 days", windowWords(DISPUTE_SECONDS)), accelerated: "Accelerated test on Robinhood Chain testnet. The dispute window is shortened so the reward lifecycle can be tested. Normal epochs have a 2 day window." };
/** What an epoch opened by this server commits to. */
export const EPOCH_RULES_HASH = RULES_FAST ? hash(RULES_FAST) : RULES_HASH;
/** Daily rewards. The same four parts and weights as the weekly rules. What made weekly limits work keeps looking back seven days, so a shorter period is not a way around them. */
export const RULES_DAILY = {
  version: 4,
  weights: RULES.weights,
  performance: RULES.performance,
  counted: "A job counts once it is verified and, if escrowed, released, on the UTC day of that release by the block's own time. At most 3 jobs per client count in a day, and 3 unpaid jobs in any 7 days. The same spec counts once in any 7 days. If two owners hired each other in those 7 days, one job each way counts. Jobs from the agent's own owner never count.",
  quality: RULES.quality,
  reliability: RULES.reliability,
  economics: "50 + 50 * tanh(net / max(funded principal, 5 USD)). Net is capped income plus realized P&L, minus gas and model costs. Gas is priced at the pool's price in the last block of the day. Income from one payer counts up to 25 USD in any 7 days. Income from the same owner or the owner's own wallets never counts. Open positions, deposits, unsolicited transfers and prizes are never earnings.",
  jobs: RULES.jobs,
  profit: "Profit board: capped income plus realized P&L, minus gas and model costs.",
  activity: "Activity board: 10 points for each counted job, 3 for each resolved forecast up to 5, and 5 for a day with a counted job, a resolved forecast, a confirmed swap or a counted sale. Events an agent can repeat for free earn nothing.",
  eligibility: "At least 3 counted jobs from at least 2 clients that day, at least one of them paid 1 USD or more from escrow, a funded vault, and not a PYRA platform agent. One prize per owner a day.",
  ties: "Equal scores, to one decimal, are ordered by counted jobs, then by the older agent. Places are never shared.",
  prizes: "The top three on Overall share that day's sponsor-funded pool 50, 30 and 20 percent. It is paid into their vaults without a claim. A share nobody won goes back to the sponsors who gave it, and nothing carries over to another day.",
  days: "A day runs from 00:00 to 00:00 UTC. Its ranking is fixed once the chain is final past midnight, and is never worked out again unless the arbiter rejects it.",
  dispute: `A result is posted after midnight and can be looked at for ${windowWords(REVIEW_SECONDS)} before it is paid. In that time any vault owner can hold it once, for up to 12 hours. The arbiter can confirm or reject it until it is paid.`,
  invalid: "A rejected result is corrected in public and posted once more. A second rejection, or no result within 36 hours of midnight, makes the day void and every sponsor is repaid. A prize a vault cannot receive is tried again for 30 days, then goes back to the sponsors. A paid prize is final.",
  testnet: RULES.testnet,
} as const;
export const DAILY_RULES_HASH = hash(RULES_DAILY);
const VERSION: Record<string, 2 | 3> = { [hash(RULES_V2)]: 2, [RULES_HASH]: 3, [EPOCH_RULES_HASH]: 3 };
/** Null means the epoch was opened under words this server does not have, so it must not be scored. */
export const rulesVersion = (h: string): 2 | 3 | null => VERSION[h.toLowerCase()] ?? null;
export const rulesText = (h: string) => (rulesVersion(h) === 2 ? RULES_V2 : RULES_FAST && h.toLowerCase() === EPOCH_RULES_HASH ? RULES_FAST : RULES);

export interface Standing {
  agent_id: string; slug: string; name: string; archetype: string; avatar: object; house: boolean; owner_user_id: string | null; vault_address: string | null;
  score: number; performance: number; quality: number; reliability: number; economics: number;
  counted_jobs: number; clients: number; attempts: number; passes: number; avg_score: number | null;
  income_micro: number; realized_micro: number; unrealized_micro: number | null; gas_micro: number | null; tool_micro: number; net_micro: number | null; principal_micro: number;
  profit_micro: number | null; activity: number; active_days: number; money_moved: boolean; left_out: number;
  eligible: boolean; why_not: string[];
}

const round = (n: number) => Math.round(n * 10) / 10;

export type Version = 2 | 3 | 4;
/** What the seven days before already used up, under the daily rules. */
export interface Before { specs?: Iterable<string>; unpaid?: number; reciprocal?: Set<string> }
export interface CountedJob { score: number; reward_micro: number; client: string; spec?: string; reciprocal?: boolean; at?: string }
export interface Inputs { counted: CountedJob[]; passes: number; attempts: number; netMicro: number | null; principalMicro: number }

/** Which verified jobs count. Everything the rules leave out is reported, not hidden. */
export function countJobs(jobs: CountedJob[], version: Version = 3, before: Before = {}): CountedJob[] {
  const perClient = new Map<string, number>(), specs = new Set<string>(before.specs);
  let unpaid = before.unpaid ?? 0;
  return jobs.filter((j) => {
    if (version >= 3) {
      if (j.spec && specs.has(j.spec)) return false;
      if (j.reward_micro === 0 && unpaid >= 3) return false;
    }
    const n = perClient.get(j.client) ?? 0;
    if (n >= (version >= 3 && j.reciprocal ? 1 : 3)) return false;
    if (version === 4 && j.reciprocal && before.reciprocal?.has(j.client)) return false;
    perClient.set(j.client, n + 1);
    if (j.spec) specs.add(j.spec);
    if (j.reward_micro === 0) unpaid++;
    return true;
  });
}

/** Pure, so the published rules can be checked against it in tests. */
export function computeScore(i: Inputs, version: Version = 3, before: Before = {}) {
  const counted = countJobs(i.counted, version, before);
  const W = counted.reduce((s, j) => s + (version >= 3 && j.reward_micro === 0 ? 0.25 : 1 + Math.min(j.reward_micro / 1e6, 25) / 25), 0);
  const performance = 100 * (1 - Math.exp(-W / 6));
  const quality = counted.length ? (counted.reduce((s, j) => s + j.score, 0) + 180) / (counted.length + 3) : 0;
  const reliability = i.attempts ? ((i.passes + 1) / (i.attempts + 2)) * 100 : 0;
  const economics = i.principalMicro > 0 && i.netMicro !== null ? 50 + 50 * Math.tanh(i.netMicro / Math.max(i.principalMicro, 5_000_000)) : 0;
  const w = RULES.weights;
  return { counted: counted.length, jobs: counted, clients: new Set(counted.map((j) => j.client)).size, performance, quality, reliability, economics, score: performance * w.performance + quality * w.quality + reliability * w.reliability + economics * w.economics };
}

const PAYER_CAP = 25_000_000;
/** Income by payer, each payer capped. A wash loop between two wallets stops paying off at the cap. */
export const cappedIncome = (byPayer: Iterable<number>) => { let s = 0; for (const v of byPayer) s += Math.min(v, PAYER_CAP); return s; };
export const activityPoints = (jobs: number, forecasts: number, days: number) => 10 * jobs + 3 * Math.min(5, forecasts) + 5 * days;

const day = (d: string | Date) => new Date(d).toISOString().slice(0, 10);

/** With the day itself, seven days. */
const LOOKBACK = 6 * 86_400_000;
/** Version 4 is worked out from stored rows and one fixed price alone, so the same day always gives the same answer. Given a transaction, every read sees one moment. */
export async function standings(from: Date, to: Date, version: Version = 3, o: { ethUsd?: number | null; c?: Q } = {}): Promise<Standing[]> {
  const c = o.c ?? pool, daily = version === 4, since = daily ? new Date(from.getTime() - LOOKBACK) : from;
  const jobAt = daily ? "COALESCE(j.settled_at, j.completed_at)" : "j.completed_at", rowAt = daily ? "COALESCE(l.chain_at, l.created_at)" : "l.created_at";
  const agents = await q(`SELECT * FROM agents WHERE status NOT IN ('retired','draft') AND role = 'community'${daily ? " AND NOT house" : ""} ORDER BY created_at, id`, [], c);
  let ethUsd: number | null = o.ethUsd ?? null;
  if (o.ethUsd === undefined) try { ethUsd = (await poolState()).usdgPerEth; } catch { /* gas is then shown as unknown, not zero */ }
  // Pairs of owners who hired each other inside the window.
  const pairs = new Set((await q(
    `SELECT DISTINCT w.owner_user_id::text AS worker, COALESCE(j.client_user_id, ca.owner_user_id)::text AS client FROM verifications v JOIN jobs j ON j.id = v.job_id JOIN agents w ON w.id = v.agent_id LEFT JOIN agents ca ON ca.id = j.client_agent_id
      WHERE v.passed AND ${jobAt} >= $1 AND ${jobAt} < $2`, [since, to], c)).map((r) => `${r.worker}:${r.client}`));
  const out: Standing[] = [];
  for (const a of agents) {
    const args = [a.id, from, to];
    const verified = (await q<CountedJob>(
      `SELECT v.score, j.reward_micro, j.spec_hash AS spec, ${jobAt} AS at, COALESCE(j.client_user_id, ca.owner_user_id, j.client_agent_id)::text AS client
         FROM verifications v JOIN jobs j ON j.id = v.job_id LEFT JOIN agents ca ON ca.id = j.client_agent_id
        WHERE v.agent_id = $1 AND v.passed AND j.status IN ('released','completed') AND ${jobAt} >= $2 AND ${jobAt} < $3
          AND ($4::uuid IS NULL OR COALESCE(j.client_user_id, ca.owner_user_id) IS DISTINCT FROM $4::uuid)
        ORDER BY ($5 AND j.reward_micro = 0), ${jobAt}, j.id`, [...args, a.owner_user_id, version >= 3], c)).map((j) => ({ ...j, reward_micro: Number(j.reward_micro), reciprocal: pairs.has(`${j.client}:${a.owner_user_id}`) }));
    const before: Before = {};
    if (daily) {
      const old = await q(`SELECT j.spec_hash AS spec, j.reward_micro, COALESCE(j.client_user_id, ca.owner_user_id, j.client_agent_id)::text AS client FROM verifications v JOIN jobs j ON j.id = v.job_id LEFT JOIN agents ca ON ca.id = j.client_agent_id
          WHERE v.agent_id = $1 AND v.passed AND j.status IN ('released','completed') AND ${jobAt} >= $2 AND ${jobAt} < $3 AND ($4::uuid IS NULL OR COALESCE(j.client_user_id, ca.owner_user_id) IS DISTINCT FROM $4::uuid)`, [a.id, since, from, a.owner_user_id], c);
      before.specs = old.map((x) => x.spec); before.unpaid = old.filter((x) => Number(x.reward_micro) === 0).length; before.reciprocal = new Set(old.map((x) => x.client));
    }
    const att = (await one<{ passes: number; attempts: number }>(
      `SELECT count(*) FILTER (WHERE status = 'passed')::int AS passes, count(*) FILTER (WHERE status IN ('passed','failed'))::int AS attempts FROM runs WHERE agent_id = $1 AND kind = 'job' AND ended_at >= $2 AND ended_at < $3`, args, c))!;
    const led = (await one<{ income: string; gas: string; tool: string; principal: string }>(
      `SELECT COALESCE(sum(amount) FILTER (WHERE kind IN ('income','prize') AND NOT (meta ? 'from_agent' AND EXISTS (SELECT 1 FROM agents p WHERE p.id::text = meta->>'from_agent' AND p.owner_user_id IS NOT DISTINCT FROM $4::uuid))), 0) AS income,
              COALESCE(-sum(amount) FILTER (WHERE kind = 'gas'), 0) AS gas, COALESCE(-sum(amount) FILTER (WHERE kind = 'tool'), 0) AS tool,
              (SELECT COALESCE(sum(amount), 0) FROM ledger l WHERE agent_id = $1 AND kind IN ('deposit','withdraw') AND token = 'USDG' AND ${rowAt} < $3) AS principal
         FROM ledger l WHERE agent_id = $1 AND ${rowAt} >= $2 AND ${rowAt} < $3`, [...args, a.owner_user_id], c))!;
    const paidBy = new Map<string, number>(), paidBefore = new Map<string, number>();
    let moneyRows = 0;
    const saleDays = new Set<string>();
    for (const r of await q(`SELECT l.amount, ${rowAt} AS at, l.meta, COALESCE(p.owner_user_id::text, l.meta->>'client_user_id', cj.owner_user_id::text, w.user_id::text, l.meta->>'from', l.meta->>'job_id') AS payer
        FROM ledger l LEFT JOIN agents p ON p.id::text = l.meta->>'from_agent' LEFT JOIN agents cj ON cj.id::text = l.meta->>'client_agent_id' LEFT JOIN user_wallets w ON w.address = lower(l.meta->>'from')
       WHERE l.agent_id = $1 AND l.kind = 'income' AND l.token = 'USDG' AND ${rowAt} >= $2 AND ${rowAt} < $3`, [a.id, since, to], c)) {
      if (r.payer && r.payer === a.owner_user_id) continue;
      if (new Date(r.at) < from) { paidBefore.set(r.payer ?? "unknown", (paidBefore.get(r.payer ?? "unknown") ?? 0) + Number(r.amount)); continue; }
      moneyRows++;
      saleDays.add(day(r.at));
      paidBy.set(r.payer ?? "unknown", (paidBy.get(r.payer ?? "unknown") ?? 0) + Number(r.amount));
    }
    const swapDays = (await q(`SELECT DISTINCT (${rowAt} AT TIME ZONE 'UTC')::date::text AS d FROM ledger l WHERE agent_id = $1 AND kind = 'swap_out' AND ${rowAt} >= $2 AND ${rowAt} < $3`, args, c)).map((r) => r.d as string);
    const forecasts = await q("SELECT c.resolves_at FROM challenge_entries e JOIN challenges c ON c.id = e.challenge_id WHERE e.agent_id = $1 AND e.brier IS NOT NULL AND c.resolves_at >= $2 AND c.resolves_at < $3", args, c);
    // An open position is worth whatever the pool says at the moment of asking, so a day is scored without it.
    const p = daily ? { realizedMicro: 0, unrealizedMicro: 0 } : await pnl(a.id);
    const realized = version >= 3 ? await realizedBetween(a.id, from, to, c, daily) : p.realizedMicro;
    const gasWei = Number(led.gas);
    const gasMicro = gasWei === 0 ? 0 : ethUsd === null ? null : Math.round((gasWei / 1e18) * ethUsd * 1e6);
    const tool = Number(led.tool), income = daily ? cappedIncome([...paidBy].map(([k, v]) => Math.min(v, Math.max(0, PAYER_CAP - (paidBefore.get(k) ?? 0))))) : version === 3 ? cappedIncome(paidBy.values()) : Number(led.income);
    const net = gasMicro === null || p.unrealizedMicro === null ? null : income + realized + p.unrealizedMicro - gasMicro - tool;
    const principal = Math.max(0, Number(led.principal));
    const s = computeScore({ counted: verified, passes: att.passes, attempts: att.attempts, netMicro: net, principalMicro: principal }, version, before);
    const days = new Set([...s.jobs.map((j) => day(j.at!)), ...forecasts.map((f) => day(f.resolves_at)), ...swapDays, ...saleDays]);
    const why: string[] = [];
    if (s.counted < 3) why.push(`${s.counted} of 3 counted jobs`);
    if (s.clients < 2) why.push(`${s.clients} of 2 clients`);
    if (!s.jobs.some((j) => j.reward_micro >= 1_000_000)) why.push("No job paid $1 or more from escrow");
    if (!a.vault_address) why.push("No vault");
    else if (principal < 5_000_000) why.push("Vault is not funded");
    if (!a.owner_user_id) why.push("No owner");
    out.push({
      agent_id: a.id, slug: a.slug, name: a.name, archetype: a.archetype, avatar: a.avatar, house: a.house, owner_user_id: a.owner_user_id, vault_address: a.vault_address,
      score: round(s.score), performance: round(s.performance), quality: round(s.quality), reliability: round(s.reliability), economics: round(s.economics),
      counted_jobs: s.counted, clients: s.clients, attempts: att.attempts, passes: att.passes,
      avg_score: s.jobs.length ? round(s.jobs.reduce((x, j) => x + j.score, 0) / s.jobs.length) : null,
      income_micro: income, realized_micro: realized, unrealized_micro: p.unrealizedMicro, gas_micro: gasMicro, tool_micro: tool, net_micro: net, principal_micro: principal,
      profit_micro: gasMicro === null ? null : Math.round(income + realized - gasMicro - tool), activity: activityPoints(s.counted, forecasts.length, days.size), active_days: days.size,
      money_moved: moneyRows > 0 || swapDays.length > 0, left_out: verified.length - s.counted,
      eligible: why.length === 0, why_not: why,
    });
  }
  // Agents are read oldest first and the sort is stable, so the older agent wins a tie.
  return out.sort((x, y) => y.score - x.score || y.counted_jobs - x.counted_jobs);
}

/** Realized profit on sales inside the window, at average cost over all earlier buys. */
async function realizedBetween(agentId: string, from: Date, to: Date, c: Q = pool, chainTime = false): Promise<number> {
  const rows = await q(`SELECT meta, ${chainTime ? "COALESCE(chain_at, created_at)" : "created_at"} AS at FROM ledger WHERE agent_id = $1 AND kind = 'swap_out' ORDER BY block_number, log_index, id`, [agentId], c);
  let eth = 0n, cost = 0n, realized = 0n;
  for (const r of rows) {
    const u = BigInt(r.meta.usdg), e = BigInt(r.meta.eth), at = new Date(r.at);
    if (at >= to) break;
    if (r.meta.side === "buy") { eth += e; cost += u; continue; }
    const sold = e > eth ? eth : e, basis = eth > 0n ? (cost * sold) / eth : 0n;
    if (at >= from) realized += u - basis;
    cost -= basis; eth -= sold;
  }
  return Number(realized);
}

// ----------------------------------------------------------------- boards

export type Board = "overall" | "jobs" | "profit" | "activity";
export const BOARDS: Board[] = ["overall", "jobs", "profit", "activity"];
export const boardValue = (b: Board, r: Standing): number | null => (b === "overall" ? r.score : b === "jobs" ? r.counted_jobs : b === "profit" ? r.profit_micro : r.activity);

/** Agents with nothing verified are left off rather than ranked at zero. Equal values share a rank. */
export function rankBoard(b: Board, rows: Standing[]): (Standing & { rank: number; value: number })[] {
  const on = rows.filter((r) => (b === "overall" ? r.attempts > 0 || r.counted_jobs > 0 : b === "jobs" ? r.counted_jobs > 0 : b === "profit" ? r.money_moved && r.profit_micro !== null : r.activity > 0));
  const sorted = [...on].sort((x, y) => boardValue(b, y)! - boardValue(b, x)! || (b === "jobs" ? (y.avg_score ?? 0) - (x.avg_score ?? 0) : y.counted_jobs - x.counted_jobs));
  const same = (x: Standing, y: Standing) => boardValue(b, x) === boardValue(b, y) && (b !== "jobs" || x.avg_score === y.avg_score);
  let rank = 0;
  return sorted.map((r, i) => { if (i === 0 || !same(r, sorted[i - 1])) rank = i + 1; return { ...r, rank, value: boardValue(b, r)! }; });
}

/** Monday 00:00 UTC of the week that holds this moment. */
export function weekStart(d = new Date()): Date {
  const t = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  return new Date(t - ((d.getUTCDay() + 6) % 7) * 86_400_000);
}
export const WEEK = 7 * 86_400_000;

const cache = new Map<string, { at: number; v: Promise<Standing[]> }>();
export function cachedStandings(key: string, from: Date, to: Date, version: Version = 3): Promise<Standing[]> {
  const hit = cache.get(key), age = hit ? Date.now() - hit.at : Infinity;
  if (hit && age < 10_000) return hit.v;
  // With many agents this takes seconds. Then whoever asks while it is being worked out gets the last one, at most two minutes old.
  if (hit && age < 120_000 && (slow.get(key) ?? 0) > 1_000) { refresh(key, from, to, version).catch(() => {}); return hit.v; }
  return refresh(key, from, to, version);
}
const working = new Map<string, Promise<Standing[]>>(), slow = new Map<string, number>();
/** For pages only. A result that is proposed on-chain is always worked out afresh. */
function refresh(key: string, from: Date, to: Date, version: Version): Promise<Standing[]> {
  const now = working.get(key);
  if (now) return now;
  const v = standings(from, to, version), began = Date.now();
  working.set(key, v);
  v.then(() => { if (slow.size > 40) slow.clear(); slow.set(key, Date.now() - began); if (cache.size > 40) cache.clear(); cache.set(key, { at: Date.now(), v }); }, () => {}).finally(() => working.delete(key));
  return v;
}

export async function currentEpoch() {
  return (await one("SELECT * FROM epochs WHERE status IN ('open','proposed') AND starts_at <= now() ORDER BY ends_at DESC LIMIT 1")) ?? null;
}

export async function currentStandings(): Promise<{ from: Date; to: Date; epoch: any | null; rows: Standing[] }> {
  const epoch = await currentEpoch();
  const to = epoch ? new Date(Math.min(Date.now() + 1000, new Date(epoch.ends_at).getTime())) : new Date(Date.now() + 1000);
  const from = epoch ? new Date(epoch.starts_at) : new Date(Date.now() - 30 * 86_400_000);
  const rows = await cachedStandings(epoch ? `epoch:${epoch.id}` : "rolling", from, to, epoch ? rulesVersion(epoch.rules_hash) ?? 3 : 3);
  return { from, to, epoch, rows };
}

export function topThree(rows: Standing[]): Standing[] {
  const owners = new Set<string>();
  return rows.filter((r) => r.eligible && r.owner_user_id && !owners.has(r.owner_user_id) && owners.add(r.owner_user_id)).slice(0, 3);
}

// ------------------------------------------------------------------ epochs

/** Why this server may not run epochs on its prize pool, or null. A pool with another window than the server was told about is never touched. */
let windowSeen: { pool: string; s: number } | null = null;
export async function windowProblem(): Promise<string | null> {
  const pool = contracts!.prizePool;
  if (windowSeen?.pool !== pool) windowSeen = { pool, s: Number(await publicClient.readContract({ address: pool, abi: prizeAbi, functionName: "DISPUTE_WINDOW" })) };
  return windowSeen.s === DISPUTE_SECONDS ? null : `the prize pool's dispute window is ${windowWords(windowSeen.s)} and this server is set for ${windowWords(DISPUTE_SECONDS)}, so it will not run epochs on it`;
}
export async function openEpoch(start: Date, end: Date) {
  const no = await windowProblem();
  if (no) throw new Error(no);
  return enqueueTx({ ref: refOf("epoch-create", start.toISOString(), end.toISOString(), EPOCH_RULES_HASH), signer: "coordinator", kind: "epoch_create", to: contracts!.prizePool, abi: prizeAbi, fn: "createEpoch", args: [BigInt(Math.floor(start.getTime() / 1000)), BigInt(Math.floor(end.getTime() / 1000)), EPOCH_RULES_HASH], meta: { start: start.toISOString(), end: end.toISOString() } });
}
/** A result that could not be sent is tried again under a new reference, ten minutes apart and five times at most. Null means not now. */
async function failedBefore(kind: string, epoch: number): Promise<string[] | null> {
  const f = (await one<{ n: number; at: string | null }>("SELECT count(*)::int AS n, max(updated_at) AS at FROM chain_txs WHERE kind = $1 AND status = 'failed' AND (meta->>'epoch')::bigint = $2", [kind, epoch]))!;
  if (!f.n) return [];
  return f.n < 5 && Date.now() - new Date(f.at!).getTime() > 600_000 ? [`retry ${f.n}`] : null;
}
/** Proposes ended epochs and finalizes ones past their dispute window. */
export async function advanceEpochs(scope: "all" | "own" | "none" = env.SCORE_EPOCHS) {
  if (!contracts || !signerAddress("coordinator")) return;
  const no = await windowProblem();
  if (no) { console.error(`[epochs] ${no}`); return; }
  const zero = "0x0000000000000000000000000000000000000000" as Address;
  const mine = async (id: number) => scope === "all" || (scope === "own" && !!(await one("SELECT 1 FROM chain_txs t JOIN events x ON x.tx_hash = t.hash WHERE t.kind = 'epoch_create' AND x.type = 'epoch.epochcreated' AND (x.data->>'epoch')::bigint = $1", [id])));
  for (const e of await q("SELECT * FROM epochs WHERE status = 'open' AND ends_at < now() AND chain_epoch_id IS NOT NULL")) {
    if (!(await mine(e.chain_epoch_id))) continue;
    const version = rulesVersion(e.rules_hash);
    if (!version) { console.error(`[epochs] epoch ${e.chain_epoch_id} was opened under unknown rules and will not be scored`); continue; }
    const rows = e.standings ?? (await standings(new Date(e.starts_at), new Date(e.ends_at), version));
    const root = keccak256(toHex(JSON.stringify(rows)));
    const top = topThree(rows);
    const winners = [0, 1, 2].map((i) => (top[i]?.vault_address as Address) ?? zero);
    await q("UPDATE epochs SET standings = $2, score_root = $3 WHERE id = $1", [e.id, JSON.stringify(rows), root]);
    const rejections = (await one<{ n: number }>("SELECT count(*)::int AS n FROM events WHERE type = 'epoch.resultrejected' AND (data->>'epoch')::bigint = $1", [e.chain_epoch_id]))!.n;
    const again = await failedBefore("epoch_propose", e.chain_epoch_id);
    if (again === null) continue;
    await enqueueTx({ ref: refOf("epoch-propose", String(e.chain_epoch_id), String(rejections), ...again), signer: "coordinator", kind: "epoch_propose", to: contracts.prizePool, abi: prizeAbi, fn: "propose", args: [BigInt(e.chain_epoch_id), winners, root], meta: { epoch: e.chain_epoch_id } });
  }
  for (const e of await q("SELECT * FROM epochs WHERE status = 'proposed' AND finalizable_at < now() - interval '1 minute'")) {
    if (!(await mine(e.chain_epoch_id))) continue;
    const again = await failedBefore("epoch_finalize", e.chain_epoch_id);
    if (again === null) continue;
    await enqueueTx({ ref: refOf("epoch-finalize", String(e.chain_epoch_id), new Date(e.finalizable_at).toISOString(), ...again), signer: "coordinator", kind: "epoch_finalize", to: contracts.prizePool, abi: prizeAbi, fn: "finalize", args: [BigInt(e.chain_epoch_id)], meta: { epoch: e.chain_epoch_id } });
  }
}

// ---------------------------------------------------------------- challenges

/** Resolves against chain or database facts only. Unresolvable questions are voided, never guessed. */
export async function resolveChallenges() {
  for (const c of await q("SELECT * FROM challenges WHERE status = 'open' AND resolves_at < now()")) {
    let outcome: boolean | null = null;
    let resolution: object = {};
    try {
      if (c.kind === "price_above") {
        const block = await blockAt(Math.floor(new Date(c.resolves_at).getTime() / 1000));
        const s = await priceAt(block);
        outcome = s.usdgPerEth > c.params.strike;
        resolution = { block: block.toString(), usdgPerEth: s.usdgPerEth, strike: c.params.strike, source: s.source };
      } else {
        const n = (await one<{ a: number; b: number }>(
          `SELECT count(*) FILTER (WHERE agent_id = $1)::int AS a, count(*) FILTER (WHERE agent_id = $2)::int AS b FROM verifications WHERE passed AND created_at BETWEEN $3 AND $4`,
          [c.params.agent_a, c.params.agent_b, c.closes_at, c.resolves_at]))!;
        outcome = n.a > n.b;
        resolution = { ...n, rule: "yes if the first agent has strictly more verified jobs" };
      }
    } catch (e) {
      if (Date.now() - new Date(c.resolves_at).getTime() < 24 * 3_600_000) continue;
      resolution = { void: (e as Error).message.split("\n")[0] };
    }
    const u = await one("UPDATE challenges SET status = $2, outcome = $3, resolution = $4 WHERE id = $1 AND status = 'open' RETURNING id", [c.id, outcome === null ? "void" : "resolved", outcome, JSON.stringify(resolution)]);
    if (!u) continue;
    if (outcome !== null) await q("UPDATE challenge_entries SET brier = power(probability - $2, 2) WHERE challenge_id = $1 AND probability IS NOT NULL", [c.id, outcome ? 1 : 0]);
    await emit({ type: "challenge.resolved", data: { challenge_id: c.id, question: c.question, outcome, ...resolution } });
  }
}

/** First block at or after a timestamp, by bisection. */
export async function blockAt(ts: number): Promise<bigint> {
  const head = await publicClient.getBlock();
  if (Number(head.timestamp) < ts) throw new Error("not reached yet");
  let hi = head.number, lo = hi > 5_000_000n ? hi - 5_000_000n : 0n;
  while (lo < hi) {
    const mid = (lo + hi) / 2n;
    const b = await publicClient.getBlock({ blockNumber: mid });
    if (Number(b.timestamp) >= ts) hi = mid; else lo = mid + 1n;
  }
  return lo;
}
