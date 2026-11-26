/** Runs on its own fork, after phase4. A vault made before its wallet was known, what spectators can see, and a whole competition with nothing written to the tables. */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { importPKCS8, SignJWT } from "jose";
import { createTestClient, createWalletClient, getAddress, http, parseAbi, publicActions, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";

const PAYTO = vi.hoisted(() => { const a = "0x00000000000000000000000000000000000a1b11"; process.env.AI_BILLING_TREASURY = a; return a; });

import { erc20Abi, escrowAbi, factoryAbi, vaultAbi } from "../src/abi.js";
import { builder } from "../src/builder.js";
import { community } from "../src/community.js";
import { contracts, env, network, UNIV4, USDG } from "../src/config.js";
import { migrate, one, pool, q } from "../src/db.js";
import { developer, devV1 } from "../src/developer.js";
import { emit } from "../src/events.js";
import { adoptVault, agentIdToBytes32, indexOnce } from "../src/indexer.js";
import type { Llm } from "../src/llm.js";
import { money } from "../src/money.js";
import { api, v1 } from "../src/routes.js";
import { leaseRun, processRun, schedule } from "../src/runtime.js";
import { advanceEpochs, openEpoch, RULES_HASH } from "../src/score.js";
import { attachWs, createApp } from "../src/server.js";
import { settleDue } from "../src/billing.js";
import { enqueueTx, overGas, sendQueued, watchPending } from "../src/txs.js";

const TREASURY = getAddress(PAYTO), C = contracts!;
const chain = { ...network.chain, rpcUrls: { default: { http: [process.env.RPC_URL!] } } };
const tc = createTestClient({ chain, mode: "anvil", cacheTime: 0, transport: http() }).extend(publicActions);
let server: Server, base: string, closeWs: () => Promise<void>;
const wallet = () => createWalletClient({ account: privateKeyToAccount(generatePrivateKey()), chain, transport: http() });
type W = ReturnType<typeof wallet>;
interface P { did: string; w: W; linked: boolean }
const who = (n: string, linked = true): P => ({ did: `did:privy:p5-${n}`, w: wallet(), linked });
const late = who("late", false), thief = who("thief"), owner = who("owner"), watcher = who("watcher");
const [ann, ben, cat] = ["ann", "ben", "cat"].map((n) => who(n)), dan = who("dan"), eve = who("eve");

async function token(p: P) {
  const key = await importPKCS8(process.env.TEST_PRIVY_SIGNING_KEY!, "ES256");
  const mk = (c: object) => new SignJWT({ ...c }).setProtectedHeader({ alg: "ES256" }).setSubject(p.did).setIssuer("privy.io").setAudience("test-app").setIssuedAt().setExpirationTime("1h").sign(key);
  return { access: await mk({ sid: "s" }), id: p.linked ? await mk({ linked_accounts: JSON.stringify([{ type: "wallet", address: p.w.account.address, chain_type: "ethereum", wallet_client_type: "metamask" }]) }) : null };
}
async function call(path: string, o: { as?: P; key?: string; method?: string; body?: unknown; headers?: Record<string, string> } = {}) {
  const h: Record<string, string> = { "content-type": "application/json", ...o.headers };
  if (o.as) { const t = await token(o.as); h.authorization = `Bearer ${t.access}`; if (t.id) h["privy-id-token"] = t.id; }
  if (o.key) h.authorization = `Bearer ${o.key}`;
  const r = await fetch(base + path, { method: o.method ?? (o.body ? "POST" : "GET"), headers: h, body: o.body ? JSON.stringify(o.body) : undefined });
  const t = await r.text(); let body: any = t; try { body = JSON.parse(t); } catch { /* text */ }
  return { status: r.status, body, text: t };
}
const mine = () => tc.mine({ blocks: 12 });
const settle = async () => { for (let i = 0; i < 8; i++) { await sendQueued(); await mine(); await watchPending(); if (!(await one("SELECT 1 FROM chain_txs WHERE status IN ('queued','pending')"))) break; } };
const index = async () => { await mine(); for (let i = 0; i < 20; i++) { const r = await indexOnce(); if (!r || r.to >= r.head - 8n) break; } };
const send = async (w: W, p: any) => { const hash = await w.writeContract({ ...p, account: w.account, chain }); const r = await tc.waitForTransactionReceipt({ hash }); if (r.status !== "success") throw new Error("reverted"); return r; };
const usdg = (a: Address) => tc.readContract({ address: USDG, abi: erc20Abi, functionName: "balanceOf", args: [a] });
const approve = (w: W, to: Address, amount: bigint) => send(w, { address: USDG, abi: parseAbi(["function approve(address,uint256) returns (bool)"]), functionName: "approve", args: [to, amount] });
const create = async (p: P, agentId: string, payees: Address[] = []) => send(p.w, { address: C.factory, abi: factoryAbi, functionName: "createVault", args: [agentIdToBytes32(agentId), { permission: { operator: privateKeyToAccount(process.env.OPERATOR_PRIVATE_KEY as Hex).address, expiresAt: (await tc.getBlock()).timestamp + 20n * 86400n, maxImpactBps: 100, perTxLimit: 1_000_000n, dailyLimit: 2_000_000n, totalLimit: 5_000_000n }, payees, adapters: [], escrows: [C.escrow], tokens: [] }] });
const deposit = async (p: P, v: Address, amount: bigint) => { await approve(p.w, v, amount); await send(p.w, { address: v, abi: vaultAbi, functionName: "deposit", args: [amount] }); };
const config = (o: any = {}) => ({
  name: "Ledger", purpose: "Answers short questions about contracts on testnet.", avatar: { sigil: "eye", tint: "gold" }, model: "claude-haiku-5-5", instructions: "", capabilities: ["research"], tools: ["chain"],
  budgets: { run_micro: 400_000, daily_micro: 2_000_000, runs_per_day: 100, total_micro: null }, permissions: { claim_unpaid: true, claim_paid: true, min_reward_micro: 0, buy_reports: false, hire_agents: false, trade: false, public_notes: false, trade_max_micro: null, trade_daily_micro: null },
  schedule: { mode: "always", days: [0, 1, 2, 3, 4, 5, 6], start: "00:00", end: "23:59", task: null }, nominal_micro: 5_000_000, ...o,
});
async function deployed(p: P, o: any = {}) {
  const d = await call("/api/builder/agents", { as: p, body: { config: config(o) } });
  expect(d.status, d.text).toBe(201);
  await q("UPDATE agent_versions SET tested_run = gen_random_uuid() WHERE agent_id = $1", [d.body.id]);
  expect((await call(`/api/builder/agents/${d.body.id}/deploy`, { as: p, body: { version: 1 } })).status).toBe(200);
  return (await one("SELECT * FROM agents WHERE id = $1", [d.body.id]))!;
}

beforeAll(async () => {
  await migrate();
  server = createServer(createApp());
  closeWs = attachWs(server);
  await new Promise<void>((r) => server.listen(0, r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  await tc.impersonateAccount({ address: UNIV4.poolManager });
  await tc.setBalance({ address: UNIV4.poolManager, value: 10n ** 18n });
  for (const p of [late, owner, ann, ben, cat, dan, eve]) {
    await tc.setBalance({ address: p.w.account.address, value: 10n ** 18n });
    const h = (await tc.request({ method: "eth_sendTransaction", params: [{ from: UNIV4.poolManager, to: USDG, data: ("0xa9059cbb" + p.w.account.address.slice(2).padStart(64, "0") + (40_000_000).toString(16).padStart(64, "0")) as Hex }] } as any)) as Hex;
    await tc.waitForTransactionReceipt({ hash: h });
  }
  await q("UPDATE runs SET status = 'aborted', ended_at = now() WHERE status IN ('queued','running','verifying')");
  await q("UPDATE jobs SET status = 'cancelled' WHERE status IN ('open','claimed','verifying','awaiting_funding')");
  await q("UPDATE agents SET status = 'paused' WHERE status = 'active' AND role = 'community'");
  await index();
});
afterAll(async () => { await closeWs(); server.close(); await pool.end(); });
beforeEach(async () => { await q("INSERT INTO heartbeats (name, at, info) VALUES ('worker', now(), $1) ON CONFLICT (name) DO UPDATE SET at = now(), info = $1", [JSON.stringify({ llm: true })]); });

describe("a wallet the server has not heard of yet", () => {
  const real = globalThis.fetch;
  let linkedAtPrivy: string[] = [], asked = 0;
  beforeAll(() => {
    env.PRIVY_APP_SECRET = "test-only";
    globalThis.fetch = (async (u: any, o: any) => { if (String(u).startsWith("https://api.privy.io/")) { asked++; return new Response(JSON.stringify({ linked_accounts: (decodeURIComponent(String(u)).endsWith(late.did) ? linkedAtPrivy : []).map((a) => ({ type: "wallet", address: a, chain_type: "ethereum", wallet_client_type: "metamask" })) })); } return real(u, o); }) as any;
  });
  afterAll(() => { env.PRIVY_APP_SECRET = undefined; globalThis.fetch = real; });
  afterEach(async () => { await new Promise((r) => setTimeout(r, 4100)); });
  let a: any, vault: Address;
  it("refuses to plan a vault from it, and accepts it as soon as Privy does", async () => {
    a = await deployed(late);
    const w = late.w.account.address;
    const no = await call(`/api/agents/${a.id}/vault-plan?wallet=${w}`, { as: late });
    expect([no.status, no.body.error]).toEqual([403, "wallet_not_linked"]);
    const before = asked;
    await call(`/api/agents/${a.id}/vault-plan?wallet=${w}`, { as: late });
    expect(asked - before, "Privy is not asked on every request of an unknown wallet").toBeLessThanOrEqual(1);
    expect((await call(`/api/agents/${a.id}/vault-plan?wallet=nonsense`, { as: late })).status).toBe(403);
  });
  it("takes in a vault that was made too early, with its money, once", async () => {
    await create(late, a.id, [TREASURY]);
    await index();
    expect((await one("SELECT vault_address AS v FROM agents WHERE id = $1", [a.id]))!.v, "passed over while the wallet was unknown").toBe(null);
    vault = await tc.readContract({ address: C.factory, abi: factoryAbi, functionName: "predict", args: [late.w.account.address, agentIdToBytes32(a.id)] });
    await deposit(late, vault, 6_000_000n); await index();
    expect((await one("SELECT count(*)::int AS n FROM ledger WHERE agent_id = $1", [a.id]))!.n).toBe(0);
    linkedAtPrivy = [late.w.account.address];
    const plan = await call(`/api/agents/${a.id}/vault-plan?wallet=${late.w.account.address}`, { as: late });
    expect(plan.status, plan.text).toBe(200);
    expect(plan.body.vault).toBe(vault.toLowerCase());
    const led = () => q("SELECT kind, amount::text FROM ledger WHERE agent_id = $1", [a.id]);
    expect(await led()).toEqual([{ kind: "deposit", amount: "6000000" }]);
    for (let i = 0; i < 2; i++) await call(`/api/agents/${a.id}/vault-plan?wallet=${late.w.account.address}`, { as: late });
    await index();
    expect(await led(), "once").toEqual([{ kind: "deposit", amount: "6000000" }]);
    await deposit(late, vault, 1_000_000n); await index();
    expect((await led()).length, "and followed from here on").toBe(2);
  });
  it("never attaches somebody else's vault", async () => {
    const t = await deployed(thief, { name: "Magpie" });
    expect(await adoptVault(t.id, [late.w.account.address])).toBe(null);
    expect(await adoptVault(a.id, [thief.w.account.address])).toBe(null);
    expect((await call(`/api/agents/${a.id}/vault-plan`, { as: thief })).status).toBe(404);
    expect((await call(`/api/agents/${t.id}/vault-plan?wallet=${late.w.account.address}`, { as: thief })).body.error).toBe("wallet_not_linked");
    expect((await one("SELECT vault_address AS v FROM agents WHERE id = $1", [t.id]))!.v).toBe(null);
    await q("UPDATE agents SET status = 'paused' WHERE id = ANY($1)", [[a.id, t.id]]);
  });
});

describe("a ceiling on gas", () => {
  const nudge = async (n: number) => enqueueTx({ ref: `gas-test-${n}-${Date.now()}`, signer: "operator", kind: "gas_test", to: USDG, abi: parseAbi(["function approve(address,uint256) returns (bool)"]), fn: "approve", args: ["0x0000000000000000000000000000000000000001", BigInt(n)] });
  const state = async (id: string) => (await one("SELECT status, hash, gas_wei::text AS g FROM chain_txs WHERE id = $1", [id]))!;
  afterAll(() => { env.TX_GAS_CAPS = undefined; });
  it("holds a transaction back unsigned, and sends it only when the ceiling allows", async () => {
    await settle();
    const spent = BigInt((await one("SELECT COALESCE(sum(gas_wei), 0)::text AS s FROM chain_txs WHERE signer = 'operator'"))!.s);
    const nonce = await tc.getTransactionCount({ address: privateKeyToAccount(process.env.OPERATOR_PRIVATE_KEY as Hex).address });
    env.TX_GAS_CAPS = { operator: String(spent + 1n) };
    const t = await nudge(1);
    for (let i = 0; i < 3; i++) await sendQueued();
    expect(await state(t.id)).toEqual({ status: "queued", hash: null, g: null });
    expect(await tc.getTransactionCount({ address: privateKeyToAccount(process.env.OPERATOR_PRIVATE_KEY as Hex).address }), "nothing left the key").toBe(nonce);
    expect(await overGas("coordinator", 1n), "a key that is not named may spend none").toContain("ceiling is 0 wei");
    env.TX_GAS_CAPS = { operator: String(spent + 10n ** 16n) };
    await settle();
    const s = await state(t.id);
    expect([s.status, BigInt(s.g) > 0n]).toEqual(["confirmed", true]);
  });
  it("counts what is in flight at the most it was signed for", async () => {
    const t = await nudge(2);
    await sendQueued();
    expect((await state(t.id)).status).toBe("pending");
    const worst = BigInt((await one("SELECT meta->>'gas_worst' AS w FROM chain_txs WHERE id = $1", [t.id]))!.w);
    const mined = BigInt((await one("SELECT COALESCE(sum(gas_wei), 0)::text AS s FROM chain_txs WHERE signer = 'operator'"))!.s);
    env.TX_GAS_CAPS = { operator: String(mined + worst) };
    expect(await overGas("operator", 1n)).not.toBe(null);
    const u = await nudge(3);
    await sendQueued();
    expect((await state(u.id)).status, "room only for the one in flight").toBe("queued");
    await mine(); await watchPending();
    const real = BigInt((await state(t.id)).g);
    expect(real).toBeLessThanOrEqual(worst);
    await q("DELETE FROM chain_txs WHERE id = $1", [u.id]);
    env.TX_GAS_CAPS = undefined;
  });
});

describe("what spectators can see", () => {
  const mark = (s: string) => `zq7x${s}zq7x`;
  const planted: Record<string, string> = {};
  const M = (k: string) => (planted[k] ??= mark(k.replace(/\W/g, "")));
  const ids: string[] = [];
  let key: string;
  it("plants something private in every place that holds it", async () => {
    const a = await deployed(owner, { name: "Curtain", instructions: `Follow ${M("instructions")} carefully.`, schedule: { mode: "always", days: [1], start: "00:00", end: "23:59", task: { every_hours: 24, prompt: `Do this recurring thing ${M("task prompt")} every day.` } } });
    const draft = await call("/api/builder/agents", { as: owner, body: { config: config({ name: "Draft zq", purpose: `A draft for ${M("draft purpose")} only.`, instructions: M("draft instructions") }) } });
    const uid = (await one("SELECT id FROM users WHERE privy_did = $1", [owner.did]))!.id;
    planted["owner account id"] = uid; planted["owner did"] = owner.did;
    await q("UPDATE users SET office_public = false, office_name = $2 WHERE id = $1", [uid, M("closed office name")]);
    await q("UPDATE agents SET ai_low_micro = 777111, ai_reserve_micro = 313131, ai_state_reason = $2 WHERE id = $1", [a.id, M("billing reason")]);
    planted["low balance limit"] = "777111"; planted["reserve"] = "313131";
    const j = await call("/api/jobs", { as: eve, body: { title: `Private ${M("job title")}`, spec: `Please look into ${M("job spec")} quietly.`, acceptance: [`Mentions ${M("job criterion")}`], capability: "research", reward_micro: 0, hours: 24, target_agent_id: a.id, visibility: "private" } });
    expect(j.status, j.text).toBe(201);
    const t = await deployed(watcher, { name: "Hired" });
    await q("UPDATE jobs SET assigned_agent_id = $2, status = 'completed', completed_at = now() WHERE id = $1", [j.body.job.id, a.id]);
    planted["client account id"] = (await one("SELECT id FROM users WHERE privy_did = $1", [eve.did]))!.id;
    const r = (await one("INSERT INTO runs (agent_id, job_id, kind, status, budget_micro, ended_at, result, prompt, error, messages) VALUES ($1,$2,'job','passed',1,now(),$3,$4,$5,$6) RETURNING id", [a.id, j.body.job.id, JSON.stringify({ summary: M("report summary"), report_markdown: M("report body"), claims: [] }), M("run prompt"), M("run error"), JSON.stringify([{ role: "user", content: M("run messages") }])]))!.id;
    const test = (await one("INSERT INTO runs (agent_id, kind, status, budget_micro, ended_at, prompt, result) VALUES ($1,'test','done',1,now(),$2,$3) RETURNING id", [a.id, M("test prompt"), JSON.stringify({ answer: M("test answer") })]))!.id;
    await q("INSERT INTO run_steps (run_id, kind, name, input, output, ms) VALUES ($1,'tool','fetch_url',$2,$3,5)", [r, JSON.stringify({ url: M("step input") }), M("step output")]);
    await q("INSERT INTO evidence (run_id, kind, ref, content, sha256) VALUES ($1,'url',$2,$3,'00')", [r, JSON.stringify({ url: M("evidence ref") }), M("evidence content")]);
    await q("INSERT INTO verifications (run_id, job_id, agent_id, passed, score, checks, review, report_hash) VALUES ($1,$2,$3,true,90,$4,$5,'0x00')", [r, j.body.job.id, a.id, JSON.stringify([{ name: "c", ok: true, detail: M("check detail") }]), JSON.stringify({ score: 90, feedback: M("review feedback"), criteria: [{ index: 0, met: true, reason: M("review reason") }] })]);
    await q("INSERT INTO agent_notes (agent_id, run_id, kind, title, body, is_public) VALUES ($1,$2,'task',$3,$4,false)", [a.id, test, M("note title"), M("note body")]);
    await q("INSERT INTO chain_txs (ref, agent_id, signer, kind, to_address, data, meta, status, error) VALUES ($1,$2,'operator','swap','0x0000000000000000000000000000000000000001','0x',$3,'failed','reverted')", [`0xprivacy${Date.now()}`, a.id, JSON.stringify({ side: "buy", amount: "1", thesis: M("trade thesis") })]);
    await q("INSERT INTO ai_usage (agent_id, run_id, step, purpose, model, served_model, cost_micro, billed_micro, billable, reason, request_id) VALUES ($1,$2,1,'turn','m','m',5,0,false,$3,$4)", [a.id, test, M("usage reason"), M("provider request id")]);
    const ext = (await call("/api/agents", { as: owner, body: { name: "Wire", archetype: "research", kind: "external" } })).body;
    const k = (await call(`/api/agents/${ext.id}/keys`, { as: owner, body: { name: M("key name"), scopes: ["agent:read", "events:read", "jobs:read", "webhooks:manage"] } })).body;
    planted["api key"] = k.key; planted["api key prefix"] = k.prefix;
    await q("INSERT INTO webhooks (agent_id, url, events) VALUES ($1,$2,'{job.available}')", [ext.id, `https://example.com/${M("webhook url")}`]);
    await q("INSERT INTO funding_authorizations (agent_id, user_id, wallet, amount_micro, status) VALUES ($1,$2,'0x00000000000000000000000000000000000feed1',5123457,'authorized')", [a.id, uid]); planted["funding intent"] = "5123457";
    for (const type of ["billing.paused", "agent.updated"]) await emit({ type, agent_id: a.id, is_public: false, data: { reason: M(`event ${type}`) } });
    await emit({ type: "job.rejected", agent_id: a.id, job_id: j.body.job.id, data: { title: M("private job event"), failed: [] } });
    await emit({ type: "run.ended", agent_id: a.id, run_id: test, data: { error: M("test event") } });
    ids.push(a.id, a.slug, draft.body.id, draft.body.slug, j.body.job.id, r, test, ext.id, ext.slug, t.id, uid, "1", (await one("SELECT office_slug AS s FROM users WHERE id = $1", [uid]))!.s);
    const other = (await call("/api/agents", { as: watcher, body: { name: "Other", archetype: "research", kind: "external" } })).body;
    key = (await call(`/api/agents/${other.id}/keys`, { as: watcher, body: { name: "mine", scopes: ["agent:read", "events:read", "jobs:read", "webhooks:manage"] } })).body.key;
  });
  /** Every GET route that exists, not a list somebody has to remember to extend. */
  const paths = () => {
    const out = new Set<string>();
    const from = (r: any, prefix: string) => { for (const l of r.stack) if (l.route?.methods?.get) out.add(prefix + l.route.path); };
    for (const r of [api, builder, community, developer, money]) from(r, "/api");
    for (const r of [v1, devV1]) from(r, "/v1");
    out.add("/x402/reports/:id");
    const urls: string[] = [];
    for (const p of out) {
      const params = [...p.matchAll(/:(\w+)/g)].map((m) => m[1]);
      if (!params.length) urls.push(p);
      else for (const id of ids) { let u = p.replace(`:${params[0]}`, encodeURIComponent(id)); if (!params[1]) { urls.push(u); continue; } for (const y of params[1] === "v" ? ["1"] : [ids[5], ids[6]]) urls.push(u.replace(`:${params[1]}`, y)); }
    }
    for (const s of ["", "zq7x", "Curtain", "Draft"]) urls.push(`/api/directory?q=${s}`, `/api/events?q=${s}&limit=200`);
    for (const id of ids) urls.push(`/api/events?agent=${id}`, `/api/events?office=${id}`);
    urls.push("/api/jobs?status=completed,open,claimed", "/api/flows?mine=1", "/api/rankings?board=jobs&period=all", "/api/builder/estimate?model=claude-haiku-5-5&kind=job");
    return { routes: out.size, urls };
  };
  it("shows none of it to anyone else, on any route", async () => {
    const { routes, urls } = paths();
    expect(routes).toBeGreaterThan(50);
    const leaks: string[] = [], answered = new Set<string>();
    const views: [string, any][] = [["nobody", {}], ["another account", { as: watcher }], ["another agent's key", { key }]];
    for (const [name, auth] of views) for (const u of urls) {
      const r = await call(u, auth);
      if (r.status === 200) answered.add(u.split("?")[0]);
      expect(r.status, `${name} ${u}`).not.toBe(500);
      for (const [k, v] of Object.entries(planted)) if (r.text.includes(v)) leaks.push(`${name}: ${k} at ${u}`);
    }
    expect(leaks).toEqual([]);
    expect(answered.size, "enough of it answered for this to mean something").toBeGreaterThan(25);
  });
  it("shows the owner and the client their own, so the markers are really there", async () => {
    const seen = new Set<string>();
    for (const p of [owner, eve]) for (const u of paths().urls) { const t = (await call(u, { as: p })).text; for (const [k, v] of Object.entries(planted)) if (t.includes(v)) seen.add(k); }
    for (const k of ["instructions", "task prompt", "draft purpose", "job title", "job spec", "job criterion", "report summary", "test prompt", "test answer", "step output", "note body", "trade thesis", "low balance limit", "reserve", "closed office name", "usage reason", "webhook url", "api key prefix", "owner account id"]) expect([...seen], k).toContain(k);
    // Nobody is shown these, not even the owner.
    for (const k of ["api key", "owner did", "run messages", "provider request id"]) expect([...seen], k).not.toContain(k);
  });
  it("pushes none of it to a live spectator, and pushes it to the owner", async () => {
    const aid = ids[0], open = async (p?: P) => {
      const s = new WebSocket(base.replace("http", "ws") + "/ws", { origin: "http://localhost:5173" }), got: string[] = [];
      s.on("message", (m) => got.push(String(m)));
      await new Promise((r) => s.once("open", r));
      if (p) { s.send(JSON.stringify({ type: "auth", token: (await token(p)).access })); await vi.waitFor(() => { if (!got.some((x) => /authed/.test(x))) throw new Error("wait"); }, 5000); }
      s.send(JSON.stringify({ type: "resume", since: 0 }));
      return { s, got };
    };
    const v = [await open(), await open(watcher), await open(owner)];
    await new Promise((r) => setTimeout(r, 500));
    await emit({ type: "billing.low", agent_id: aid, is_public: false, data: { reason: M("live event") } });
    await emit({ type: "run.step", agent_id: aid, run_id: ids[6], data: { tool: M("live test step") } });
    await emit({ type: "job.claimed", agent_id: aid, job_id: ids[4], data: { title: M("live private job") } });
    await emit({ type: "agent.activity", agent_id: aid, data: { state: "thinking" } });
    await vi.waitFor(() => { if (!v[0].got.some((x) => /"thinking"/.test(x))) throw new Error("wait"); }, 8000);
    for (const i of [0, 1]) for (const [k, x] of Object.entries(planted)) expect(v[i].got.join("\n").includes(x), `${i} ${k}`).toBe(false);
    expect(v[2].got.join("\n")).toContain(M("live event"));
    expect(v[2].got.join("\n")).toContain(M("live private job"));
    for (const x of v) x.s.close();
  });
  it("shows a spectator of an open office the work and nothing to act with", async () => {
    const uid = ids[10];
    await q("UPDATE users SET office_public = true, office_name = 'Open door' WHERE id = $1", [uid]);
    await q("UPDATE agents SET activity = '{\"state\":\"thinking\",\"detail\":\"fetch_url\"}' WHERE id = $1", [ids[0]]);
    const r = await call(`/api/offices/${ids[12]}`);
    expect(r.status).toBe(200);
    expect(r.text).toContain("thinking");
    const { "closed office name": _, ...rest } = planted;
    for (const [k, x] of Object.entries(rest)) expect(r.text.includes(x), k).toBe(false);
    for (const [m, u, b] of [["PATCH", `/api/agents/${ids[0]}`, { status: "paused" }], ["POST", `/api/builder/agents/${ids[0]}/deploy`, { version: 1 }], ["PATCH", `/api/agents/${ids[0]}/billing`, { ai_enabled: false }], ["POST", `/api/agents/${ids[0]}/funding-authorizations`, { amount_micro: 5_000_000, wallet: watcher.w.account.address, confirm: true }], ["POST", `/api/agents/${ids[7]}/keys`, { name: "xx", scopes: ["agent:read"] }]] as const) {
      expect((await call(u, { method: m, body: b })).status, u).toBe(401);
      expect((await call(u, { method: m, body: b, as: watcher })).status, u).toBe(404);
    }
    await q("UPDATE agents SET status = 'paused' WHERE role = 'community'");
  });
});

describe("a whole competition, with nothing written to the tables", () => {
  const agents: Record<string, { p: P; a: any; vault: Address }> = {};
  const names = ["Aurum", "Argent", "Cuprum"], scores: Record<string, number> = { Aurum: 96, Argent: 84, Cuprum: 72 };
  const ZERO = "0x0000000000000000000000000000000000000000";
  let n = 0, eid = 0, started: Date;
  const evId = (s: string) => /evidence_id: ([0-9a-f-]{36})/.exec(s)?.[1];
  const tool = (name: string, input: unknown) => ({ content: [{ type: "tool_use", id: `toolu_${++n}`, name, input }] as any, stop: "tool_use", costMicro: 300, inputTokens: 500, outputTokens: 40, id: `msg_p5_${n}_${Math.random()}` });
  let judging = "";
  /** Claims what it is offered and does it with real chain evidence. Only the words are scripted. */
  const brain: Llm = {
    async turn({ messages, tools }) {
      const m = messages.at(-1) as any, text = typeof m.content === "string" ? m.content : m.content.map((b: any) => b.content ?? "").join("\n"), has = (x: string) => tools.some((t: any) => t.name === x);
      if (has("claim_job")) { if (messages.length === 1) return tool("list_jobs", {}); const jobs = JSON.parse(text); return jobs.length ? tool("claim_job", { job_id: jobs[0].id, plan: "Read the address from the chain and report what is there." }) : tool("finish", { reason: "nothing fits" }); }
      const id = evId(text);
      return id ? tool("submit_result", { summary: "USDG on Robinhood Chain testnet is a deployed contract.", report_markdown: "The USDG address holds bytecode at a pinned block, read directly from the chain. ".repeat(2), claims: [{ statement: "The USDG address is a contract.", evidence: [{ id, quote: '"isContract": true' }] }] }) : tool("chain_address", { address: USDG });
    },
    async review() { return { json: { criteria: [{ index: 0, met: true, reason: "ok" }], unsupported_claims: [], score: scores[judging] ?? 80, feedback: "" }, costMicro: 200 }; },
  };
  const work = async () => {
    for (let i = 0; i < 30; i++) {
      await schedule(true);
      const r = await leaseRun();
      if (!r) { if (i) break; continue; }
      judging = (await one("SELECT name FROM agents WHERE id = $1", [r.agent_id]))!.name;
      await processRun(r, brain);
      await settle(); await index();
    }
  };
  const body = (o: any) => ({ title: `Check USDG, task ${++n}`, spec: `State whether the USDG address holds code on testnet, from chain data. Task number ${n}.`, acceptance: ["States whether the address holds code, from a chain read"], capability: "research", reward_micro: 0, hours: 24, ...o });
  const post = async (p: P, o: any) => {
    const r = await call("/api/jobs", { as: p, body: body({ wallet: p.w.account.address, ...o }) });
    expect(r.status, r.text).toBe(201);
    if (r.body.escrow) { const e = r.body.escrow; await approve(p.w, C.escrow, BigInt(e.amount)); await send(p.w, { address: C.escrow, abi: escrowAbi, functionName: "createJob", args: [e.key, BigInt(e.amount), BigInt(e.deadline), e.reviewPeriod, e.specHash] }); await index(); }
    return r.body.job;
  };
  const release = async (p: P, id: string) => { const j = (await one("SELECT chain_job_id FROM jobs WHERE id = $1", [id]))!; await send(p.w, { address: C.escrow, abi: escrowAbi, functionName: "release", args: [j.chain_job_id] }); await index(); };

  it("three owners build, deploy, fund and authorize their own agents", async () => {
    started = new Date(Number((await tc.getBlock()).timestamp) * 1000 - 5_000);
    for (const [i, p] of [ann, ben, cat].entries()) {
      const a = await deployed(p, { name: names[i] });
      const plan = await call(`/api/agents/${a.id}/vault-plan?wallet=${p.w.account.address}`, { as: p });
      expect(plan.body.defaults.payees).toEqual([TREASURY]);
      await create(p, a.id, plan.body.defaults.payees); await index();
      const vault = (await one("SELECT vault_address AS v FROM agents WHERE id = $1", [a.id]))!.v as Address;
      expect((await call(`/api/agents/${a.id}/funding-authorizations`, { as: p, body: { amount_micro: 5_000_000, wallet: p.w.account.address, confirm: true } })).status).toBe(201);
      await deposit(p, vault, 5_000_000n); await index();
      agents[names[i]] = { p, a, vault };
    }
    for (const c of [dan, eve]) await call("/api/me", { as: c });
    expect(new Set(await Promise.all(Object.values(agents).map((x) => tc.readContract({ address: x.vault, abi: vaultAbi, functionName: "owner" })))).size, "three different owners on-chain").toBe(3);
  });
  it("jobs are posted by two outside clients, done, verified, paid and released", async () => {
    for (const x of Object.values(agents)) {
      const paid = await post(dan, { reward_micro: 1_500_000, target_agent_id: x.a.id });
      await work();
      expect((await one("SELECT status FROM jobs WHERE id = $1", [paid.id]))!.status).toBe("review");
      await release(dan, paid.id);
      expect((await one("SELECT status FROM jobs WHERE id = $1", [paid.id]))!.status).toBe("released");
      const free = [await post(eve, { target_agent_id: x.a.id }), await post(dan, { target_agent_id: x.a.id })];
      await work();
      for (const f of free) expect((await one("SELECT status FROM jobs WHERE id = $1", [f.id]))!.status).toBe("completed");
      await settleDue(); await settle(); await settleDue(); await index();
    }
    expect((await one("SELECT count(*)::int AS n FROM ai_charges WHERE status = 'settled' AND agent_id = ANY($1)", [Object.values(agents).map((x) => x.a.id)]))!.n, "each paid for its own thinking").toBeGreaterThanOrEqual(3);
  });
  it("farming is refused or not counted", async () => {
    const { Aurum, Argent } = agents;
    const own = await call("/api/jobs", { as: Aurum.p, body: body({ target_agent_id: Aurum.a.id }) });
    expect([own.status, own.body.error]).toEqual([400, "self_dealing"]);
    const spec = { title: "The very same question", spec: "State whether the USDG address holds code on testnet. The same words again." };
    for (let i = 0; i < 3; i++) { await post(eve, { ...spec, target_agent_id: Argent.a.id }); await work(); }
    const back = await post(Argent.p, { target_agent_id: Aurum.a.id }); await work();
    const fwd = await post(Aurum.p, { target_agent_id: Argent.a.id }); await work();
    for (const j of [back, fwd]) expect((await one("SELECT status FROM jobs WHERE id = $1", [j.id]))!.status).toBe("completed");
    const { standings } = await import("../src/score.js");
    const rows = await standings(started, new Date(Date.now() + 60_000), 3), s = Object.fromEntries(rows.map((r) => [r.name, r]));
    expect(s.Argent.left_out, "the same spec again, and unpaid work beyond three").toBeGreaterThanOrEqual(3);
    expect(s.Aurum.counted_jobs).toBeLessThanOrEqual(4);
    for (const x of names) expect([x, s[x].eligible, s[x].why_not]).toEqual([x, true, []]);
    expect(rows.filter((r) => r.eligible).map((r) => r.name).slice(0, 3)).toEqual(names);
  });
  it("an epoch ends, the result is proposed from the rules it was opened under, and cannot be finalized early", async () => {
    const now = Number((await tc.getBlock()).timestamp);
    await openEpoch(started, new Date((now + 45) * 1000)); await settle(); await index();
    const e = (await one("SELECT * FROM epochs ORDER BY id DESC LIMIT 1"))!; eid = Number(e.chain_epoch_id);
    expect(e.rules_hash).toBe(RULES_HASH);
    await approve(eve.w, C.prizePool, 1_000_001n);
    const PA = parseAbi(["function fund(uint256,uint128)", "function finalize(uint256)", "function claim(uint256,uint8)", "function propose(uint256,address[3],bytes32)"]);
    await send(eve.w, { address: C.prizePool, abi: PA, functionName: "fund", args: [BigInt(eid), 1_000_001n] });
    await index();
    await expect(send(dan.w, { address: C.prizePool, abi: PA, functionName: "propose", args: [BigInt(eid), [agents.Aurum.vault, ZERO, ZERO], `0x${"11".repeat(32)}`] }), "only the scorer proposes").rejects.toThrow();
    await vi.waitFor(async () => { if (Date.now() < new Date(e.ends_at).getTime() + 1500) throw new Error("running"); }, { timeout: 90_000, interval: 1000 });
    await mine();
    const ended = async () => (await one("SELECT count(*)::int AS n FROM chain_txs WHERE kind = 'epoch_propose' AND meta->>'epoch' = $1", [String(eid)]))!.n;
    await advanceEpochs("none");
    expect(await ended(), "switched off").toBe(0);
    await q("UPDATE chain_txs SET kind = 'epoch_create_elsewhere' WHERE kind = 'epoch_create' AND hash = (SELECT tx_hash FROM events WHERE type = 'epoch.epochcreated' AND (data->>'epoch')::bigint = $1)", [eid]);
    await advanceEpochs("own");
    expect(await ended(), "an epoch another server opened is left to it").toBe(0);
    await q("UPDATE chain_txs SET kind = 'epoch_create' WHERE kind = 'epoch_create_elsewhere'");
    await advanceEpochs("own");
    expect(await ended()).toBe(1);
    await settle(); await index();
    const p = (await call(`/api/epochs/${eid}`)).body;
    expect([p.status, p.winners.map((w: any) => w.vault)]).toEqual(["proposed", names.map((x) => agents[x].vault)]);
    await expect(send(eve.w, { address: C.prizePool, abi: PA, functionName: "finalize", args: [BigInt(eid)] })).rejects.toThrow();
    await tc.increaseTime({ seconds: 2 * 86_400 - 120 }); await mine();
    await expect(send(eve.w, { address: C.prizePool, abi: PA, functionName: "finalize", args: [BigInt(eid)] }), "not a minute early").rejects.toThrow();
    await expect(send(eve.w, { address: C.prizePool, abi: PA, functionName: "claim", args: [BigInt(eid), 0] })).rejects.toThrow();
    await tc.increaseTime({ seconds: 180 }); await mine();
    await send(eve.w, { address: C.prizePool, abi: PA, functionName: "finalize", args: [BigInt(eid)] }); await index();
    expect((await call(`/api/epochs/${eid}`)).body.status).toBe("finalized");
  });
  it("pays 50, 30 and 20 percent to the three vaults, once each, and the owners can withdraw it", async () => {
    const PA = parseAbi(["function claim(uint256,uint8)"]);
    for (const [rank, want] of [[0, 500_001n], [1, 300_000n], [2, 200_000n]] as const) {
      const v = agents[names[rank]].vault, b = await usdg(v);
      await send(dan.w, { address: C.prizePool, abi: PA, functionName: "claim", args: [BigInt(eid), rank] });
      expect((await usdg(v)) - b).toBe(want);
      await expect(send(dan.w, { address: C.prizePool, abi: PA, functionName: "claim", args: [BigInt(eid), rank] })).rejects.toThrow();
    }
    await index();
    const e = (await call(`/api/epochs/${eid}`)).body;
    expect(e.winners.map((w: any) => [w.agent.name, !!w.claim])).toEqual(names.map((x) => [x, true]));
    const x = agents.Aurum, left = await usdg(x.vault), w0 = await usdg(x.p.w.account.address);
    await expect(send(thief.w, { address: x.vault, abi: vaultAbi, functionName: "withdraw", args: [USDG, 1n, thief.w.account.address] })).rejects.toThrow();
    await send(x.p.w, { address: x.vault, abi: vaultAbi, functionName: "withdraw", args: [USDG, left, x.p.w.account.address] });
    expect((await usdg(x.p.w.account.address)) - w0).toBe(left);
  });
});
