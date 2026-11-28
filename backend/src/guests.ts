import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { Router, type Request } from "express";
import { z } from "zod";
import { addVersion, AgentConfig, applyConfig, MODELS, review } from "./agents.js";
import { HttpError, requireAdmin, requireUser } from "./auth.js";
import { billingOn } from "./billing.js";
import { slugFor } from "./builder.js";
import { env } from "./config.js";
import { one, q, tx } from "./db.js";
import { parse } from "./http.js";

/**
 * Guest Agent Builder. Anyone can publish a public profile without signing in. It is a profile and nothing else:
 * guest profiles live in their own table, so they cannot run, take jobs, be paid, hold a vault, earn reputation or
 * appear in rankings. A one-time claim code turns one into an ordinary draft agent owned by whoever signs in with it.
 */
export const guests = Router();

const salt = env.GUEST_SALT ?? randomBytes(32).toString("hex");
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
/** Who published, as far as limits need to know: a keyed hash of the address. */
const creatorOf = (req: Request) => createHmac("sha256", salt).update(req.ip ?? "unknown").digest("hex").slice(0, 32);
const CODE = /^pyra_claim_[A-Za-z0-9_-]{43}$/;

export const captchaReady = () => env.GUEST_PUBLISHING && !!env.TURNSTILE_SITE_KEY && !!env.TURNSTILE_SECRET;

/** Cloudflare Turnstile. The test key exists only in tests, where "test-pass" is the one answer that passes. */
async function human(token: unknown, ip: string | undefined): Promise<boolean> {
  if (typeof token !== "string" || !token || token.length > 4096) return false;
  if (env.TURNSTILE_SECRET === "test-only") return token === "test-pass";
  const body = new URLSearchParams({ secret: env.TURNSTILE_SECRET!, response: token, idempotency_key: randomUUID() });
  if (ip) body.set("remoteip", ip);
  const r = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", { method: "POST", body, signal: AbortSignal.timeout(8_000) }).catch(() => null);
  if (!r?.ok) throw new HttpError(503, "captcha_unreachable", "The CAPTCHA could not be checked right now. Try again in a moment.");
  const j = (await r.json().catch(() => ({}))) as { success?: boolean; action?: string };
  return j.success === true && (!j.action || j.action === "guest_publish");
}

// ------------------------------------------------------------------ screening
// Public text is held to a stricter line than a private draft: no links, no contact details, no claims to be PYRA,
// no money bait. A profile that fails is refused with the reason, never silently changed.
const LEET: Record<string, string> = { "0": "o", "1": "i", "3": "e", "4": "a", "5": "s", "7": "t", "@": "a", $: "s", "!": "i" };
const plain = (s: string) => s.normalize("NFKC").toLowerCase().replace(/[013457@$!]/g, (c) => LEET[c] ?? c).replace(/[​-‏⁠﻿]/g, "");
const LINK = /(https?:\/\/|www\.|\b[a-z0-9-]+\.(com|io|xyz|net|org|app|gg|me|co|ai|fi|so|link|site|online|top|vip|cc|ru|cn|finance|money|club|pro)\b|t\.me\/|discord\.gg|(^|\s)@[a-z0-9_]{3,})/i;
const CONTACT = /[\w.+-]+@[\w-]+\.[a-z]{2,}|\+?\d[\d\s().-]{8,}\d/i;
const BAIT = /\b(airdrop|give ?away|free (tokens?|money|crypto|usdg|eth|nft)|pre-?sale|whitelist|claim (your|now|free)|guaranteed (profits?|returns?|gains?)|\d{2,4}x (gains?|returns?)|double your|send (me )?(eth|usdg|crypto|money|funds)|dm me|message me|contact me|wallet (validation|verification|sync)|seed phrase|private key|recovery phrase|connect your wallet)\b/;
const IMPERSONATE = /\b(pyra|official|admin|administrator|support|moderator|mod team|helpdesk|staff|robinhood|anthropic)\b/;
const ABUSE = /\b(n[i]gg|f[a]gg?ot|retard|kys|kill yourself|rape|nazi)/;
const NOISE = /(.)\1{6,}|[A-Z]{16,}/;

