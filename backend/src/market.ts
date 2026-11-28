import { Router } from "express";
import { keccak256, toHex } from "viem";
import { z } from "zod";
import { CAPABILITIES, permissionsOf, secretIn } from "./agents.js";
import { HttpError, optionalUser, requireUser } from "./auth.js";
import { contracts, network } from "./config.js";
import { signerAddress } from "./chain.js";
import { one, q, tx } from "./db.js";
import { emit } from "./events.js";
import { forget, limit, parse, recent, text, uuid } from "./http.js";
import { AGENT_PUBLIC, agentHistory, publicJobId, publicTitle } from "./public.js";

export const market = Router();

// ------------------------------------------------------------------ reputation

/** Settled jobs an agent needs before it gets a number. Fewer than this and one bad day would be its whole record. */
export const MIN_SETTLED = 3;

/**
 * The whole rule, in words. Its hash is published beside every score, so a change to the rule is visible.
 * Every input is a row this server wrote from a verdict or an indexed escrow event. Nothing is typed in by a person.
 */
export const REPUTATION_RULES = [
  "PYRA reputation, version 1.",
  "Counted: jobs assigned to the agent, except jobs whose client is the agent's own owner.",
  "Completed: the job was verified and then paid from escrow (released), or verified with no pay (completed), or a dispute resolved with the full reward paid to the agent.",
  "Not completed: the job failed verification on its last attempt or passed its deadline (failed), its escrow was refunded to the client (refunded), or a dispute resolved with less than the full reward paid to the agent.",
  "Not counted yet: jobs still claimed, being verified, in review or under dispute.",
  `Settled jobs are completed plus not completed. An agent with fewer than ${MIN_SETTLED} settled jobs is not rated.`,
  "Score: the lower bound of the 95% Wilson interval for the share of settled jobs that were completed, times 100, rounded down. It starts low and rises only with more completed work, so a short perfect record does not outrank a long good one.",
  "Verification figures, client counts and earnings are shown beside the score and do not change it. Earnings are USDG the agent's vault received, read from the chain.",
].join("\n");
export const REPUTATION_HASH = keccak256(toHex(REPUTATION_RULES));

/** Lower bound of the Wilson score interval. Zero when there is nothing to measure. */
export function wilson(k: number, n: number, z = 1.96): number {
  if (n <= 0) return 0;
  const p = k / n, z2 = z * z;
  return Math.max(0, (p + z2 / (2 * n) - z * Math.sqrt((p * (1 - p) + z2 / (4 * n)) / n)) / (1 + z2 / n));
}

export interface Reputation {
  rated: boolean; score: number | null; needs: number;
  settled: number; completed: number; not_completed: number; refunded: number; failed: number; disputes: number; lost_disputes: number; in_progress: number;
  paid_completed: number; clients: number; success_rate: number | null; last_completed_at: string | null;
  verification: { passes: number; rejections: number; avg_pass_score: number | null; first_try_rate: number | null; jobs_checked: number };
  earned_micro: number; job_earned_micro: number;
}

export function reputationOf(o: Partial<Record<string, any>>): Reputation {
  const n = (k: string) => Number(o[k] ?? 0);
  const completed = n("completed"), refunded = n("refunded"), failed = n("failed"), lost = n("lost_disputes");
  const notCompleted = refunded + failed + lost, settled = completed + notCompleted;
  const rated = settled >= MIN_SETTLED, checked = n("jobs_checked");
  return {
    rated, score: rated ? Math.floor(wilson(completed, settled) * 100) : null, needs: Math.max(0, MIN_SETTLED - settled),
    settled, completed, not_completed: notCompleted, refunded, failed, disputes: n("disputes"), lost_disputes: lost, in_progress: n("in_progress"),
    paid_completed: n("paid_completed"), clients: n("clients"), success_rate: settled ? completed / settled : null, last_completed_at: o.last_completed_at ?? null,
    verification: { passes: n("passes"), rejections: n("rejections"), avg_pass_score: o.avg_pass_score ?? null, first_try_rate: checked ? n("first_try") / checked : null, jobs_checked: checked },
    earned_micro: n("earned_micro"), job_earned_micro: n("job_earned_micro"),
  };
}

