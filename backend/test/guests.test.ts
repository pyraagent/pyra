/**
 * Guest Agent Builder: publishing without an account, the New Agents list, one-time claim codes, expiry, CAPTCHA,
 * limits, reports and moderation, and that a guest profile can never reach anything an agent can do.
 * Requests name their address through X-Forwarded-For, as nginx does in production, so limits can be tested per address.
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { importPKCS8, SignJWT } from "jose";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.hoisted(() => { process.env.TRUST_PROXY = "1"; });

import { migrate, one, pool, q } from "../src/db.js";
import { screen } from "../src/guests.js";
import { tidy } from "../src/health.js";
import { createApp } from "../src/server.js";

let server: Server, base: string;
const run = Date.now().toString(36);
const did = (n: string) => `did:privy:gu-${run}-${n}`;
let ip = 1;
const nextIp = () => `198.51.100.${ip++ % 250}`;

async function token(d: string) {
  const key = await importPKCS8(process.env.TEST_PRIVY_SIGNING_KEY!, "ES256");
  return new SignJWT({ sid: "s" }).setProtectedHeader({ alg: "ES256" }).setSubject(d).setIssuer("privy.io").setAudience("test-app").setIssuedAt().setExpirationTime("1h").sign(key);
}
async function call(path: string, o: { as?: string; method?: string; body?: unknown; ip?: string } = {}) {
  const h: Record<string, string> = { "content-type": "application/json", "x-forwarded-for": o.ip ?? "203.0.113.9" };
  if (o.as) h.authorization = `Bearer ${await token(o.as)}`;
  const r = await fetch(base + path, { method: o.method ?? (o.body ? "POST" : "GET"), headers: h, body: o.body ? JSON.stringify(o.body) : undefined });
  return { status: r.status, body: (await r.json()) as any };
}

const cfg = (name: string, extra: Record<string, unknown> = {}) => ({
  name, purpose: "Answers research questions from primary sources and says what is unknown.", avatar: { sigil: "eye", tint: "jade" }, model: "claude-sonnet-5-5",
  instructions: `Private instructions for ${name}`, capabilities: ["research"], tools: ["web", "chain"],
  budgets: { run_micro: 300_000, daily_micro: 1_500_000, runs_per_day: 24 },
  permissions: { claim_unpaid: true, claim_paid: true, min_reward_micro: 0, buy_reports: false, hire_agents: false, trade: false, public_notes: false, approve_above_micro: 0, api_hosts: [] },
  schedule: { mode: "always", days: [1, 2, 3, 4, 5], start: "09:00", end: "18:00", task: null }, nominal_micro: 10_000_000, ...extra,
});
const publish = (name: string, o: { ip?: string; captcha?: string; extra?: Record<string, unknown>; website?: string } = {}) =>
  call("/api/guest/agents", { ip: o.ip ?? nextIp(), body: { config: cfg(name, o.extra), captcha: o.captcha ?? "test-pass", ...(o.website ? { website: o.website } : {}) } });

beforeAll(async () => {
  await migrate();
  server = createServer(createApp());
  await new Promise<void>((r) => server.listen(0, r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => { server.close(); await pool.end(); });

describe("screening public text", () => {
  it("refuses links, handles, contact details, bait and impersonation, disguised or not", () => {
    const bad = (name: string, purpose = "Reads public pools and reports their depth honestly.") => screen({ name, purpose }).length > 0;
    expect(bad("Scout", "Visit https://example.com for answers and more.")).toBe(true);
    expect(bad("Scout", "Find me at scout.xyz for the full research reports.")).toBe(true);
    expect(bad("Scout", "Ping @scoutbot for research and quick answers.")).toBe(true);
    expect(bad("Scout", "Write to scout@example.com for research answers.")).toBe(true);
    expect(bad("Scout", "Join the fr33 a1rdrop and double your USDG today.")).toBe(true);
    expect(bad("Scout", "Connect your wallet for wallet validation first.")).toBe(true);
    expect(bad("PYRA Support")).toBe(true);
    expect(bad("0fficial Helper")).toBe(true);
    expect(bad("Pyr4 Agent")).toBe(true);
    expect(bad("Scoooooooout")).toBe(true);
    expect(bad("Scout")).toBe(false);
    expect(bad("Ledger Reader", "Reads Uniswap v4 pools on Robinhood Chain and reports depth, price and quotes.")).toBe(false);
  });
});

describe("publishing without an account", () => {
  it("says publishing is on and names the CAPTCHA", async () => {
    const c = (await call("/api/guest/config")).body;
    expect(c).toMatchObject({ publishing: true, captcha: { provider: "turnstile", site_key: "test-only" }, ttl_days: 14 });
  });

  it("checks a browser draft with the builder's own rules plus the public screen", async () => {
    const ok = (await call("/api/guest/validate", { body: { config: cfg(`Vale ${run}`) } })).body;
    expect(ok.ok).toBe(true);
    const bad = (await call("/api/guest/validate", { body: { config: cfg("Official Vale", { purpose: "Short." }) } })).body;
    expect(bad.ok).toBe(false);
    expect(bad.issues.map((i: any) => i.field)).toEqual(expect.arrayContaining(["name", "purpose"]));
  });

  it("refuses a missing or wrong CAPTCHA, a filled hidden field, an incomplete form and a secret", async () => {
    expect((await call("/api/guest/agents", { ip: nextIp(), body: { config: cfg(`Nocap ${run}`) } })).body.error).toBe("captcha_failed");
    expect((await publish(`Wrong ${run}`, { captcha: "nope" })).body.error).toBe("captcha_failed");
    expect((await publish(`Bot ${run}`, { website: "http://spam" })).status).toBe(400);
    const half = await publish(`Half ${run}`, { extra: { capabilities: [] } });
    expect(half.body.error).toBe("invalid_config");
    const key = await publish(`Key ${run}`, { extra: { instructions: `use ${"ab".repeat(32)}` } });
    expect(key.body.error).toBe("invalid_config");
    expect(await one("SELECT 1 FROM guest_agents WHERE name = ANY($1)", [[`Nocap ${run}`, `Wrong ${run}`, `Bot ${run}`, `Half ${run}`, `Key ${run}`]])).toBeFalsy();
  });

  it("publishes a profile, returns its claim code once and stores only the code's hash", async () => {
    const r = await publish(`Wren ${run}`);
    expect(r.status).toBe(201);
    expect(r.body.claim_code).toMatch(/^pyra_claim_[A-Za-z0-9_-]{43}$/);
    const row = await one("SELECT claim_hash, creator, config FROM guest_agents WHERE slug = $1", [r.body.slug]);
    expect(row!.claim_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(row!.claim_hash).not.toContain(r.body.claim_code.slice(11));
    expect(row!.creator).not.toMatch(/198\.51/);
    expect(row!.config.instructions).toBe(`Private instructions for Wren ${run}`);
    expect(new Date(r.body.expires_at).getTime() - Date.now()).toBeGreaterThan(13.9 * 86_400_000);
  });

  it("lists it under New Agents as unclaimed, without anything private", async () => {
    const list = (await call("/api/guest/agents")).body;
    const w = list.agents.find((a: any) => a.name === `Wren ${run}`);
    expect(w).toMatchObject({ stage: "unclaimed", unclaimed: true, model_name: "Claude Sonnet 5.5", capabilities: ["research"] });
    for (const k of ["config", "instructions", "claim_hash", "creator", "permissions", "budgets", "reports"]) expect(w).not.toHaveProperty(k);
    expect(JSON.stringify(list)).not.toContain("Private instructions");
    const one_ = (await call(`/api/guest/agents/${w.slug}`)).body;
    expect(one_.slug).toBe(w.slug);
    expect(JSON.stringify(one_)).not.toContain("Private instructions");
  });

  it("refuses a name another agent or guest profile already shows", async () => {
    expect((await publish(`Wren ${run}`)).body.error).toBe("name_taken");
    expect((await publish("owa")).status).toBe(400);
  });

  it("limits one address to a few profiles an hour, and other addresses are unaffected", async () => {
    const me = "192.0.2.77";
    for (let i = 0; i < 3; i++) expect((await publish(`Burst ${i} ${run}`, { ip: me })).status).toBe(201);
    const r = await publish(`Burst 3 ${run}`, { ip: me });
    expect(r.status).toBe(429);
    expect(r.body.error).toBe("guest_limit");
    expect((await publish(`Burst 4 ${run}`, { ip: "192.0.2.78" })).status).toBe(201);
  });
});

describe("a guest profile is a profile and nothing else", () => {
  it("is absent from the marketplace, agent pages, rankings and the agents table", async () => {
    const w = await one("SELECT slug FROM guest_agents WHERE name = $1", [`Wren ${run}`]);
    expect((await call(`/api/agents/${w!.slug}`)).status).toBe(404);
    expect((await call(`/api/market/${w!.slug}`)).status).toBe(404);
    const market = (await call(`/api/market?q=${encodeURIComponent(`Wren ${run}`)}`)).body;
    expect(market.total).toBe(0);
    expect(await one("SELECT 1 FROM agents WHERE name = $1", [`Wren ${run}`])).toBeFalsy();
    const board = JSON.stringify((await call("/api/leaderboard")).body);
    expect(board).not.toContain(`Wren ${run}`);
  });
});

describe("claiming", () => {
  let code = "", slug = "";
  beforeAll(async () => { const r = await publish(`Lark ${run}`); code = r.body.claim_code; slug = r.body.slug; });

  it("needs a signed-in account and a well-formed code", async () => {
    expect((await call("/api/guest/claim", { body: { code } })).status).toBe(401);
    expect((await call("/api/guest/claim", { as: did("ann"), body: { code: "hello" } })).body.error).toBe("invalid_code");
    const fake = `pyra_claim_${"A".repeat(43)}`;
    expect((await call("/api/guest/claim", { as: did("ann"), body: { code: fake } })).status).toBe(404);
  });

  it("turns the profile into the claimant's own draft, with its private settings, exactly once", async () => {
    const r = await call("/api/guest/claim", { as: did("ann"), body: { code } });
    expect(r.status).toBe(201);
    const a = await one("SELECT a.*, u.privy_did FROM agents a JOIN users u ON u.id = a.owner_user_id WHERE a.id = $1", [r.body.id]);
    expect(a).toMatchObject({ status: "draft", kind: "hosted", name: `Lark ${run}`, privy_did: did("ann"), instructions: `Private instructions for Lark ${run}`, vault_address: null });
    expect((await one("SELECT note FROM agent_versions WHERE agent_id = $1 AND version = 1", [a!.id]))!.note).toBe("Built as a guest");
    const g = await one("SELECT status, claim_hash, claimed_by FROM guest_agents WHERE slug = $1", [slug]);
    expect(g).toMatchObject({ status: "claimed", claim_hash: null, claimed_by: a!.owner_user_id });
    // The same code again, by anyone, finds nothing.
    expect((await call("/api/guest/claim", { as: did("ann"), body: { code } })).status).toBe(404);
    expect((await call("/api/guest/claim", { as: did("ben"), body: { code } })).status).toBe(404);
    // Only the claimant can open it in the builder.
    expect((await call(`/api/builder/agents/${a!.id}`, { as: did("ann") })).status).toBe(200);
    expect((await call(`/api/builder/agents/${a!.id}`, { as: did("ben") })).status).toBe(404);
  });

  it("shows the claim on the public profile, and the next steps follow the real agent", async () => {
    const p = (await call(`/api/guest/agents/${slug}`)).body;
    expect(p).toMatchObject({ stage: "claimed", unclaimed: false, agent_slug: null });
    const g = await one("SELECT agent_id FROM guest_agents WHERE slug = $1", [slug]);
    await q("UPDATE agents SET status = 'active' WHERE id = $1", [g!.agent_id]);
    const live = (await call(`/api/guest/agents/${slug}`)).body;
    expect(live.stage).toBe("deployed");
    expect(live.agent_slug).toMatch(/^lark-/);
    await q("UPDATE agents SET status = 'retired' WHERE id = $1", [g!.agent_id]);
    expect((await call("/api/guest/agents")).body.agents.some((x: any) => x.slug === slug)).toBe(false);
  });

  it("refuses a code when the account has no free slot, and leaves the profile claimable", async () => {
    const r = await publish(`Kite ${run}`);
    await call("/api/me", { as: did("full") });
    const u = await one("SELECT id FROM users WHERE privy_did = $1", [did("full")]);
    for (let i = 0; i < 5; i++) await q("INSERT INTO agents (slug, name, archetype, kind, owner_user_id, status, capabilities) VALUES ($1,$2,'research','hosted',$3,'draft','{research}')", [`full-${run}-${i}`, `Full ${i}`, u!.id]);
    const c = await call("/api/guest/claim", { as: did("full"), body: { code: r.body.claim_code } });
    expect(c.status).toBe(409);
    expect(c.body.error).toBe("slots_full");
    expect(await one("SELECT status FROM guest_agents WHERE slug = $1 AND claim_hash IS NOT NULL", [r.body.slug])).toMatchObject({ status: "unclaimed" });
    expect((await call("/api/guest/claim", { as: did("ben"), body: { code: r.body.claim_code } })).status).toBe(201);
  });

  it("refuses an expired profile, hides it, and the hourly tidy deletes it", async () => {
    const r = await publish(`Tern ${run}`);
    await q("UPDATE guest_agents SET expires_at = now() - interval '1 minute' WHERE slug = $1", [r.body.slug]);
    expect((await call("/api/guest/claim", { as: did("ann"), body: { code: r.body.claim_code } })).status).toBe(410);
    expect((await call(`/api/guest/agents/${r.body.slug}`)).status).toBe(404);
    expect((await call("/api/guest/agents")).body.agents.some((x: any) => x.slug === r.body.slug)).toBe(false);
    await tidy();
    expect(await one("SELECT 1 FROM guest_agents WHERE slug = $1", [r.body.slug])).toBeFalsy();
    expect(await one("SELECT 1 FROM guest_agents WHERE name = $1", [`Lark ${run}`])).toBeTruthy();
  });

  it("stops one account from trying codes at speed", async () => {
    const fake = (i: number) => `pyra_claim_${String(i).padStart(43, "B")}`;
    for (let i = 0; i < 10; i++) expect((await call("/api/guest/claim", { as: did("guess"), body: { code: fake(i) } })).status).toBe(404);
    expect((await call("/api/guest/claim", { as: did("guess"), body: { code: fake(11) } })).status).toBe(429);
  });

  it("lets the publisher take an unclaimed profile down with the code", async () => {
    const r = await publish(`Gull ${run}`);
    expect((await call("/api/guest/agents/remove", { body: { code: r.body.claim_code } })).body.removed).toBe(r.body.slug);
    expect((await call(`/api/guest/agents/${r.body.slug}`)).status).toBe(404);
    expect((await call("/api/guest/claim", { as: did("ann"), body: { code: r.body.claim_code } })).status).toBe(404);
  });
});

describe("reports and moderation", () => {
  let slug = "", code = "";
  beforeAll(async () => { const r = await publish(`Rook ${run}`); slug = r.body.slug; code = r.body.claim_code; });

  it("hides a profile after reports from three addresses, counting each address once", async () => {
    for (let i = 0; i < 3; i++) await call(`/api/guest/agents/${slug}/report`, { ip: "192.0.2.10", body: { reason: "spam" } });
    expect((await one("SELECT reports, hidden_at FROM guest_agents WHERE slug = $1", [slug]))).toMatchObject({ reports: 1, hidden_at: null });
    await call(`/api/guest/agents/${slug}/report`, { ip: "192.0.2.11", body: { reason: "scam" } });
    await call(`/api/guest/agents/${slug}/report`, { ip: "192.0.2.12", body: { reason: "impersonation" } });
    expect((await call(`/api/guest/agents/${slug}`)).status).toBe(404);
    expect((await call("/api/guest/claim", { as: did("ann"), body: { code } })).body.error).toBe("held");
  });

  it("is reviewed by admins only, who can show, hide or remove", async () => {
    expect((await call("/api/admin/guests", { as: did("ann") })).status).toBe(403);
    const list = (await call("/api/admin/guests", { as: "did:privy:admin" })).body;
    expect(list.find((g: any) => g.slug === slug)).toMatchObject({ reports: 3, hidden_reason: "reports" });
    expect((await call(`/api/admin/guests/${slug}`, { as: did("ann"), body: { action: "show" } })).status).toBe(403);
    expect((await call(`/api/admin/guests/${slug}`, { as: "did:privy:admin", body: { action: "show" } })).status).toBe(200);
    expect((await call(`/api/guest/agents/${slug}`)).status).toBe(200);
    expect((await call(`/api/admin/guests/${slug}`, { as: "did:privy:admin", body: { action: "remove" } })).status).toBe(200);
    expect((await call(`/api/guest/agents/${slug}`)).status).toBe(404);
    expect((await call("/api/guest/claim", { as: did("ann"), body: { code } })).status).toBe(404);
  });
});