export interface Refusal { field: string; message: string }
/** Checks the public parts of a guest profile. Exported for tests. */
export function screen(c: { name: string; purpose: string }): Refusal[] {
  const out: Refusal[] = [];
  for (const [field, raw] of [["name", c.name], ["purpose", c.purpose]] as const) {
    const s = plain(raw);
    if (LINK.test(raw) || LINK.test(s)) out.push({ field, message: "Links and handles are not allowed on a guest profile." });
    else if (CONTACT.test(raw)) out.push({ field, message: "Email addresses and phone numbers are not allowed on a guest profile." });
    if (BAIT.test(s)) out.push({ field, message: "Giveaways, airdrops, returns and requests for funds or wallet details are not allowed." });
    if (ABUSE.test(s)) out.push({ field, message: "That wording is not allowed." });
    if (NOISE.test(raw)) out.push({ field, message: "Too many repeated or capital letters." });
  }
  if (IMPERSONATE.test(plain(c.name))) out.push({ field: "name", message: "A guest name cannot claim to be PYRA, staff, support or another company." });
  return out;
}

/** The builder's own checks, plus the public-text screen. A guest profile has to be complete to be published. */
function checkedConfig(raw: unknown) {
  const r = review(raw, { trading: env.TRADING_ENABLED, vault: false, billed: billingOn });
  // Screened even when the form is incomplete, so every problem shows at once.
  const raw_ = (raw ?? {}) as { name?: unknown; purpose?: unknown };
  const text = r.config ?? { name: typeof raw_.name === "string" ? raw_.name : "", purpose: typeof raw_.purpose === "string" ? raw_.purpose : "" };
  const seen = new Set(r.issues.map((i) => `${i.field}|${i.message}`));
  const issues = [...r.issues, ...screen(text).filter((x) => !seen.has(`${x.field}|${x.message}`)).map((x) => ({ ...x, level: "error" as const }))];
  return { config: r.config, issues };
}

// ------------------------------------------------------------------ what the public sees
const modelName = (id: string) => MODELS.find((m) => m.id === id)?.name ?? id;
const STAGE = `CASE WHEN g.status = 'unclaimed' THEN 'unclaimed'
  WHEN a.id IS NULL OR a.status = 'retired' THEN 'closed'
  WHEN a.status = 'draft' THEN 'claimed'
  WHEN a.vault_address IS NULL THEN 'deployed'
  WHEN NOT EXISTS (SELECT 1 FROM ledger l WHERE l.agent_id = a.id AND l.kind = 'deposit' AND l.token = 'USDG') THEN 'vault'
  ELSE 'funded' END`;
const SELECT = `SELECT g.slug, g.name, g.purpose, g.avatar, g.capabilities, g.model, g.tools, g.created_at, g.expires_at, g.claimed_at,
  ${STAGE} AS stage, CASE WHEN a.status IN ('active','paused') THEN a.slug END AS agent_slug
  FROM guest_agents g LEFT JOIN agents a ON a.id = g.agent_id`;
/** Visible: not hidden, not removed, unclaimed and not expired, or claimed into an agent that still exists. */
const VISIBLE = `g.hidden_at IS NULL AND g.status <> 'removed' AND (g.status = 'claimed' OR g.expires_at > now())`;
const shape = (r: any) => ({ ...r, model_name: modelName(r.model), unclaimed: r.stage === "unclaimed" });

guests.get("/guest/config", (_req, res) => {
  res.json({
    publishing: captchaReady(), reason: captchaReady() ? null : env.GUEST_PUBLISHING ? "The CAPTCHA is not set up on this server yet, so guest profiles cannot be published." : "Guest publishing is switched off on this server.",
    captcha: captchaReady() ? { provider: "turnstile", site_key: env.TURNSTILE_SITE_KEY } : null,
    ttl_days: env.GUEST_TTL_DAYS, per_hour: env.GUEST_PER_HOUR, per_day: env.GUEST_PER_DAY,
  });
});