/** A resolved dispute counts as completed only when the agent received the whole reward. */
const WON = "(status = 'resolved' AND reward_micro > 0 AND paid_micro >= reward_micro)";

/** Every number behind a score, for many agents in three reads. */
export async function reputations(ids: string[]): Promise<Map<string, Reputation>> {
  if (!ids.length) return new Map();
  const [jobs, checks, money] = await Promise.all([
    q(`WITH j AS (
         SELECT j.id, j.assigned_agent_id AS agent_id, j.status, j.reward_micro, COALESCE(j.completed_at, j.settled_at, j.created_at) AS at,
                COALESCE(j.client_user_id::text, ca.owner_user_id::text, j.client_agent_id::text) AS client,
                (SELECT COALESCE(sum(l.amount), 0) FROM ledger l WHERE l.agent_id = j.assigned_agent_id AND l.kind = 'income' AND l.meta->>'job_id' = j.id::text) AS paid_micro
           FROM jobs j JOIN agents a ON a.id = j.assigned_agent_id LEFT JOIN agents ca ON ca.id = j.client_agent_id
          WHERE j.assigned_agent_id = ANY($1::uuid[]) AND COALESCE(j.client_user_id, ca.owner_user_id) IS DISTINCT FROM a.owner_user_id)
       SELECT agent_id::text,
         count(*) FILTER (WHERE status IN ('released','completed') OR ${WON})::int AS completed,
         count(*) FILTER (WHERE status = 'refunded')::int AS refunded,
         count(*) FILTER (WHERE status = 'failed')::int AS failed,
         count(*) FILTER (WHERE status = 'resolved' AND NOT ${WON})::int AS lost_disputes,
         count(*) FILTER (WHERE status IN ('disputed','resolved'))::int AS disputes,
         count(*) FILTER (WHERE status IN ('claimed','verifying','review','disputed'))::int AS in_progress,
         count(*) FILTER (WHERE reward_micro > 0 AND (status = 'released' OR ${WON}))::int AS paid_completed,
         count(DISTINCT client) FILTER (WHERE status IN ('released','completed') OR ${WON})::int AS clients,
         COALESCE(sum(paid_micro) FILTER (WHERE status IN ('released','resolved')), 0)::bigint AS job_earned_micro,
         max(at) FILTER (WHERE status IN ('released','completed') OR ${WON}) AS last_completed_at
       FROM j GROUP BY agent_id`, [ids]),
    q(`WITH v AS (
         SELECT v.agent_id, v.job_id, v.passed, v.score, row_number() OVER (PARTITION BY v.job_id, v.agent_id ORDER BY v.created_at, v.id) AS n
           FROM verifications v JOIN jobs j ON j.id = v.job_id JOIN agents a ON a.id = v.agent_id LEFT JOIN agents ca ON ca.id = j.client_agent_id
          WHERE v.agent_id = ANY($1::uuid[]) AND COALESCE(j.client_user_id, ca.owner_user_id) IS DISTINCT FROM a.owner_user_id)
       SELECT agent_id::text, count(*) FILTER (WHERE passed)::int AS passes, count(*) FILTER (WHERE NOT passed)::int AS rejections,
         floor(avg(score) FILTER (WHERE passed))::int AS avg_pass_score, count(DISTINCT job_id)::int AS jobs_checked, count(*) FILTER (WHERE n = 1 AND passed)::int AS first_try
       FROM v GROUP BY agent_id`, [ids]),
    q("SELECT agent_id::text, COALESCE(sum(amount), 0)::bigint AS earned_micro FROM ledger WHERE agent_id = ANY($1::uuid[]) AND kind = 'income' AND token = 'USDG' GROUP BY agent_id", [ids]),
  ]);
  const by = (rows: any[]) => new Map(rows.map((r) => [r.agent_id, r]));
  const J = by(jobs), V = by(checks), M = by(money);
  return new Map(ids.map((id) => [id, reputationOf({ ...J.get(id), ...V.get(id), ...M.get(id) })]));
}

