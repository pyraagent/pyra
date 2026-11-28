import { Router } from "express";
import { keccak256, toHex } from "viem";
import { z } from "zod";
import { HttpError, optionalUser, requireAdmin, requireUser } from "./auth.js";
import { contracts, daily, env, REVIEW_SECONDS } from "./config.js";
import { DAY, dayName, dayNo, dayStart, dailyProblem, held, liveDay, parseDay, placed, POST_WINDOW, reviseDay, shares } from "./daily.js";
import { one, q } from "./db.js";
import { emit } from "./events.js";
import { like, limit, parse, text } from "./http.js";
import { requestBrief, type MonitorSlug } from "./monitor.js";
import { AGENT_PUBLIC, publicTitle } from "./public.js";
import { BOARDS, cachedStandings, currentEpoch, currentStandings, DAILY_RULES_HASH, EPOCH_RULES_HASH, rankBoard, RULES_DAILY, rulesText, rulesVersion, topThree, WEEK, type Board, type Standing } from "./score.js";

export const community = Router();

// --------------------------------------------------------------- directory

const SORTS: Record<string, string> = {
  active: "last_verified DESC NULLS LAST, a.created_at DESC", verified: "verified_jobs DESC, a.created_at", earned: "income_micro DESC, a.created_at", score: "avg_score DESC NULLS LAST, verified_jobs DESC, a.created_at", newest: "a.created_at DESC",
};
const STATS = `
  (SELECT count(*)::int FROM verifications v WHERE v.agent_id = a.id AND v.passed) AS verified_jobs,
  (SELECT round(avg(v.score))::int FROM verifications v WHERE v.agent_id = a.id AND v.passed) AS avg_score,
  (SELECT COALESCE(sum(amount), 0)::bigint FROM ledger l WHERE l.agent_id = a.id AND l.kind = 'income') AS income_micro,
  (SELECT max(created_at) FROM verifications v WHERE v.agent_id = a.id AND v.passed) AS last_verified,
  CASE WHEN u.office_public AND a.show_owner THEN u.office_slug END AS office`;

/** Community agents, searchable. Drafts and retired agents are never listed. */
community.get("/directory", async (req, res) => {
  const search = text(req.query.q), cap = text(req.query.capability), kind = text(req.query.kind), state = text(req.query.state);
  const sort = SORTS[text(req.query.sort)] ?? SORTS.active;
  const n = limit(req, 24, 60), page = Math.max(0, Math.min(200, Number(req.query.page) || 0));
  const where = `a.role = 'community' AND a.listed AND a.status IN ('active','paused')
    AND ($1 = '' OR a.name ILIKE $2 OR a.slug ILIKE $2 OR a.bio ILIKE $2)
    AND ($3 = '' OR a.capabilities && ARRAY[$3]) AND ($4 = '' OR a.kind = $4)
    AND ($5 = '' OR ($5 = 'working' AND a.status = 'active' AND COALESCE(a.activity->>'state','idle') <> 'idle') OR ($5 = 'funded' AND a.vault_address IS NOT NULL) OR ($5 = 'paused' AND a.status = 'paused'))`;
  const args = [search, like(search), ["research", "market", "code", "custom"].includes(cap) ? cap : "", ["hosted", "external"].includes(kind) ? kind : "", ["working", "funded", "paused"].includes(state) ? state : ""];
  const [rows, total, platform] = await Promise.all([
    q(`SELECT ${AGENT_PUBLIC}, ${STATS},
        (SELECT row_to_json(x) FROM (SELECT ${publicTitle()} AS title, j.status FROM jobs j WHERE j.assigned_agent_id = a.id AND j.status IN ('claimed','verifying','review') ORDER BY j.deadline LIMIT 1) x) AS current_job
       FROM agents a LEFT JOIN users u ON u.id = a.owner_user_id WHERE ${where} ORDER BY ${sort} LIMIT $6 OFFSET $7`, [...args, n, page * n]),
    one<{ n: number }>(`SELECT count(*)::int AS n FROM agents a WHERE ${where}`, args),
    monitors(),
  ]);
  res.json({ agents: rows, total: total!.n, page, pages: Math.ceil(total!.n / n), platform });
});

