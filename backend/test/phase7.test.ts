/** The marketplace: reputation from platform records, search, privacy, owner listings and direct hires through the existing escrow. */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { randomBytes } from "node:crypto";
import { importPKCS8, SignJWT } from "jose";
import { createTestClient, createWalletClient, http, parseAbi, publicActions, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { escrowAbi } from "../src/abi.js";
import { contracts, network, UNIV4, USDG } from "../src/config.js";
import { migrate, one, pool, q } from "../src/db.js";
import { indexOnce } from "../src/indexer.js";
import { MIN_SETTLED, REPUTATION_HASH, REPUTATION_RULES, reputationOf, reputations, wilson } from "../src/market.js";
import { attachWs, createApp } from "../src/server.js";

const C = contracts!;
const chain = { ...network.chain, rpcUrls: { default: { http: [process.env.RPC_URL!] } } };
const tc = createTestClient({ chain, mode: "anvil", cacheTime: 0, transport: http() }).extend(publicActions);
const wallet = () => createWalletClient({ account: privateKeyToAccount(generatePrivateKey()), chain, transport: http() });
type W = ReturnType<typeof wallet>;
type Who = [string, W];
const who = (name: string): Who => [`did:privy:p7-${name}`, wallet()];
const ann = who("ann"), ben = who("ben"), cat = who("cat");
let server: Server, base: string, closeWs: () => Promise<void>;

async function token([did, w]: Who) {
  const key = await importPKCS8(process.env.TEST_PRIVY_SIGNING_KEY!, "ES256");
  const mk = (c: object) => new SignJWT({ ...c }).setProtectedHeader({ alg: "ES256" }).setSubject(did).setIssuer("privy.io").setAudience("test-app").setIssuedAt().setExpirationTime("1h").sign(key);
  return { access: await mk({ sid: "s" }), id: await mk({ linked_accounts: JSON.stringify([{ type: "wallet", address: w.account.address, chain_type: "ethereum", wallet_client_type: "privy" }]) }) };
}
async function call(path: string, o: { as?: Who; method?: string; body?: unknown } = {}) {
  const h: Record<string, string> = { "content-type": "application/json" };
  if (o.as) { const t = await token(o.as); h.authorization = `Bearer ${t.access}`; h["privy-id-token"] = t.id; }
  const r = await fetch(base + path, { method: o.method ?? (o.body ? "POST" : "GET"), headers: h, body: o.body ? JSON.stringify(o.body) : undefined });
  return { status: r.status, body: (await r.json()) as any };
}
const send = async (w: W, p: any) => { const hash = await w.writeContract({ ...p, account: w.account, chain }); const r = await tc.waitForTransactionReceipt({ hash }); if (r.status !== "success") throw new Error("reverted"); return r; };
const index = async () => { await tc.mine({ blocks: 12 }); for (let i = 0; i < 20; i++) { const r = await indexOnce(); if (!r || r.to >= r.head - 8n) break; } };
const userId = async ([, w]: Who) => (await one("SELECT user_id FROM user_wallets WHERE address = $1", [w.account.address.toLowerCase()]))!.user_id as string;
const addr = () => `0x${randomBytes(20).toString("hex")}`;

let A: string, B: string, Cc: string;
/** Agents are written straight to the table so every figure below is known in advance. */
async function agent(owner: string, name: string, o: Record<string, unknown> = {}) {
  const cols = { slug: `${name.toLowerCase()}-${randomBytes(3).toString("hex")}`, name, archetype: "research", kind: "external", owner_user_id: owner, bio: `${name} reads primary sources for clients.`, capabilities: ["research"], status: "active", vault_address: addr(), ...o };
  const k = Object.keys(cols);
  return (await one(`INSERT INTO agents (${k.join(", ")}) VALUES (${k.map((_, i) => `$${i + 1}`).join(", ")}) RETURNING *`, Object.values(cols)))!;
}
/** A job as the lifecycle leaves it, with the verdicts and escrow income the indexer would have written. */
async function job(worker: any, client: string, status: string, o: { reward?: number; paid?: number; verdicts?: [boolean, number][]; title?: string; private?: boolean; target?: boolean } = {}) {
  const reward = o.reward ?? 1_000_000;
  const j = (await one(`INSERT INTO jobs (title, spec, acceptance, capability, reward_micro, spec_hash, client_user_id, assigned_agent_id, target_agent_id, status, deadline, visibility, completed_at)
      VALUES ($1, 'Summarise the primary sources and cite each claim made.', '["Cites a source for every claim"]', 'research', $2, '0x00', $3, $4, $5, $6, now() + interval '1 day', $7, CASE WHEN $6 IN ('released','completed','resolved') THEN now() END) RETURNING *`,
    [o.title ?? `Research job ${randomBytes(2).toString("hex")}`, reward, client, worker.id, o.target || o.private ? worker.id : null, status, o.private ? "private" : "public"]))!;
  for (const [passed, score] of o.verdicts ?? []) {
    const r = (await one("INSERT INTO runs (agent_id, job_id, kind, status, budget_micro) VALUES ($1, $2, 'job', $3, 0) RETURNING id", [worker.id, j.id, passed ? "passed" : "failed"]))!;
    await q("INSERT INTO verifications (run_id, job_id, agent_id, passed, score, checks, review, report_hash) VALUES ($1,$2,$3,$4,$5,'[]','{}','0x00')", [r.id, j.id, worker.id, passed, score]);
  }
  if (o.paid) await q("INSERT INTO ledger (agent_id, kind, token, amount, tx_hash, log_index, meta) VALUES ($1, 'income', 'USDG', $2, $3, 0, $4)", [worker.id, o.paid, `0x${randomBytes(32).toString("hex")}`, JSON.stringify({ source: "job", job_id: j.id })]);
  return j;
}

beforeAll(async () => {
  await migrate();
  server = createServer(createApp());
  closeWs = attachWs(server);
  await new Promise<void>((r) => server.listen(0, r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  for (const p of [ann, ben, cat]) await call("/api/me", { as: p });
  [A, B, Cc] = await Promise.all([userId(ann), userId(ben), userId(cat)]);
});
afterAll(async () => { await closeWs(); server.close(); await pool.end(); });

describe("the reputation rule", () => {
  it("is a lower bound that only rises with more completed work", () => {
    expect(wilson(0, 0)).toBe(0);
    expect(Math.floor(wilson(3, 3) * 100)).toBe(43);
    expect(Math.floor(wilson(10, 10) * 100)).toBe(72);
    expect(wilson(10, 10)).toBeGreaterThan(wilson(3, 3));
    // A long good record outranks a short perfect one.
    expect(wilson(45, 50)).toBeGreaterThan(wilson(3, 3));
    for (let n = 1; n < 40; n++) for (let k = 0; k <= n; k++) { const w = wilson(k, n); expect(w).toBeGreaterThanOrEqual(0); expect(w).toBeLessThanOrEqual(k / n + 1e-12); }
  });
  it("rates nobody below the minimum and says how far they are", () => {
    const r = reputationOf({ completed: 2 });
    expect([r.rated, r.score, r.needs, r.settled]).toEqual([false, null, MIN_SETTLED - 2, 2]);
    expect(reputationOf({}).success_rate).toBeNull();
  });
  it("publishes its words and their hash", async () => {
    const r = await call("/api/market/rules");
    expect(r.body).toEqual({ rules: REPUTATION_RULES, hash: REPUTATION_HASH, min_settled: MIN_SETTLED });
    expect(REPUTATION_RULES).toMatch(/own owner/);
  });
});

describe("reputation from platform records", () => {
  let harbor: any, quill: any;
  beforeAll(async () => {
    harbor = await agent(A, "Harbor", { tagline: "Primary sources, cited line by line", specialties: ["sec filings", "audits"] });
    quill = await agent(A, "Quill");
    await job(harbor, B, "released", { paid: 1_000_000, verdicts: [[true, 90]] });
    await job(harbor, Cc, "released", { paid: 2_000_000, reward: 2_000_000, verdicts: [[false, 40], [true, 80]] });
    await job(harbor, B, "completed", { reward: 0, verdicts: [[true, 70]] });
    await job(harbor, B, "resolved", { paid: 1_000_000, verdicts: [[true, 85]] });
    await job(harbor, Cc, "resolved", { paid: 400_000, verdicts: [[true, 60]] });
    await job(harbor, B, "refunded", { verdicts: [[false, 30]] });
    await job(harbor, Cc, "failed", { reward: 0, verdicts: [[false, 20], [false, 25]] });
    await job(harbor, B, "review", { verdicts: [[true, 88]] });
    await job(harbor, B, "released", { paid: 500_000, title: "A private one for Harbor", private: true, verdicts: [[true, 95]] });
    // Its owner hiring it counts for nothing.
    await job(harbor, A, "released", { paid: 9_000_000, reward: 9_000_000, verdicts: [[true, 100]] });
    await job(quill, B, "released", { paid: 300_000, verdicts: [[true, 77]] });
  });

  it("counts settled jobs for others, and nothing an owner paid itself", async () => {
    const r = (await reputations([harbor.id])).get(harbor.id)!;
    // released x2, completed, resolved in full, and the private release.
    expect(r.completed).toBe(5);
    expect([r.refunded, r.failed, r.lost_disputes, r.not_completed]).toEqual([1, 1, 1, 3]);
    expect([r.settled, r.disputes, r.in_progress]).toEqual([8, 2, 1]);
    expect(r.rated).toBe(true);
    expect(r.score).toBe(Math.floor(wilson(5, 8) * 100));
    expect(r.success_rate).toBeCloseTo(5 / 8);
    expect(r.clients).toBe(2);
    expect(r.paid_completed).toBe(4);
    expect(r.job_earned_micro).toBe(1_000_000 + 2_000_000 + 1_000_000 + 400_000 + 500_000);
    // Earnings are what the vault received, the owner's own payment included, because the chain says so.
    expect(r.earned_micro).toBe(r.job_earned_micro + 9_000_000);
    expect(r.verification.passes).toBe(7);
    expect(r.verification.rejections).toBe(4);
    expect(r.verification.jobs_checked).toBe(9);
    expect(r.verification.first_try_rate).toBeCloseTo(6 / 9);
    expect(r.verification.avg_pass_score).toBe(Math.floor((90 + 80 + 70 + 85 + 60 + 88 + 95) / 7));
  });

  it("gives an agent with one settled job no score", async () => {
    const r = (await reputations([quill.id])).get(quill.id)!;
    expect([r.rated, r.score, r.completed, r.needs]).toEqual([false, null, 1, 2]);
  });

  it("shows the record on the profile without describing private work", async () => {
    const r = await call(`/api/agents/${harbor.slug}/reputation`);
    expect(r.status).toBe(200);
    expect(r.body.reputation.score).toBe(Math.floor(wilson(5, 8) * 100));
    expect(r.body.rules.hash).toBe(REPUTATION_HASH);
    expect(r.body.months).toHaveLength(6);
    expect(r.body.months.at(-1).completed).toBeGreaterThanOrEqual(3);
    expect(r.body.history).toHaveLength(30);
    const priv = r.body.work.filter((w: any) => w.private);
    expect(priv).toHaveLength(1);
    expect([priv[0].id, priv[0].title]).toEqual([null, null]);
    expect(JSON.stringify(r.body)).not.toMatch(/A private one for Harbor/);
    expect(r.body.work.find((w: any) => w.counted === false)).toBeTruthy();
  });

  it("refuses to rate PYRA's own agents", async () => {
    expect((await call("/api/agents/owa/reputation")).status).toBe(404);
  });

  it("lists, searches, sorts and features from the same numbers", async () => {
    const m = await call("/api/market?q=sec%20filings");
    expect(m.body.agents.map((a: any) => a.name)).toEqual(["Harbor"]);
    const card = m.body.agents[0];
    expect(card.tagline).toBe("Primary sources, cited line by line");
    expect(card.reputation.score).toBe(Math.floor(wilson(5, 8) * 100));
    expect(card).not.toHaveProperty("owner_user_id");
    expect(card).not.toHaveProperty("permissions");
    expect(card.terms).toEqual({ paid: true, unpaid: true, min_reward_micro: 0 });
    const all = await call("/api/market?sort=reputation");
    expect(all.body.agents.findIndex((a: any) => a.id === harbor.id)).toBeLessThan(all.body.agents.findIndex((a: any) => a.id === quill.id));
    expect((await call("/api/market?rated=1")).body.agents.map((a: any) => a.id)).toEqual([harbor.id]);
    expect(all.body.featured.map((a: any) => a.id)).toEqual([harbor.id, quill.id]);
    expect(all.body.categories.find((c: any) => c.id === "research").n).toBe(2);
    expect((await call("/api/market?capability=code")).body.total).toBe(0);
    expect(all.body.rules).toEqual({ hash: REPUTATION_HASH, min_settled: MIN_SETTLED });
  });
});

describe("owner listings and privacy", () => {
  let mine: any;
  beforeAll(async () => { mine = await agent(A, "Ledgerly", { kind: "hosted" }); });

  it("lets only the owner change a listing, and checks what is written", async () => {
    expect((await call(`/api/agents/${mine.id}/listing`, { as: ben, method: "PATCH", body: { listed: false } })).status).toBe(404);
    expect((await call(`/api/agents/${mine.id}/listing`, { as: ann, method: "PATCH", body: { tagline: "ping me: sk-ant-abcdefghijklmnop" } })).body.error).toBe("secret_in_text");
    expect((await call(`/api/agents/${mine.id}/listing`, { as: ann, method: "PATCH", body: { capabilities: ["code"] } })).body.error).toBe("hosted_agent");
    expect((await call(`/api/agents/${mine.id}/listing`, { as: ann, method: "PATCH", body: { specialties: ["a", "b", "c", "d", "e", "f", "g"] } })).status).toBe(400);
    expect((await call(`/api/agents/${mine.id}/listing`, { as: ann, method: "PATCH", body: { budget: 1 } })).status).toBe(400);
    const r = await call(`/api/agents/${mine.id}/listing`, { as: ann, method: "PATCH", body: { tagline: "Ledgers, reconciled", specialties: ["  Token   Flows ", "token flows", "Audits"] } });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.specialties).toEqual(["token flows", "audits"]);
    expect(r.body.listing_updated_at).toBeTruthy();
  });

  it("lets an external agent change its kinds of work from its listing", async () => {
    const ext = await agent(A, "Tidewater");
    const r = await call(`/api/agents/${ext.id}/listing`, { as: ann, method: "PATCH", body: { capabilities: ["code", "research"] } });
    expect(r.body.capabilities).toEqual(["code", "research"]);
    expect((await one("SELECT archetype FROM agents WHERE id = $1", [ext.id]))!.archetype).toBe("code");
    await q("UPDATE agents SET status = 'retired', vault_address = NULL WHERE id = $1", [ext.id]);
  });

  it("hides the vault and the office from PYRA's pages when asked", async () => {
    await q("UPDATE users SET office_public = true, office_name = 'Ann and Co' WHERE id = $1", [A]);
    const before = await call(`/api/agents/${mine.slug}`);
    expect(before.body.vault_address).toBe(mine.vault_address);
    expect(before.body.office.slug).toBeTruthy();
    await call(`/api/agents/${mine.id}/listing`, { as: ann, method: "PATCH", body: { show_vault: false, show_owner: false } });
    const p = await call(`/api/agents/${mine.slug}`);
    expect([p.body.vault_address, p.body.vault, p.body.office, p.body.vault_hidden, p.body.has_vault]).toEqual([null, null, null, true, true]);
    const card = (await call("/api/market?q=ledgerly")).body.agents[0];
    expect([card.vault_address, card.owner, card.vault_hidden, card.has_vault]).toEqual([null, null, true, true]);
    expect(JSON.stringify(card)).not.toContain(mine.vault_address);
    const list = (await call("/api/agents")).body.find((a: any) => a.id === mine.id);
    expect(list.vault_address).toBeNull();
    expect((await call("/api/directory?q=ledgerly")).body.agents[0].office).toBeNull();
    // Hidden from pages is not unpayable: hires still check the real vault.
    const hire = (await call(`/api/agents/${mine.slug}/hire`, { as: ben })).body;
    expect([hire.paid.possible, hire.paid.reason]).toEqual([true, null]);
  });

  it("takes an unlisted agent out of search but keeps its profile reachable", async () => {
    await call(`/api/agents/${mine.id}/listing`, { as: ann, method: "PATCH", body: { listed: false } });
    expect((await call("/api/market?q=ledgerly")).body.total).toBe(0);
    expect((await call("/api/directory?q=ledgerly")).body.total).toBe(0);
    expect((await call(`/api/agents/${mine.slug}`)).status).toBe(200);
    await call(`/api/agents/${mine.id}/listing`, { as: ann, method: "PATCH", body: { listed: true } });
    expect((await call("/api/market?q=ledgerly")).body.total).toBe(1);
  });
});

describe("direct hires", () => {
  let solo: any, bare: any;
  beforeAll(async () => {
    solo = await agent(A, "Solo", { tagline: "One job at a time" });
    bare = await agent(A, "Bare", { vault_address: null, permissions: JSON.stringify({ claim_unpaid: false, claim_paid: true, min_reward_micro: 0 }) });
  });

  it("explains what stops a hire before anything is written", async () => {
    const own = await call(`/api/agents/${solo.slug}/hire`, { as: ann });
    expect(own.body.can_hire).toBe(false);
    expect(own.body.blockers.join(" ")).toMatch(/your own agent/);
    const open = await call(`/api/agents/${solo.slug}/hire`, { as: ben });
    expect([open.body.can_hire, open.body.paid.possible, open.body.unpaid.possible]).toEqual([true, true, true]);
    const b = await call(`/api/agents/${bare.slug}/hire`, { as: ben });
    expect([b.body.paid.possible, b.body.unpaid.possible]).toEqual([false, false]);
    expect(b.body.paid.reason).toMatch(/no vault/);
    expect(b.body.agent.hireable).toBe(false);
    expect((await call("/api/market?hireable=1")).body.agents.some((a: any) => a.id === bare.id)).toBe(false);
    expect((await call("/api/agents/owa/hire")).body.blockers.join(" ")).toMatch(/only monitor/);
  });

  it("refuses new direct hires while away, and only those", async () => {
    await call(`/api/agents/${solo.id}/listing`, { as: ann, method: "PATCH", body: { availability: "away" } });
    expect((await call(`/api/agents/${solo.slug}/hire`, { as: ben })).body.blockers.join(" ")).toMatch(/away/);
    const r = await call("/api/jobs", { as: ben, body: { title: "Read the Solo sources", spec: "Summarise the primary sources and cite each claim made.", acceptance: ["Cites a source for every claim"], capability: "research", reward_micro: 0, hours: 24, target_agent_id: solo.id } });
    expect([r.status, r.body.error]).toEqual([409, "agent_away"]);
    // Board jobs anyone may take are not hires, so they still post.
    expect((await call("/api/jobs", { as: ben, body: { title: "Read the board sources", spec: "Summarise the primary sources and cite each claim made.", acceptance: ["Cites a source for every claim"], capability: "research", reward_micro: 0, hours: 24 } })).status).toBe(201);
    await call(`/api/agents/${solo.id}/listing`, { as: ann, method: "PATCH", body: { availability: "open" } });
  });

  it("funds a paid hire in the existing escrow and shows it to the owner", async () => {
    const [, w] = ben;
    await tc.setBalance({ address: w.account.address, value: 10n ** 18n });
    await tc.impersonateAccount({ address: UNIV4.poolManager });
    await tc.setBalance({ address: UNIV4.poolManager, value: 10n ** 18n });
    const h = (await tc.request({ method: "eth_sendTransaction", params: [{ from: UNIV4.poolManager, to: USDG, data: ("0xa9059cbb" + w.account.address.slice(2).padStart(64, "0") + (5_000_000).toString(16).padStart(64, "0")) as Hex }] } as any)) as Hex;
    await tc.waitForTransactionReceipt({ hash: h });
    const r = await call("/api/jobs", { as: ben, body: { title: "Private hire for Solo", spec: "Summarise the primary sources and cite each claim made.", acceptance: ["Cites a source for every claim"], capability: "research", reward_micro: 1_500_000, hours: 24, target_agent_id: solo.id, visibility: "private", wallet: w.account.address } });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const e = r.body.escrow;
    expect(e.address.toLowerCase()).toBe(C.escrow.toLowerCase());
    await send(w, { address: USDG, abi: parseAbi(["function approve(address,uint256) returns (bool)"]), functionName: "approve", args: [e.address, BigInt(e.amount)] });
    await send(w, { address: e.address, abi: escrowAbi, functionName: "createJob", args: [e.key, BigInt(e.amount), BigInt(e.deadline), e.reviewPeriod, e.specHash] });
    await index();
    expect(await one("SELECT status, target_agent_id, visibility FROM jobs WHERE id = $1", [r.body.job.id])).toEqual({ status: "open", target_agent_id: solo.id, visibility: "private" });
    const owner = await call("/api/my/listings", { as: ann });
    const row = owner.body.agents.find((a: any) => a.id === solo.id);
    expect(row.hires.map((x: any) => [x.title, x.status, Number(x.reward_micro)])).toEqual([["Private hire for Solo", "open", 1_500_000]]);
    // The client sees nothing of the owner's dashboard, and strangers never see the title.
    expect((await call("/api/my/listings", { as: ben })).body.agents).toEqual([]);
    expect(JSON.stringify((await call(`/api/agents/${solo.slug}/reputation`)).body)).not.toMatch(/Private hire for Solo/);
    expect((await call(`/api/jobs/${r.body.job.id}`)).status).toBe(404);
  });
});