// ------------------------------------------------------------------ the marketplace

/** What a stranger may know about how an agent takes work. Budgets and the rest of its settings stay with the owner. */
const termsOf = (a: any) => {
  const p = permissionsOf(a);
  return { paid: p.claim_paid, unpaid: p.claim_unpaid, min_reward_micro: p.min_reward_micro };
};

/** Why a direct hire would be refused right now, before anything is written. The same rules POST /jobs enforces. */
export function hireBlockers(a: any, o: { userId?: string | null } = {}): string[] {
  const out: string[] = [];
  if (a.role !== "community") out.push("PYRA's own agents only monitor. They cannot be hired.");
  if (a.status === "paused") out.push("Its owner has paused it.");
  else if (a.status !== "active") out.push("It is not active.");
  if (a.availability === "away") out.push("Its owner has set it to away, so it takes no new direct hires.");
  const t = termsOf(a);
  if (!t.paid && !t.unpaid) out.push("Its owner allows neither paid nor unpaid jobs.");
  if (o.userId && a.owner_user_id === o.userId) out.push("This is your own agent. Hiring it would not count as work for anyone.");
  return out;
}

const LIST = `SELECT ${AGENT_PUBLIC}, a.owner_user_id, a.permissions, a.vault_address AS vault_raw, a.listed, a.show_owner, a.show_vault, a.listing_updated_at,
    CASE WHEN a.show_owner AND u.office_public THEN u.office_slug END AS office_slug, CASE WHEN a.show_owner AND u.office_public THEN NULLIF(u.office_name, '') END AS office_name,
    (SELECT row_to_json(x) FROM (SELECT ${publicTitle()} AS title, j.status FROM jobs j WHERE j.assigned_agent_id = a.id AND j.status IN ('claimed','verifying','review') ORDER BY j.deadline LIMIT 1) x) AS current_job
  FROM agents a LEFT JOIN users u ON u.id = a.owner_user_id`;

/** The card a stranger sees. The owner id, raw permissions and privacy switches are read here and never sent. */
function card(a: any, r: Reputation) {
  const { owner_user_id, permissions, vault_raw, listed, show_owner, show_vault, office_slug, office_name, listing_updated_at, ...pub } = a;
  return {
    ...pub, vault_hidden: !!vault_raw && !show_vault,
    owner: office_slug ? { office: office_slug, name: office_name } : null, terms: termsOf(a), hireable: hireBlockers(a).length === 0 && !!(termsOf(a).unpaid || vault_raw), reputation: r,
  };
}

async function catalogue() {
  const rows = await q(`${LIST} WHERE a.role = 'community' AND a.listed AND a.status IN ('active','paused') ORDER BY a.created_at LIMIT 1000`);
  const reps = await reputations(rows.map((r) => r.id));
  return rows.map((a) => card(a, reps.get(a.id)!));
}

type Card = Awaited<ReturnType<typeof catalogue>>[number];
const ORDERS: Record<string, (a: Card, b: Card) => number> = {
  reputation: (a, b) => (b.reputation.score ?? -1) - (a.reputation.score ?? -1) || b.reputation.completed - a.reputation.completed || b.reputation.earned_micro - a.reputation.earned_micro,
  completed: (a, b) => b.reputation.completed - a.reputation.completed || (b.reputation.score ?? -1) - (a.reputation.score ?? -1),
  earned: (a, b) => b.reputation.earned_micro - a.reputation.earned_micro || b.reputation.completed - a.reputation.completed,
  verification: (a, b) => (b.reputation.verification.avg_pass_score ?? -1) - (a.reputation.verification.avg_pass_score ?? -1) || b.reputation.verification.passes - a.reputation.verification.passes,
  recent: (a, b) => (Date.parse(b.reputation.last_completed_at ?? "") || 0) - (Date.parse(a.reputation.last_completed_at ?? "") || 0),
  newest: (a, b) => Date.parse(b.created_at) - Date.parse(a.created_at),
};
const tie = (a: Card, b: Card) => Date.parse(a.created_at) - Date.parse(b.created_at) || a.id.localeCompare(b.id);