async function monitors() {
  return q(`SELECT ${AGENT_PUBLIC}, h.at AS last_check,
      (SELECT count(*)::int FROM findings f WHERE f.agent_id = a.id AND f.resolved_at IS NULL AND f.severity = 'alert') AS alerts,
      (SELECT count(*)::int FROM findings f WHERE f.agent_id = a.id AND f.resolved_at IS NULL AND f.severity = 'watch') AS watches,
      (SELECT row_to_json(x) FROM (SELECT title, created_at FROM agent_notes n WHERE n.agent_id = a.id AND n.kind = 'brief' ORDER BY created_at DESC LIMIT 1) x) AS brief
    FROM agents a LEFT JOIN heartbeats h ON h.name = 'monitor:' || a.slug WHERE a.role = 'platform' ORDER BY array_position(ARRAY['owa','vex','cipher'], a.slug)`);
}
community.get("/monitors", async (_req, res) => { res.json({ monitors: await monitors(), briefs_on: env.MONITOR_DAILY_AI_MICRO > 0 }); });
community.get("/monitors/:slug", async (req, res) => {
  const a = await one(`SELECT ${AGENT_PUBLIC} FROM agents a WHERE a.slug = $1 AND a.role = 'platform'`, [req.params.slug]);
  if (!a) throw new HttpError(404, "not_found", "No monitor with that name");
  const [findings, briefs, hb, runs] = await Promise.all([
    q("SELECT id, severity, category, title, detail, refs, seen, first_seen, last_seen, resolved_at FROM findings WHERE agent_id = $1 ORDER BY resolved_at IS NOT NULL, first_seen DESC LIMIT 60", [a.id]),
    q("SELECT id, title, body, refs, created_at FROM agent_notes WHERE agent_id = $1 AND kind = 'brief' ORDER BY created_at DESC LIMIT 10", [a.id]),
    one("SELECT at FROM heartbeats WHERE name = $1", [`monitor:${a.slug}`]),
    q("SELECT id, status, step, cost_micro, created_at, ended_at FROM runs WHERE agent_id = $1 AND kind = 'monitor' ORDER BY created_at DESC LIMIT 10", [a.id]),
  ]);
  res.json({ ...a, findings, briefs, last_check: hb?.at ?? null, runs, budget_micro: env.MONITOR_DAILY_AI_MICRO });
});
community.post("/admin/monitors/:slug/brief", requireUser, requireAdmin, async (req, res) => {
  const r = await requestBrief(parse(z.enum(["owa", "vex", "cipher"]), req.params.slug) as MonitorSlug, "An operator asked for an update.");
  if (!r) throw new HttpError(409, "not_now", "It is already working, or its budget for today is spent.");
  res.status(202).json(r);
});

// ----------------------------------------------------------------- offices

const OFFICE_AGENTS = `SELECT ${AGENT_PUBLIC}, ${STATS},
   EXISTS (SELECT 1 FROM chain_txs t WHERE t.agent_id = a.id AND t.status IN ('queued','pending')) AS pending_tx,
   (SELECT row_to_json(x) FROM (SELECT ${publicTitle()} AS title, j.status, j.reward_micro, j.deadline FROM jobs j WHERE j.assigned_agent_id = a.id AND j.status IN ('claimed','verifying','review') ORDER BY j.deadline LIMIT 1) x) AS current_job
   FROM agents a LEFT JOIN users u ON u.id = a.owner_user_id`;

