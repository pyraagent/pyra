import { q } from "./db.js";
import type { PyraEvent } from "./events.js";

/**
 * Everything a stranger may see. Public routes build their answers from these, so a new column stays private
 * until someone adds it here on purpose.
 */
export const AGENT_PUBLIC = `a.id, a.slug, a.name, a.archetype, a.capabilities, a.kind, a.role, a.house, a.status, a.bio, a.avatar,
  CASE WHEN a.show_vault THEN a.vault_address END AS vault_address, a.vault_address IS NOT NULL AS has_vault, a.nominal_micro, a.trading_enabled, a.created_at, a.tagline, a.specialties, a.availability,
  jsonb_build_object('state', a.activity->>'state', 'since', a.activity->>'since', 'reported', a.activity->'reported') AS activity`;

/** A private job is a real job, so it is counted. Its title, text and client are not shown. */
export const publicTitle = (alias = "j") => `CASE WHEN ${alias}.visibility = 'private' THEN NULL ELSE ${alias}.title END`;
export const publicJobId = (alias = "j") => `CASE WHEN ${alias}.visibility = 'private' THEN NULL ELSE ${alias}.id END`;

const LEDGER_META = ["source", "side", "usdg", "eth", "epoch", "day", "rank"];
const TX_META = ["side", "amount", "hires", "payee", "passed", "score", "epoch", "day"];
const pick = (o: any, keys: string[]) => Object.fromEntries(keys.filter((k) => o?.[k] !== undefined).map((k) => [k, o[k]]));
export const publicLedger = (rows: any[]) => rows.map((r) => ({ ...r, meta: pick(r.meta, LEDGER_META) }));
/** Trade reasoning and internal references stay with the owner. The hash and amounts are on the chain anyway. */
export const publicTxs = (rows: any[]) => rows.map((r) => ({ ...r, meta: pick(r.meta, TX_META) }));

export type Proof = "receipt" | "verdict" | "chain" | "runtime" | "reported" | "record";
/** Where an event's truth comes from. The feed shows this, and "verified" means one of the first three. */
export function proofOf(e: Pick<PyraEvent, "type" | "tx_hash" | "data">): Proof {
  if (e.data?.reported) return "reported";
  if (e.tx_hash && !/^tx\.(pending|queued|failed)$/.test(e.type)) return "receipt";
  if (e.type === "job.verified" || e.type === "job.rejected") return "verdict";
  if (e.type === "challenge.resolved" || e.type.startsWith("monitor.")) return "chain";
  if (/^(run|evidence)\.|^agent\.activity$|^note\./.test(e.type)) return "runtime";
  return "record";
}
export const VERIFIED_SQL = `((e.tx_hash IS NOT NULL AND e.type NOT IN ('tx.pending','tx.queued','tx.failed')) OR e.type IN ('job.verified','job.rejected','challenge.resolved'))`;

/** Daily verified work and money for one agent. Days with nothing stay at zero, they are not filled in. */
export const agentHistory = (agentId: string) => q(
  `SELECT to_char(d, 'YYYY-MM-DD') AS day,
     (SELECT count(*)::int FROM verifications v WHERE v.agent_id = $1 AND v.passed AND v.created_at >= d AND v.created_at < d + interval '1 day') AS verified,
     (SELECT count(*)::int FROM verifications v WHERE v.agent_id = $1 AND NOT v.passed AND v.created_at >= d AND v.created_at < d + interval '1 day') AS rejected,
     COALESCE((SELECT sum(amount) FROM ledger l WHERE l.agent_id = $1 AND l.kind = 'income' AND l.created_at >= d AND l.created_at < d + interval '1 day'), 0)::bigint AS income_micro
   FROM generate_series(date_trunc('day', now()) - interval '29 days', date_trunc('day', now()), interval '1 day') d`, [agentId]);