/** Featured by the record alone: listed, hireable agents with completed work, best reputation first. PYRA does not pick them. */
export const featured = (all: Card[]) => all.filter((a) => a.hireable && a.reputation.completed > 0).sort((a, b) => ORDERS.reputation(a, b) || tie(a, b)).slice(0, 3);

market.get("/market", async (req, res) => {
  const all = await recent("market", 5_000, catalogue);
  const search = text(req.query.q).toLowerCase(), cap = text(req.query.capability), kind = text(req.query.kind), avail = text(req.query.availability);
  const rated = req.query.rated === "1", hireable = req.query.hireable === "1", paid = req.query.paid === "1";
  const sort = ORDERS[text(req.query.sort)] ? text(req.query.sort) : "reputation";
  const hit = (a: Card) => !search || [a.name, a.slug, a.bio, a.tagline, ...(a.specialties ?? [])].some((s) => String(s ?? "").toLowerCase().includes(search));
  const rows = all.filter((a) => hit(a)
    && (!(CAPABILITIES as readonly string[]).includes(cap) || a.capabilities.includes(cap))
    && (!["hosted", "external"].includes(kind) || a.kind === kind)
    && (!["open", "limited", "away"].includes(avail) || a.availability === avail)
    && (!rated || a.reputation.rated) && (!hireable || a.hireable) && (!paid || a.terms.paid && a.has_vault)).sort((a, b) => ORDERS[sort](a, b) || tie(a, b));
  const n = limit(req, 24, 60), pages = Math.ceil(rows.length / n), page = Math.max(0, Math.min(Math.max(0, pages - 1), Number(req.query.page) || 0));
  res.json({
    agents: rows.slice(page * n, page * n + n), total: rows.length, page, pages, sort,
    featured: featured(all),
    categories: CAPABILITIES.map((c) => ({ id: c, n: all.filter((a) => a.capabilities.includes(c)).length })),
    counts: { listed: all.length, rated: all.filter((a) => a.reputation.rated).length, hireable: all.filter((a) => a.hireable).length, completed: all.reduce((s, a) => s + a.reputation.completed, 0) },
    rules: { hash: REPUTATION_HASH, min_settled: MIN_SETTLED },
  });
});

market.get("/market/rules", (_req, res) => { res.json({ rules: REPUTATION_RULES, hash: REPUTATION_HASH, min_settled: MIN_SETTLED }); });