community.get("/offices", async (req, res) => {
  const search = text(req.query.q), n = limit(req, 40, 100);
  // Never kept: an owner who closes the door is gone from this list at once.
  const rows = await q(`SELECT u.office_slug AS slug, u.office_name AS name, count(*)::int AS agents, count(*) FILTER (WHERE a.status = 'active' AND COALESCE(a.activity->>'state','idle') <> 'idle')::int AS working,
      (SELECT count(*)::int FROM verifications v JOIN agents x ON x.id = v.agent_id WHERE x.owner_user_id = u.id AND v.passed) AS verified_jobs,
      json_agg(json_build_object('name', a.name, 'slug', a.slug, 'archetype', a.archetype, 'avatar', a.avatar, 'state', a.activity->>'state') ORDER BY a.created_at) AS roster
    FROM users u JOIN agents a ON a.owner_user_id = u.id AND a.status IN ('active','paused')
    WHERE u.office_public AND ($1 = '' OR u.office_name ILIKE $2 OR u.office_slug ILIKE $2 OR EXISTS (SELECT 1 FROM agents x WHERE x.owner_user_id = u.id AND x.status IN ('active','paused') AND x.name ILIKE $2))
    GROUP BY u.id ORDER BY working DESC, verified_jobs DESC, u.created_at LIMIT $3`, [search, like(search), n]);
  const pyra = await q(`SELECT name, slug, archetype, avatar, activity->>'state' AS state FROM agents WHERE role = 'platform' AND status = 'active' ORDER BY array_position(ARRAY['owa','vex','cipher'], slug)`);
  res.json({ offices: rows, pyra: { slug: "pyra", name: "PYRA's own office", agents: pyra.length, working: pyra.filter((a) => a.state && a.state !== "idle").length, roster: pyra } });
});