/** The builder's checks for a draft that lives only in the visitor's browser. */
guests.post("/guest/validate", (req, res) => {
  const { issues } = checkedConfig(req.body?.config);
  res.json({ ok: !issues.some((i) => i.level === "error"), issues });
});

guests.get("/guest/agents", async (req, res) => {
  const page = parse(z.coerce.number().int().min(0).max(50).default(0), req.query.page);
  const [rows, n] = await Promise.all([
    q(`${SELECT} WHERE ${VISIBLE} AND (a.id IS NULL OR a.status <> 'retired') ORDER BY g.created_at DESC, g.id LIMIT 24 OFFSET $1`, [page * 24]),
    one<{ unclaimed: number; claimed: number }>(`SELECT count(*) FILTER (WHERE g.status = 'unclaimed')::int AS unclaimed, count(*) FILTER (WHERE g.status = 'claimed')::int AS claimed FROM guest_agents g LEFT JOIN agents a ON a.id = g.agent_id WHERE ${VISIBLE} AND (a.id IS NULL OR a.status <> 'retired')`),
  ]);
  res.json({ agents: rows.map(shape), counts: n, pages: Math.ceil((n!.unclaimed + n!.claimed) / 24), ttl_days: env.GUEST_TTL_DAYS });
});

guests.get("/guest/agents/:slug", async (req, res) => {
  const r = await one(`${SELECT} WHERE g.slug = $1 AND ${VISIBLE}`, [String(req.params.slug).slice(0, 80)]);
  if (!r) throw new HttpError(404, "not_found", "No such profile. Unclaimed profiles are removed when they expire.");
  res.json(shape(r));
});

// ------------------------------------------------------------------ publishing
const Publish = z.object({ config: z.unknown(), captcha: z.string().max(4096).optional(), website: z.string().max(200).optional() }).strict();

guests.post("/guest/agents", async (req, res) => {
  if (!captchaReady()) throw new HttpError(503, "guest_publishing_off", env.GUEST_PUBLISHING ? "The CAPTCHA is not set up on this server yet, so guest profiles cannot be published." : "Guest publishing is switched off on this server.");
  const i = parse(Publish, req.body);
  // A hidden field people never see. Anything typed into it came from a script.
  if (i.website) throw new HttpError(400, "rejected", "This profile could not be published.");
  const creator = creatorOf(req);
  const used = (await one<{ hour: number; day: number; all: number }>(
    `SELECT count(*) FILTER (WHERE creator = $1 AND created_at > now() - interval '1 hour')::int AS hour,
            count(*) FILTER (WHERE creator = $1)::int AS day, count(*)::int AS all
       FROM guest_agents WHERE created_at > now() - interval '1 day'`, [creator]))!;
  if (used.hour >= env.GUEST_PER_HOUR || used.day >= env.GUEST_PER_DAY) throw new HttpError(429, "guest_limit", `Up to ${env.GUEST_PER_HOUR} guest profiles an hour and ${env.GUEST_PER_DAY} a day can be published from one connection. Sign in to build without this limit.`);
  if (used.all >= env.GUEST_DAILY_MAX) throw new HttpError(429, "guest_daily_max", "Today's guest profiles are all used. Try again tomorrow, or sign in to build now.");
  const { config, issues } = checkedConfig(i.config);
  const errors = issues.filter((x) => x.level === "error");
  if (!config || errors.length) throw new HttpError(400, "invalid_config", errors.map((x) => `${x.field}: ${x.message}`).join("; "));
  // Checked last, so a broken form never spends a CAPTCHA answer.
  if (!(await human(i.captcha, req.ip))) throw new HttpError(400, "captcha_failed", "The CAPTCHA was not completed. Try it again.");
  const clash = await one(`SELECT 1 FROM agents WHERE lower(name) = lower($1) AND status <> 'retired' AND status <> 'draft'
    UNION ALL SELECT 1 FROM guest_agents g WHERE lower(g.name) = lower($1) AND ${VISIBLE} LIMIT 1`, [config.name]);
  if (clash) throw new HttpError(409, "name_taken", "Another agent already uses that name. Choose a different one.");

  const code = `pyra_claim_${randomBytes(32).toString("base64url")}`;
  const g = (await one(
    `INSERT INTO guest_agents (slug, name, purpose, avatar, capabilities, model, tools, config, claim_hash, expires_at, creator)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9, now() + make_interval(days => $10), $11) RETURNING slug, expires_at, created_at`,
    [slugFor(config.name), config.name, config.purpose, JSON.stringify(config.avatar), config.capabilities, config.model, config.tools, JSON.stringify(config), sha(code), env.GUEST_TTL_DAYS, creator]))!;
  // The code is shown once. Only its hash is kept, so PYRA cannot show it again.
  res.status(201).json({ slug: g.slug, claim_code: code, expires_at: g.expires_at, created_at: g.created_at });
});