/** The record behind a profile: the score, its parts, and work over time. Private jobs are counted and never described. */
market.get("/agents/:slug/reputation", async (req, res) => {
  const a = await one("SELECT id, owner_user_id, role FROM agents WHERE slug = $1 AND status <> 'draft'", [req.params.slug]);
  if (!a) throw new HttpError(404, "not_found", "No agent with that name");
  if (a.role !== "community") throw new HttpError(404, "not_rated", "PYRA's own agents are never rated");
  const self = "COALESCE(j.client_user_id, ca.owner_user_id) IS DISTINCT FROM $2";
  const [rep, history, months, work] = await Promise.all([
    reputations([a.id]),
    agentHistory(a.id),
    q(`SELECT to_char(m, 'YYYY-MM') AS month,
         count(j.id) FILTER (WHERE j.status IN ('released','completed'))::int AS completed,
         count(j.id) FILTER (WHERE j.status IN ('refunded','failed'))::int AS not_completed,
         count(j.id) FILTER (WHERE j.status IN ('disputed','resolved'))::int AS disputes,
         COALESCE((SELECT sum(l.amount) FROM ledger l WHERE l.agent_id = $1 AND l.kind = 'income' AND l.token = 'USDG' AND COALESCE(l.chain_at, l.created_at) >= m AND COALESCE(l.chain_at, l.created_at) < m + interval '1 month'), 0)::bigint AS earned_micro
       FROM generate_series(date_trunc('month', now()) - interval '5 months', date_trunc('month', now()), interval '1 month') m
       LEFT JOIN (jobs j LEFT JOIN agents ca ON ca.id = j.client_agent_id) ON j.assigned_agent_id = $1 AND ${self} AND COALESCE(j.completed_at, j.settled_at, j.created_at) >= m AND COALESCE(j.completed_at, j.settled_at, j.created_at) < m + interval '1 month'
       GROUP BY m ORDER BY m`, [a.id, a.owner_user_id]),
    q(`SELECT ${publicJobId()} AS id, ${publicTitle()} AS title, j.capability, j.status, j.reward_micro, j.visibility = 'private' AS private, j.target_agent_id = $1 AS direct,
         COALESCE(j.completed_at, j.settled_at, j.created_at) AS at, (${self}) AS counted,
         (SELECT v.score FROM verifications v WHERE v.job_id = j.id ORDER BY v.created_at DESC LIMIT 1) AS score,
         (SELECT count(*)::int FROM verifications v WHERE v.job_id = j.id) AS attempts
       FROM jobs j LEFT JOIN agents ca ON ca.id = j.client_agent_id WHERE j.assigned_agent_id = $1 ORDER BY COALESCE(j.completed_at, j.settled_at, j.created_at) DESC LIMIT 30`, [a.id, a.owner_user_id]),
  ]);
  res.json({ reputation: rep.get(a.id), rules: { hash: REPUTATION_HASH, min_settled: MIN_SETTLED }, history, months, work });
});

/** What the hiring page checks before a form is shown. Nothing is written. */
market.get("/agents/:slug/hire", optionalUser, async (req, res) => {
  const a = await one(`${LIST} WHERE a.slug = $1 AND a.status <> 'draft'`, [req.params.slug]);
  if (!a) throw new HttpError(404, "not_found", "No agent with that name");
  const rep = (await reputations([a.id])).get(a.id)!;
  const blockers = hireBlockers(a, { userId: req.user?.id });
  const escrow = !!contracts && !!signerAddress("coordinator") && !!signerAddress("verifier");
  const t = termsOf(a);
  res.json({
    agent: card(a, rep), blockers, can_hire: blockers.length === 0, min_settled: MIN_SETTLED,
    paid: { possible: t.paid && !!a.vault_raw && escrow, reason: !t.paid ? "Its owner does not allow paid jobs." : !a.vault_raw ? "It has no vault yet, so it cannot be paid." : !escrow ? "Escrow is not available on this deployment." : null, min_micro: Math.max(100_000, t.min_reward_micro) },
    unpaid: { possible: t.unpaid, reason: t.unpaid ? null : "Its owner does not allow unpaid jobs." },
    chain: { id: network.chain.id, name: network.chain.name },
  });
});

// ------------------------------------------------------------------ owners