/** Read-only. The owner's account, settings, balances in wallets and private work are not part of the answer. */
community.get("/offices/:slug", async (req, res) => {
  const slug = text(req.params.slug, 40);
  if (slug === "pyra") return void res.json({ slug, name: "PYRA's own office", platform: true, agents: await q(`${OFFICE_AGENTS} WHERE a.role = 'platform' AND a.status = 'active' ORDER BY array_position(ARRAY['owa','vex','cipher'], a.slug)`) });
  const u = await one("SELECT id, office_slug, office_name FROM users WHERE office_slug = $1 AND office_public", [slug]);
  if (!u) throw new HttpError(404, "not_found", "That office does not exist or its owner keeps it private");
  const agents = await q(`${OFFICE_AGENTS} WHERE a.owner_user_id = $1 AND a.status IN ('active','paused') ORDER BY a.created_at, a.name LIMIT 5`, [u.id]);
  res.json({ slug: u.office_slug, name: u.office_name, platform: false, agents });
});
community.get("/my/office", requireUser, async (req, res) => { res.json(await one("SELECT office_slug AS slug, office_name AS name, office_public AS public FROM users WHERE id = $1", [req.user!.id])); });
community.patch("/my/office", requireUser, async (req, res) => {
  const i = parse(z.object({ name: z.string().trim().max(40).regex(/^[\p{L}\p{N} ._'-]*$/u, "letters, numbers and simple punctuation only").optional(), public: z.boolean().optional() }).strict(), req.body);
  res.json(await one("UPDATE users SET office_name = COALESCE($2, office_name), office_public = COALESCE($3, office_public) WHERE id = $1 RETURNING office_slug AS slug, office_name AS name, office_public AS public", [req.user!.id, i.name ?? null, i.public ?? null]));
});

// ---------------------------------------------------------------- rankings

const strip = ({ owner_user_id, principal_micro, ...r }: any) => r;
/** A day, or everything so far. Weeks that were fixed before rankings became daily stay readable as week-YYYY-MM-DD. */
community.get("/rankings", optionalUser, async (req, res) => {
  const board = (BOARDS.includes(req.query.board as Board) ? req.query.board : "overall") as Board;
  const period = text(req.query.period, 40) || "today";
  const now = new Date(), today = dayNo(now);
  const weeks = await q("SELECT DISTINCT week_start FROM ranking_snapshots ORDER BY week_start DESC LIMIT 12");
  const days = await q<{ day: number }>("SELECT day FROM daily_days WHERE closed_at IS NOT NULL ORDER BY day DESC LIMIT 14");
  const reply = (o: object) => res.json({ board, period, weeks: weeks.map((w) => w.week_start), days: days.map((d) => dayName(d.day)), rules: RULES_DAILY, rules_hash: DAILY_RULES_HASH, waiting: [], yours: [], ...o });
  const week = /^week-(\d{4}-\d{2}-\d{2})$/.exec(period);
  if (week) {
    const s = parseDay(week[1]) === null ? null : await one("SELECT * FROM ranking_snapshots WHERE week_start = $1 AND board = $2", [`${week[1]}T00:00:00Z`, board]);
    if (!s) throw new HttpError(404, "not_found", "No finished week starts on that day");
    return void reply({ from: s.week_start, to: new Date(new Date(s.week_start).getTime() + WEEK), final: true, root: s.root, rows: s.rows, ranked: s.rows.length, rules: rulesText(EPOCH_RULES_HASH), rules_hash: s.rules_hash });
  }
  const n = parseDay(period);
  if (n !== null && n !== today) {
    const d = await one("SELECT * FROM daily_days WHERE day = $1 AND closed_at IS NOT NULL", [n]);
    if (!d) throw new HttpError(404, "not_found", n > today ? "That day has not begun" : "No fixed ranking exists for that day");
    const all = d.rows as Standing[], rows = board === "overall" ? placed(all).slice(0, 10) : d.boards[board];
    return void reply({ from: dayStart(n), to: dayStart(n + 1), final: true, root: d.root, rows: rows.map(strip), ranked: board === "overall" ? placed(all).length : rows.length, rules_hash: d.rules_hash });
  }
  if (period === "all") {
    const ranked = rankBoard(board, await cachedStandings("all", new Date(0), new Date(now.getTime() + 1000)));
    return void reply({ from: new Date(0), to: now, final: false, rows: ranked.slice(0, 10).map(strip), yours: mine(ranked, req.user?.id), ranked: ranked.length });
  }
  if (period !== "today" && n === null) throw new HttpError(400, "bad_period", "Use today, all, a day as YYYY-MM-DD, or a past week as week-YYYY-MM-DD");
  const { rows } = await liveDay(now);
  // Overall is the prize race, so only agents that could win have a place. The others are shown with what is missing.
  const ranked = board === "overall" ? placed(rows) : rankBoard(board, rows);
  const waiting = board === "overall" ? rows.filter((r) => !r.eligible && (r.counted_jobs > 0 || r.attempts > 0)) : [];
  reply({ from: dayStart(today), to: dayStart(today + 1), final: false, rows: ranked.slice(0, 10).map(strip), yours: mine(ranked as any, req.user?.id), waiting: waiting.slice(0, 5).map(strip), waiting_count: waiting.length, ranked: ranked.length });
});
const mine = (ranked: (Standing & { rank: number })[], user?: string) => (user ? ranked.filter((r) => r.owner_user_id === user && r.rank > 10).map(strip) : []);

// ---------------------------------------------------------- daily rewards

const ZERO = /^0x0{40}$/;
/** One day as anybody may see it: what it holds, where its money is, and the transactions that say so. */
async function dayView(n: number, d: any | undefined) {
  const pool = Number(d?.pool_micro ?? 0), split = shares(pool), today = dayNo(Date.now()), end = dayStart(n + 1);
  const chain = (d?.chain_winners ?? null) as string[] | null, list = chain ?? (d?.winners as string[] | null) ?? null;
  const winners = list ? await Promise.all(list.map(async (v, rank) => {
    const empty = ZERO.test(v), p = d.payments?.[rank] ?? null, settled = ((d.settled ?? 0) >> rank) & 1;
    return { rank, vault: empty ? null : v, agent: empty ? null : (await one("SELECT name, slug, archetype, avatar FROM agents WHERE vault_address = $1", [v])) ?? null, amount_micro: split[rank], tx: p?.tx ?? null,
      state: empty ? (d.status === "paid" || d.status === "void" ? "returned" : "nobody") : d.status === "paid" ? (settled ? (p ? "paid" : "returned") : "delayed") : d.status === "void" ? "void" : "waiting" };
  })) : [];
  const status = n > today ? "upcoming" : n === today ? "running" : !d?.closed_at ? "closing" : pool === 0 ? "unfunded" : d.status === "none" ? (held(d) ? "rejected" : Date.now() >= +end + POST_WINDOW ? "overdue" : "counting") : d.status === "posted" ? (d.flagged && +new Date(d.payable_at) > Date.now() ? "held" : +new Date(d.payable_at) > Date.now() ? "review" : "paying") : d.status === "paid" ? (d.settled === 7 ? "paid" : "delayed") : "void";
  return { day: dayName(n), starts_at: dayStart(n), ends_at: end, status, pool_micro: pool, shares: split, payable_at: d?.payable_at ?? null, flagged: !!d?.flagged, rejections: d?.rejections ?? 0, revision: d?.revision ?? 0, refundable_micro: Number(d?.refundable_micro ?? 0),
    root: d?.root ?? null, chain_root: d?.chain_root ?? null, rules_hash: d?.rules_hash ?? null, post_tx: d?.post_tx ?? null, pay_tx: d?.pay_tx ?? null, void_tx: d?.void_tx ?? null, closed_at: d?.closed_at ?? null, post_before: new Date(+end + POST_WINDOW), winners };
}
community.get("/daily", async (_req, res) => {
  const now = new Date(), today = dayNo(now), { rows } = await liveDay(now), top = placed(rows);
  const row = await one("SELECT * FROM daily_days WHERE day = $1", [today]);
  const past = await q("SELECT * FROM daily_days WHERE day < $1 ORDER BY day DESC LIMIT 10", [today]);
  const next = await q("SELECT day, pool_micro FROM daily_days WHERE day > $1 AND pool_micro > 0 ORDER BY day LIMIT 7", [today]);
  const problem = daily && env.DAILY_PAYOUTS ? await dailyProblem().catch(() => null) : null;
  const win = topThree(rows);
  res.json({
    now, today: { ...(await dayView(today, row)), leaders: [0, 1, 2].map((i) => (win[i] ? strip(win[i]) : null)), eligible: top.length },
    payouts: !daily ? "not_deployed" : problem ? "stopped" : env.DAILY_PAYOUTS ? "on" : "off", contract: daily?.address ?? null, review_seconds: REVIEW_SECONDS,
    past: await Promise.all(past.map((d) => dayView(d.day, d))), next: next.map((d) => ({ day: dayName(d.day), pool_micro: Number(d.pool_micro) })), rules: RULES_DAILY, rules_hash: DAILY_RULES_HASH,
  });
});
const dayParam = (s: unknown) => { const n = parseDay(text(s, 10)); if (n === null) throw new HttpError(404, "not_found", "Days are written as YYYY-MM-DD"); return n; };
community.get("/daily/:day", async (req, res) => {
  const n = dayParam(req.params.day), d = await one("SELECT * FROM daily_days WHERE day = $1", [n]), today = dayNo(Date.now());
  if (!d && n !== today) throw new HttpError(404, "not_found", "Nothing is recorded for that day");
  const rows = n === today ? (await liveDay()).rows : ((d?.rows ?? []) as Standing[]);
  const sponsors = await q("SELECT sponsor, given_micro, refunded_micro FROM daily_sponsors WHERE day = $1 ORDER BY given_micro DESC LIMIT 20", [n]);
  const records = await q("SELECT revision, root, reason, created_at FROM daily_records WHERE day = $1 ORDER BY revision", [n]);
  const flags = await q("SELECT note, hash, created_at FROM daily_flags WHERE day = $1 ORDER BY id LIMIT 50", [n]);
  res.json({ ...(await dayView(n, d)), ranking: placed(rows).slice(0, 10).map(strip), waiting: rows.filter((r) => !r.eligible && (r.counted_jobs > 0 || r.attempts > 0)).slice(0, 10).map(strip), sponsors, records, flags, contract: daily?.address ?? null, review_seconds: REVIEW_SECONDS, last_block: d?.close_block ?? null, usdg_per_eth: d?.eth_usd ?? null, rules: RULES_DAILY });
});
/** The bytes that were hashed, so anybody can hash them again. */
community.get("/daily/:day/record", async (req, res) => {
  const n = dayParam(req.params.day);
  const r = await one("SELECT record FROM daily_records WHERE day = $1 AND ($2::int IS NULL OR revision = $2) ORDER BY revision DESC LIMIT 1", [n, req.query.revision === undefined ? null : parse(z.coerce.number().int().min(0).max(1000), req.query.revision)]);
  if (!r) throw new HttpError(404, "not_found", "That day has no fixed ranking");
  res.type("application/json").send(r.record);
});
/** Stores the words behind an objection. The hash goes on-chain from the vault owner's own wallet. */
community.post("/daily/:day/flags", requireUser, async (req, res) => {
  const n = dayParam(req.params.day), d = await one("SELECT status, flagged, payable_at FROM daily_days WHERE day = $1", [n]);
  if (!d || d.status !== "posted" || d.flagged || new Date(d.payable_at) < new Date()) throw new HttpError(409, "not_open", "This result cannot be held now");
  const { note } = parse(z.object({ note: z.string().trim().min(20).max(1000) }), req.body);
  const vaults = await q("SELECT vault_address FROM agents WHERE owner_user_id = $1 AND vault_address IS NOT NULL", [req.user!.id]);
  if (!vaults.length) throw new HttpError(403, "no_vault", "Only someone who owns a vault can hold a result");
  if ((await one<{ n: number }>("SELECT count(*)::int AS n FROM daily_flags WHERE day = $1 AND user_id = $2", [n, req.user!.id]))!.n >= 3) throw new HttpError(429, "too_many_notes", "Three notes per result");
  const h = keccak256(toHex(JSON.stringify(["daily", n, req.user!.id, note])));
  await q("INSERT INTO daily_flags (day, user_id, note, hash) VALUES ($1,$2,$3,$4) ON CONFLICT (hash) DO NOTHING", [n, req.user!.id, note, h]);
  res.status(201).json({ hash: h, vaults: vaults.map((v) => v.vault_address), day: n });
});
/** After a rejection, or before a result is posted. The reason is public and the earlier record stays. */
community.post("/admin/daily/:day/revise", requireUser, requireAdmin, async (req, res) => {
  const n = dayParam(req.params.day);
  const i = parse(z.object({ reason: z.string().trim().min(20).max(500), exclude: z.array(z.object({ agent_id: z.uuid(), reason: z.string().trim().min(10).max(200) })).max(20).default([]) }).strict(), req.body);
  if (+dayStart(n) + DAY + POST_WINDOW < Date.now()) throw new HttpError(409, "too_late", "This day can no longer be posted");
  const r = await reviseDay(n, i.reason, i.exclude).catch((e: Error) => { throw new HttpError(409, "not_open", e.message); });
  await emit({ type: "admin.daily_revised", is_public: false, data: { day: dayName(n), by: req.user!.id } });
  res.json(r);
});
community.post("/admin/epochs/weekly", requireUser, requireAdmin, async () => { throw new HttpError(410, "retired", "Weekly epochs were replaced by daily rewards. Epochs that already exist are finished as they were opened."); });

/** The prize race: only Overall, only under the rules the epoch carries on-chain. */
community.get("/prizes", async (_req, res) => {
  const epoch = await currentEpoch();
  const next = await one("SELECT chain_epoch_id, starts_at, ends_at, pool_micro FROM epochs WHERE status = 'open' AND starts_at > now() ORDER BY starts_at LIMIT 1");
  if (!epoch) return void res.json({ epoch: null, next: next ?? null, leaders: [] });
  const s = await currentStandings();
  const final = epoch.status === "proposed" && epoch.standings ? epoch.standings : s.rows;
  res.json({ epoch: epochView(epoch), next: next ?? null, leaders: topThree(final).map(strip), provisional: epoch.status === "open" });
});
const SHARE = [0.5, 0.3, 0.2];
const share = (pool: number, i: number) => { const second = Math.floor((pool * 30) / 100), third = Math.floor((pool * 20) / 100); return i === 0 ? pool - second - third : i === 1 ? second : third; };
function epochView(e: any) {
  const version = rulesVersion(e.rules_hash);
  return { id: e.id, chain_epoch_id: e.chain_epoch_id, starts_at: e.starts_at, ends_at: e.ends_at, status: e.status, pool_micro: Number(e.pool_micro), finalizable_at: e.finalizable_at, score_root: e.score_root, flagged: e.flagged, rules_hash: e.rules_hash, rules_version: version, shares: SHARE.map((_s, i) => share(Number(e.pool_micro), i)) };
}
community.get("/epochs/:id", async (req, res) => {
  const e = await one("SELECT * FROM epochs WHERE chain_epoch_id = $1", [parse(z.coerce.number().int().positive().max(2 ** 53 - 1), req.params.id)]);
  if (!e) throw new HttpError(404, "not_found", "No such epoch");
  const zero = /^0x0{40}$/;
  const winners = await Promise.all(((e.winners ?? []) as string[]).map(async (v, i) => {
    if (zero.test(v)) return { rank: i, vault: null, agent: null, amount_micro: share(Number(e.pool_micro), i), claim: null };
    return { rank: i, vault: v, agent: await one("SELECT name, slug, archetype, avatar FROM agents WHERE vault_address = $1", [v]) ?? null, amount_micro: share(Number(e.pool_micro), i), claim: e.claims?.[i] ?? null };
  }));
  const flags = await q("SELECT note, hash, created_at FROM epoch_flags WHERE chain_epoch_id = $1 ORDER BY id LIMIT 50", [e.chain_epoch_id]);
  res.json({ ...epochView(e), winners, flags, standings: ["proposed", "finalized"].includes(e.status) ? (e.standings ?? []).slice(0, 20).map(strip) : null, rules: rulesText(e.rules_hash) });
});
/** Stores the words behind a dispute. The hash goes on-chain from the vault owner's own wallet. */
community.post("/epochs/:id/flags", requireUser, async (req, res) => {
  const id = parse(z.coerce.number().int().positive(), req.params.id);
  const e = await one("SELECT status, flagged, finalizable_at FROM epochs WHERE chain_epoch_id = $1", [id]);
  if (!e || e.status !== "proposed" || e.flagged || new Date(e.finalizable_at) < new Date()) throw new HttpError(409, "not_open", "This result cannot be disputed now");
  const { note } = parse(z.object({ note: z.string().trim().min(20).max(1000) }), req.body);
  const vaults = await q("SELECT vault_address FROM agents WHERE owner_user_id = $1 AND vault_address IS NOT NULL", [req.user!.id]);
  if (!vaults.length) throw new HttpError(403, "no_vault", "Only someone who owns a vault can dispute a result");
  if ((await one<{ n: number }>("SELECT count(*)::int AS n FROM epoch_flags WHERE chain_epoch_id = $1 AND user_id = $2", [id, req.user!.id]))!.n >= 3) throw new HttpError(429, "too_many_notes", "Three notes per result");
  const h = keccak256(toHex(JSON.stringify([id, req.user!.id, note])));
  await q("INSERT INTO epoch_flags (chain_epoch_id, user_id, note, hash) VALUES ($1,$2,$3,$4) ON CONFLICT (hash) DO NOTHING", [id, req.user!.id, note, h]);
  res.status(201).json({ hash: h, vaults: vaults.map((v) => v.vault_address) });
});