/** The publisher can take a profile down with the same code, before anyone claims it. */
guests.post("/guest/agents/remove", async (req, res) => {
  const { code } = parse(z.object({ code: z.string().regex(CODE, "not a claim code") }).strict(), req.body);
  const g = await one("UPDATE guest_agents SET status = 'removed', claim_hash = NULL WHERE claim_hash = $1 AND status = 'unclaimed' RETURNING slug", [sha(code)]);
  if (!g) throw new HttpError(404, "invalid_code", "That code is not valid, or the profile was already claimed or removed.");
  res.json({ removed: g.slug });
});

const REASONS = ["spam", "scam", "impersonation", "offensive", "other"] as const;
const HIDE_AT = 3;
guests.post("/guest/agents/:slug/report", async (req, res) => {
  const { reason } = parse(z.object({ reason: z.enum(REASONS) }).strict(), req.body);
  const g = await one(`SELECT g.id FROM guest_agents g WHERE g.slug = $1 AND g.status = 'unclaimed' AND ${VISIBLE}`, [String(req.params.slug).slice(0, 80)]);
  if (!g) throw new HttpError(404, "not_found", "No such unclaimed profile");
  await tx(async (c) => {
    const added = await c.query("INSERT INTO guest_reports (guest_id, reporter, reason) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING", [g.id, creatorOf(req), reason]);
    if (!added.rowCount) return;
    // Enough people from different connections hide it until an admin decides.
    await c.query(`UPDATE guest_agents SET reports = reports + 1, hidden_at = CASE WHEN reports + 1 >= ${HIDE_AT} AND hidden_at IS NULL THEN now() ELSE hidden_at END,
      hidden_reason = CASE WHEN reports + 1 >= ${HIDE_AT} AND hidden_at IS NULL THEN 'reports' ELSE hidden_reason END WHERE id = $1`, [g.id]);
  });
  res.json({ ok: true });
});

// ------------------------------------------------------------------ claiming
// Wrong codes are counted per account, so a signed-in account cannot try codes at speed.
const misses = new Map<string, number[]>();
const MISSES_PER_HOUR = 10;
function missed(userId: string) {
  const now = Date.now(), m = (misses.get(userId) ?? []).filter((t) => now - t < 3_600_000);
  m.push(now); misses.set(userId, m);
  if (misses.size > 10_000) misses.clear();
}