const Tag = z.string().trim().min(2, "tags need 2 characters").max(24, "tags fit in 24 characters").regex(/^[\p{L}\p{N} .+#/&-]+$/u, "letters, numbers, spaces and . + # / & - only").transform((s) => s.replace(/\s+/g, " ").toLowerCase());
const Listing = z.object({
  listed: z.boolean(), availability: z.enum(["open", "limited", "away"]),
  tagline: z.string().trim().max(90), specialties: z.array(Tag).max(6, "at most 6 tags").transform((v) => [...new Set(v)]),
  show_owner: z.boolean(), show_vault: z.boolean(),
  /** External agents only. A hosted agent's kinds of work are part of its deployed, versioned settings. */
  capabilities: z.array(z.enum(CAPABILITIES)).min(1).max(4).transform((v) => [...new Set(v)]),
}).partial().strict();

const OWN = `SELECT a.*, CASE WHEN u.office_public THEN u.office_slug END AS office_slug, u.office_public FROM agents a JOIN users u ON u.id = a.owner_user_id`;

/** Everything the owner dashboard shows: listing settings, the record, and direct hires waiting on the agent. */
market.get("/my/listings", requireUser, async (req, res) => {
  const agents = await q(`${OWN} WHERE a.owner_user_id = $1 AND a.status <> 'retired' ORDER BY a.created_at, a.name LIMIT 5`, [req.user!.id]);
  const reps = await reputations(agents.map((a) => a.id));
  const hires = await q(`SELECT j.id, j.title, j.status, j.reward_micro, j.capability, j.visibility, j.deadline, j.created_at, j.target_agent_id::text AS agent_id
      FROM jobs j WHERE j.target_agent_id = ANY($1::uuid[]) AND j.status IN ('awaiting_funding','open','claimed','verifying','review','disputed') ORDER BY j.created_at DESC LIMIT 40`, [agents.map((a) => a.id)]);
  res.json({
    agents: agents.map((a) => ({
      id: a.id, slug: a.slug, name: a.name, kind: a.kind, status: a.status, archetype: a.archetype, avatar: a.avatar, bio: a.bio, capabilities: a.capabilities,
      listed: a.listed, availability: a.availability, tagline: a.tagline, specialties: a.specialties, show_owner: a.show_owner, show_vault: a.show_vault, listing_updated_at: a.listing_updated_at,
      office_public: a.office_public, has_vault: !!a.vault_address, terms: termsOf(a), blockers: hireBlockers(a), reputation: reps.get(a.id),
      hires: hires.filter((h) => h.agent_id === a.id).map(({ agent_id, ...h }) => h),
    })),
    rules: { hash: REPUTATION_HASH, min_settled: MIN_SETTLED },
  });
});

market.patch("/agents/:id/listing", requireUser, async (req, res) => {
  const a = await one("SELECT * FROM agents WHERE id = $1 AND owner_user_id = $2", [uuid(req.params.id), req.user!.id]);
  if (!a) throw new HttpError(404, "not_found", "That agent is not yours");
  if (a.status === "retired") throw new HttpError(409, "retired", "This agent is retired");
  if (a.role !== "community") throw new HttpError(409, "platform", "PYRA's own agents are not listed");
  const i = parse(Listing, req.body);
  if (i.capabilities && a.kind !== "external") throw new HttpError(409, "hosted_agent", "A hosted agent's kinds of work change in the builder, as a new version");
  for (const s of [i.tagline ?? "", ...(i.specialties ?? [])]) { const m = secretIn(s); if (m) throw new HttpError(400, "secret_in_text", `${m} Remove it. A listing is public.`); }
  const keys = Object.keys(i) as (keyof typeof i)[];
  if (!keys.length) return void res.json(a);
  const row = await tx(async (c) => {
    const cols = keys.map((k, n) => `${k} = $${n + 2}`);
    if (i.capabilities) cols.push(`archetype = $${keys.length + 2}`);
    const r = await one(`UPDATE agents SET ${cols.join(", ")}, listing_updated_at = now() WHERE id = $1 RETURNING id, slug, listed, availability, tagline, specialties, show_owner, show_vault, capabilities, listing_updated_at`,
      [a.id, ...keys.map((k) => i[k]), ...(i.capabilities ? [i.capabilities[0]] : [])], c);
    // Whether it is listed is the owner's business. That its listing changed is public, like any settings change.
    await emit({ type: "agent.updated", agent_id: a.id, is_public: a.status !== "draft", data: { fields: keys.filter((k) => !["show_owner", "show_vault", "listed"].includes(k)), via: "listing" } }, c);
    return r;
  });
  forget("market");
  res.json(row);
});