guests.post("/guest/claim", requireUser, async (req, res) => {
  const u = req.user!;
  if ((misses.get(u.id) ?? []).filter((t) => Date.now() - t < 3_600_000).length >= MISSES_PER_HOUR) throw new HttpError(429, "too_many_claims", "Too many wrong codes. Try again in an hour.");
  const code = typeof req.body?.code === "string" ? req.body.code.trim() : "";
  if (!CODE.test(code)) { missed(u.id); throw new HttpError(400, "invalid_code", "That is not a claim code. It starts with pyra_claim_."); }
  try {
    const out = await tx(async (c) => {
      const g = (await c.query("SELECT * FROM guest_agents WHERE claim_hash = $1 FOR UPDATE", [sha(code)])).rows[0];
      if (!g) throw new HttpError(404, "invalid_code", "That code is not valid, or it was already used. Each code works once.");
      if (g.hidden_at) throw new HttpError(403, "held", "This profile is held for review, so it cannot be claimed right now.");
      if (new Date(g.expires_at).getTime() <= Date.now()) throw new HttpError(410, "expired", "This profile expired. Build it again; your settings may still be in this browser.");
      // Today's rules, not the ones in force when it was published.
      const r = review(g.config, { trading: env.TRADING_ENABLED, vault: false, billed: billingOn });
      if (!r.config) throw new HttpError(409, "outdated", "This profile's settings no longer fit the builder. Build it again.");
      const config = AgentConfig.parse(r.config);
      const a = (await c.query("INSERT INTO agents (slug, name, archetype, kind, owner_user_id, bio, status, capabilities) VALUES ($1,$2,$3,'hosted',$4,$5,'draft',$6) RETURNING id, slug, name",
        [slugFor(config.name), config.name, config.capabilities[0], u.id, config.purpose, config.capabilities])).rows[0];
      await addVersion(a.id, config, u.id, "Built as a guest", {}, c);
      await applyConfig(a.id, config, 1, c);
      await c.query("UPDATE guest_agents SET status = 'claimed', claim_hash = NULL, claimed_at = now(), claimed_by = $2, agent_id = $3 WHERE id = $1", [g.id, u.id, a.id]);
      return { agent: a, slug: g.slug, issues: r.issues };
    });
    misses.delete(u.id);
    res.status(201).json({ id: out.agent.id, name: out.agent.name, profile: out.slug, issues: out.issues });
  } catch (e) {
    if (e instanceof HttpError && e.code === "invalid_code") missed(u.id);
    if (/agent_slots_full/.test((e as Error).message)) throw new HttpError(409, "slots_full", "All five agent slots on your account are in use. Retire one, then claim this profile.");
    throw e;
  }
});

// ------------------------------------------------------------------ moderation
guests.get("/admin/guests", requireUser, requireAdmin, async (_req, res) => {
  res.json(await q(`SELECT g.slug, g.name, g.purpose, g.status, g.created_at, g.expires_at, g.hidden_at, g.hidden_reason, g.reports,
    (SELECT json_agg(json_build_object('reason', r.reason, 'at', r.created_at) ORDER BY r.created_at) FROM guest_reports r WHERE r.guest_id = g.id) AS report_list
    FROM guest_agents g WHERE g.status <> 'removed' AND (g.reports > 0 OR g.hidden_at IS NOT NULL OR g.created_at > now() - interval '2 days') ORDER BY g.hidden_at DESC NULLS LAST, g.reports DESC, g.created_at DESC LIMIT 200`));
});
guests.post("/admin/guests/:slug", requireUser, requireAdmin, async (req, res) => {
  const { action, reason } = parse(z.object({ action: z.enum(["hide", "show", "remove"]), reason: z.string().trim().max(200).default("") }).strict(), req.body);
  const slug = String(req.params.slug).slice(0, 80);
  const r = action === "hide" ? await one("UPDATE guest_agents SET hidden_at = now(), hidden_reason = $2 WHERE slug = $1 AND status <> 'removed' RETURNING slug", [slug, reason || "admin"])
    : action === "show" ? await one("UPDATE guest_agents SET hidden_at = NULL, hidden_reason = NULL WHERE slug = $1 AND status <> 'removed' RETURNING slug", [slug])
    : await one("UPDATE guest_agents SET status = 'removed', claim_hash = NULL WHERE slug = $1 AND status = 'unclaimed' RETURNING slug", [slug]);
  if (!r) throw new HttpError(404, "not_found", action === "remove" ? "No unclaimed profile by that name" : "No such profile");
  res.json({ ok: true });
});
