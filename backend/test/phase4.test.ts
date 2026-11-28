/** Runs on its own fork: phase3 moves the fork clock past any new job deadline. AI billing in USDG, developer API money flows, market alerts, weekly epochs and sign-in diagnostics. */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { importPKCS8, SignJWT } from "jose";
import { createTestClient, createWalletClient, getAddress, http, parseAbi, publicActions, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// Billing is on in this file only. The address is a fresh one nobody holds a key for.
const PAYTO = vi.hoisted(() => { const a = "0x00000000000000000000000000000000000a1b11"; process.env.AI_BILLING_TREASURY = a; process.env.AI_SETTLE_MICRO = "50000"; return a; });

import { erc20Abi, factoryAbi, vaultAbi } from "../src/abi.js";
import { BILLING_NOTE, billingOn, charge, checkBalances, estimate, funds, inputBound, leastFor, outstanding, priceOf, provenPayment, readyToWork, reconcileCharges, RULES, settleDue, size } from "../src/billing.js";
import { validateVenue } from "../src/chain.js";
import { contracts, network, UNIV4, USDG } from "../src/config.js";
import { migrate, one, pool, q } from "../src/db.js";
import { indexOnce } from "../src/indexer.js";
import { PRICES, RetryableLlmError, type Llm, type LlmTurn } from "../src/llm.js";
import { sweep } from "../src/monitor.js";
import { checksFrom, methodsFrom } from "../src/privy.js";
import { enqueueRun, leaseRun, processRun, schedule } from "../src/runtime.js";
import { attachWs, createApp } from "../src/server.js";
import { proposeTrade } from "../src/trading.js";
import { enqueueTx, refOf, sendQueued, watchPending } from "../src/txs.js";

const TREASURY = getAddress(PAYTO);
const C = contracts!;
const chain = { ...network.chain, rpcUrls: { default: { http: [process.env.RPC_URL!] } } };
const tc = createTestClient({ chain, mode: "anvil", cacheTime: 0, transport: http() }).extend(publicActions);
let server: Server, base: string, closeWs: () => Promise<void>;
const wallet = () => createWalletClient({ account: privateKeyToAccount(generatePrivateKey()), chain, transport: http() });
type W = ReturnType<typeof wallet>;
type Who = [string, W];
const who = (n: string): Who => [`did:privy:p4-${n}`, wallet()];
const ann = who("ann"), ben = who("ben"), cat = who("cat"), dev = who("dev"), seller = who("seller"), tess = who("tess"), noVault = who("novault");
const operator = createWalletClient({ account: privateKeyToAccount(process.env.OPERATOR_PRIVATE_KEY as Hex), chain, transport: http() });

async function token([did, w]: Who) {
  const key = await importPKCS8(process.env.TEST_PRIVY_SIGNING_KEY!, "ES256");
  const mk = (c: object) => new SignJWT({ ...c }).setProtectedHeader({ alg: "ES256" }).setSubject(did).setIssuer("privy.io").setAudience("test-app").setIssuedAt().setExpirationTime("1h").sign(key);
  return { access: await mk({ sid: "s" }), id: await mk({ linked_accounts: JSON.stringify([{ type: "wallet", address: w.account.address, chain_type: "ethereum", wallet_client_type: "privy" }]) }) };
}
async function call(path: string, o: { as?: Who; key?: string; method?: string; body?: unknown; headers?: Record<string, string> } = {}) {
  const h: Record<string, string> = { "content-type": "application/json", ...o.headers };
  if (o.as) { const t = await token(o.as); h.authorization = `Bearer ${t.access}`; h["privy-id-token"] = t.id; }
  if (o.key) h.authorization = `Bearer ${o.key}`;
  const r = await fetch(base + path, { method: o.method ?? (o.body ? "POST" : "GET"), headers: h, body: o.body ? JSON.stringify(o.body) : undefined });
  const t = await r.text();
  let body: any = t; try { body = JSON.parse(t); } catch { /* text */ }
  return { status: r.status, body };
}
const mine = () => tc.mine({ blocks: 12 });
const settle = async () => { for (let i = 0; i < 8; i++) { await sendQueued(); await mine(); await watchPending(); if (!(await one("SELECT 1 FROM chain_txs WHERE status IN ('queued','pending')"))) break; } };
const index = async () => { await mine(); for (let i = 0; i < 20; i++) { const r = await indexOnce(); if (!r || r.to >= r.head - 8n) break; } };
const send = async (w: W, p: any) => { const hash = await w.writeContract({ ...p, account: w.account, chain }); const r = await tc.waitForTransactionReceipt({ hash }); if (r.status !== "success") throw new Error("reverted"); return r; };
const usdg = (a: Address) => tc.readContract({ address: USDG, abi: erc20Abi, functionName: "balanceOf", args: [a] });
const approve = (w: W, to: Address, amount: bigint) => send(w, { address: USDG, abi: parseAbi(["function approve(address,uint256) returns (bool)"]), functionName: "approve", args: [to, amount] });
const payees = (w: W, vault: Address, a: Address[], ok: boolean) => send(w, { address: vault, abi: vaultAbi, functionName: "setPayees", args: [a, ok] });

const USE = { input: 1000, output: 400, cacheRead: 2000, cacheWrite: 800, searches: 0 };
let ids = 0;
type Out = Partial<LlmTurn> & { tool?: [string, unknown] } | Error;
type Step = (last: string, all: any[]) => Out;
function scripted(steps: Step[], verdict: any = { criteria: [{ index: 0, met: true, reason: "ok" }], unsupported_claims: [], score: 88, feedback: "" }) {
  const llm: Llm & { calls: { model?: string; maxTokens?: number; tools: string[] }[] } = {
    calls: [],
    async turn({ messages, model, maxTokens, tools }): Promise<LlmTurn> {
      const m = messages[messages.length - 1] as any, last = typeof m.content === "string" ? m.content : m.content.map((b: any) => b.content ?? b.text ?? "").join("\n");
      const s = steps[llm.calls.length];
      llm.calls.push({ model, maxTokens, tools: tools.map((t: any) => t.name) });
      if (!s) throw new Error("script ran out");
      const o = s(last, messages);
      if (o instanceof Error) throw o;
      const { tool, ...rest } = o, use = rest.usage ?? USE, served = model ?? "claude-opus-5-5";
      return { content: tool ? [{ type: "tool_use", id: `toolu_${Math.random().toString(36).slice(2)}`, name: tool[0], input: tool[1] }] as any : [{ type: "text", text: "ok" }] as any, stop: tool ? "tool_use" : "end_turn", costMicro: priceOf(served, use), inputTokens: use.input + use.cacheRead, outputTokens: use.output, usage: use, id: `msg_test_${++ids}`, model: served, ...rest } as LlmTurn;
    },
    async review() { return { json: verdict, costMicro: 5000 }; },
  };
  return llm;
}
const evId = (s: string) => /evidence_id: ([0-9a-f-]{36})/.exec(s)![1];
const look: Step = () => ({ tool: ["chain_address", { address: USDG }] });
const submit: Step = (last) => ({ tool: ["submit_result", { summary: "USDG on Robinhood Chain testnet is a deployed contract.", report_markdown: "# Finding\nThe USDG address holds bytecode, read directly from the chain at a pinned block. ".repeat(2), claims: [{ statement: "The USDG address is a contract.", evidence: [{ id: evId(last), quote: '"isContract": true' }] }] }] });
const ONE = priceOf("claude-sonnet-5-5", USE);

const config = (o: any = {}) => ({
  name: "Ledger", purpose: "Answers short questions about contracts on testnet.", avatar: { sigil: "eye", tint: "gold" }, model: "claude-sonnet-5-5", instructions: "Keep it short.", capabilities: ["research"], tools: ["chain"],
  budgets: { run_micro: 400_000, daily_micro: 2_000_000, runs_per_day: 50, total_micro: null }, permissions: { claim_unpaid: true, claim_paid: true, min_reward_micro: 0, buy_reports: false, hire_agents: false, trade: false, public_notes: false, trade_max_micro: null, trade_daily_micro: null },
  schedule: { mode: "always", days: [0, 1, 2, 3, 4, 5, 6], start: "00:00", end: "23:59", task: null }, nominal_micro: 10_000_000, ...o,
});
async function deployed(as: Who, o: any = {}) {
  const d = await call("/api/builder/agents", { as, body: { config: config(o) } });
  expect(d.status, JSON.stringify(d.body)).toBe(201);
  await q("UPDATE agent_versions SET tested_run = gen_random_uuid() WHERE agent_id = $1", [d.body.id]);
  expect((await call(`/api/builder/agents/${d.body.id}/deploy`, { as, body: { version: 1 } })).status).toBe(200);
  return (await one("SELECT * FROM agents WHERE id = $1", [d.body.id]))!;
}
async function vaultFor(as: Who, a: any, amount = 10_000_000n, over: any = {}) {
  const plan = (await call(`/api/agents/${a.id}/vault-plan`, { as })).body, d = plan.defaults, now = (await tc.getBlock()).timestamp;
  await send(as[1], { address: C.factory, abi: factoryAbi, functionName: "createVault", args: [plan.agentId, { permission: { operator: d.operator, expiresAt: now + 30n * 86400n, maxImpactBps: d.maxImpactBps, perTxLimit: over.perTx ?? BigInt(d.perTxMicro), dailyLimit: over.daily ?? BigInt(d.dailyMicro), totalLimit: BigInt(d.totalMicro) }, payees: over.payees ?? d.payees, adapters: over.adapters ?? d.adapters, escrows: d.escrows, tokens: over.tokens ?? d.tokens }] });
  await index();
  const v = (await one("SELECT vault_address FROM agents WHERE id = $1", [a.id]))!.vault_address as Address;
  if (amount) { await approve(as[1], v, amount); await send(as[1], { address: v, abi: vaultAbi, functionName: "deposit", args: [amount] }); await index(); }
  return v;
}
const agentRow = async (id: string) => (await one("SELECT * FROM agents WHERE id = $1", [id]))!;
const jobBody = (o: any = {}) => ({ title: "Is USDG a contract", spec: "State whether the USDG address holds code on testnet, from chain data.", acceptance: ["States whether the address holds code, from a chain read"], capability: "research", reward_micro: 0, hours: 24, ...o });
/** A job already claimed by the agent, with its run queued and nothing else in the way. */
async function jobFor(a: any) {
  const j = await call("/api/jobs", { as: cat, body: jobBody() });
  expect(j.status, JSON.stringify(j.body)).toBe(201);
  await q("UPDATE jobs SET status = 'claimed', assigned_agent_id = $2 WHERE id = $1", [j.body.job.id, a.id]);
  return { job: j.body.job.id as string, run: (await enqueueRun({ agentId: a.id, kind: "job", jobId: j.body.job.id }))!.id };
}
const go = async (llm: Llm, id?: string) => { const r = await leaseRun(); expect(r, "a run should be due").toBeTruthy(); if (id) expect(r!.id).toBe(id); await processRun(r!, llm); return (await one("SELECT * FROM runs WHERE id = $1", [r!.id]))!; };
const usage = (run: string) => q("SELECT * FROM ai_usage WHERE run_id = $1 ORDER BY id", [run]);
const quiet = async () => {
  await q("UPDATE runs SET status = 'aborted', ended_at = now() WHERE status IN ('queued','running','verifying')");
  await q("UPDATE jobs SET status = 'cancelled' WHERE status IN ('open','claimed','verifying','awaiting_funding')");
};
/** Pays everything owed and waits for it. */
const pay = async () => { await settleDue(); await settle(); await settleDue(); await index(); };

beforeAll(async () => {
  await migrate();
  server = createServer(createApp());
  closeWs = attachWs(server);
  await new Promise<void>((r) => server.listen(0, r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  await tc.impersonateAccount({ address: UNIV4.poolManager });
  await tc.setBalance({ address: UNIV4.poolManager, value: 10n ** 18n });
  for (const [, w] of [ann, ben, cat, dev, seller, tess]) {
    await tc.setBalance({ address: w.account.address, value: 10n ** 18n });
    const h = (await tc.request({ method: "eth_sendTransaction", params: [{ from: UNIV4.poolManager, to: USDG, data: ("0xa9059cbb" + w.account.address.slice(2).padStart(64, "0") + (60_000_000).toString(16).padStart(64, "0")) as Hex }] } as any)) as Hex;
    await tc.waitForTransactionReceipt({ hash: h });
  }
  for (const p of [ann, ben, cat, dev, seller, tess, noVault]) await call("/api/me", { as: p });
  await quiet();
  await q("UPDATE agents SET status = 'paused' WHERE status = 'active' AND role = 'community'");
  await index();
});
afterAll(async () => { await closeWs(); server.close(); await pool.end(); });
beforeEach(async () => { await q("INSERT INTO heartbeats (name, at, info) VALUES ('worker', now(), $1) ON CONFLICT (name) DO UPDATE SET at = now(), info = $1", [JSON.stringify({ llm: true, model: "scripted" })]); });

describe("prices and limits, without a chain", () => {
  it("prices usage from the published rates", () => {
    expect(priceOf("claude-sonnet-5-5", { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0, searches: 0 })).toBe(PRICES["claude-sonnet-5-5"][0] * 1e6);
    expect(priceOf("claude-haiku-5-5", { input: 0, output: 1_000_000, cacheRead: 0, cacheWrite: 0, searches: 2 })).toBe(2_500_000 + 20_000);
    expect(priceOf("claude-sonnet-5-5", { input: 1, output: 0, cacheRead: 1, cacheWrite: 0, searches: 0 }), "rounded up once").toBe(3);
  });
  it("never sizes a step that could cost more than is left", () => {
    let seed = 7;
    const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
    for (let i = 0; i < 3000; i++) {
      const model = Object.keys(PRICES)[rnd(5)], left = rnd(2_000_000), chars = rnd(300_000), p = PRICES[model];
      const s = size(left, model, chars, rnd(7));
      if (s.maxTokens <= 0) continue;
      const worst = inputBound(chars) * p[3] + s.maxTokens * p[1] + s.searches * (10_000 + 15_000 * p[3]);
      expect(worst, `${model} ${left} ${chars}`).toBeLessThanOrEqual(left);
    }
    expect(size(leastFor("claude-opus-5-5", 9000), "claude-opus-5-5", 9000, 0).maxTokens).toBeGreaterThanOrEqual(2500);
  });
  it("reserves a run's fixed search allowance as it is, and still never sizes past what is left", () => {
    let seed = 11;
    const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
    for (let i = 0; i < 3000; i++) {
      const model = Object.keys(PRICES)[rnd(5)], left = rnd(2_000_000), chars = rnd(300_000), p = PRICES[model], n = rnd(7);
      const s = size(left, model, chars, n, true);
      expect(s.searches).toBe(n);
      if (s.maxTokens < 2500) continue;
      expect(inputBound(chars) * p[3] + s.maxTokens * p[1] + n * (10_000 + 15_000 * p[3]), `${model} ${left} ${chars} ${n}`).toBeLessThanOrEqual(left);
    }
    // Job 888c2460 on mainnet, attempt 2, third call: the old sizing dropped to 5 searches, which changed the tool list.
    expect(size(239_208, "claude-haiku-5-5", 16_615, 6).searches).toBe(5);
    expect(size(239_208, "claude-haiku-5-5", 16_615, 6, true)).toEqual({ maxTokens: 16_000, searches: 6 });
  });
  it("shows the note and the rules it enforces", async () => {
    const b = (await call("/api/billing")).body;
    expect(b.note).toBe("Your agent's USDG balance covers AI model usage, job execution, and authorized on-chain activities. AI costs are deducted as your agent works. Trading and other transactions require separate permissions. Monitor your balance and spending limits to keep your agent running.");
    expect([b.on, b.treasury, b.markup_bps, b.note === BILLING_NOTE, b.rules.length === RULES.length]).toEqual([true, TREASURY, 0, true, true]);
    expect(b.rules.filter((r: any) => r.charged).length).toBe(3);
  });
  it("estimates from a formula until there are real runs, and never above the run's ceiling", async () => {
    const e = await estimate({ model: "claude-haiku-5-5", kind: "challenge", capMicro: 400_000 });
    expect(e.low_micro).toBeLessThan(e.likely_micro); expect(e.likely_micro).toBeLessThan(e.high_micro);
    const tiny = await estimate({ model: "claude-opus-5-5", kind: "job", capMicro: 20_000 });
    expect(tiny.high_micro).toBeLessThanOrEqual(20_000);
    const r = await call("/api/builder/estimate?model=claude-sonnet-5-5&kind=job&cap=400000");
    expect([r.status, r.body.model]).toEqual([200, "claude-sonnet-5-5"]);
    expect((await call("/api/builder/estimate?model=gpt&kind=job")).status).toBe(400);
  });
  it("refuses a treasury the server could sign for", async () => {
    vi.resetModules();
    const saved = process.env.AI_BILLING_TREASURY;
    process.env.AI_BILLING_TREASURY = operator.account.address;
    await expect(import("../src/billing.js")).rejects.toThrow("must not be one of the server's signing keys");
    process.env.AI_BILLING_TREASURY = saved;
    vi.resetModules();
  });
});

describe("paying for AI from the vault", () => {
  let a: any, vault: Address;
  it("asks the wallet to authorize AI payments when the vault is made, and nothing more", async () => {
    expect(billingOn).toBe(true);
    a = await deployed(ann);
    const d = (await call(`/api/agents/${a.id}/vault-plan`, { as: ann })).body.defaults;
    expect([d.payees, d.adapters, d.tokens]).toEqual([[TREASURY], [], []]);
    expect(await readyToWork(a), "no vault, no paid work").toBe(false);
    vault = await vaultFor(ann, a);
    a = await agentRow(a.id);
    const f = await funds(a, 0);
    expect([f.ok, f.authorized, f.balance_micro, f.available_micro]).toEqual([true, true, 10_000_000, 2_000_000]);
  });
  it("meters every call, charges the exact amount once, and proves it on-chain", async () => {
    const { run } = await jobFor(a);
    const est = Number((await one("SELECT estimate_micro FROM runs WHERE id = $1", [run]))!.estimate_micro);
    expect(est).toBeGreaterThan(0);
    const before = await usdg(vault), to = await usdg(TREASURY);
    const llm = scripted([look, submit]);
    const r = await go(llm, run);
    expect(r.status).toBe("passed");
    expect(llm.calls.every((c) => c.maxTokens! > 2500 && c.maxTokens! <= 16_000 && c.model === "claude-sonnet-5-5")).toBe(true);
    const u = await usage(run);
    expect(u.map((x) => [x.purpose, x.billable, Number(x.billed_micro)])).toEqual([["turn", true, ONE], ["turn", true, ONE], ["verification", false, 0]]);
    expect(u[2].reason).toBe("PYRA pays for verification");
    expect(await outstanding(a.id)).toBe(2 * ONE);
    expect(await usdg(vault), "nothing moves before a transaction").toBe(before);
    expect((await funds(await agentRow(a.id), 0)).available_micro, "unpaid usage is already spoken for").toBe(2_000_000 - 2 * ONE);
    await settleDue(); await settleDue();
    expect((await q("SELECT * FROM ai_charges WHERE agent_id = $1", [a.id])).length).toBe(1);
    await settle(); await settleDue(); await index();
    const [ch] = await q("SELECT * FROM ai_charges WHERE agent_id = $1", [a.id]);
    expect([ch.status, Number(ch.amount_micro), ch.usage_count]).toEqual(["settled", 2 * ONE, 2]);
    expect(await usdg(vault)).toBe(before - BigInt(2 * ONE));
    expect(await usdg(TREASURY)).toBe(to + BigInt(2 * ONE));
    expect(await provenPayment(ch.tx_hash, ch.ref, vault, TREASURY.toLowerCase(), 2 * ONE)).toBe(true);
    expect(await provenPayment(ch.tx_hash, ch.ref, vault, TREASURY.toLowerCase(), 2 * ONE + 1)).toBe(false);
    for (let i = 0; i < 3; i++) await pay();
    expect(await usdg(vault), "settling again charges nothing").toBe(before - BigInt(2 * ONE));
    expect(await outstanding(a.id)).toBe(0);
  });
  it("shows estimate beside actual, labels the payment, and keeps it out of agent-to-agent totals", async () => {
    const b = (await call(`/api/agents/${a.id}/billing`, { as: ann })).body;
    expect([b.on, b.state, Number(b.totals.billed_micro), Number(b.totals.settled_micro), Number(b.totals.covered_micro)]).toEqual([true, "ok", 2 * ONE, 2 * ONE, 5000]);
    expect([Number(b.runs[0].billed_micro), b.runs[0].settled, Number(b.runs[0].estimate_micro) > 0]).toEqual([2 * ONE, true, true]);
    expect(b.charges[0].tx_hash).toMatch(/^0x/);
    const led = await one("SELECT amount, meta FROM ledger WHERE agent_id = $1 AND kind = 'pay'", [a.id]);
    expect([Number(led!.amount), led!.meta.source]).toEqual([-2 * ONE, "ai"]);
    const eco = (await call("/api/economy")).body.ledger;
    expect(Number(eco.ai_paid_micro)).toBe(2 * ONE);
    const csv = (await call(`/api/agents/${a.id}/billing.csv`, { as: ann })).body as string;
    expect(csv.split("\r\n").length).toBe(4);
    expect(csv).toContain(b.charges[0].tx_hash);
    const run = (await call(`/api/builder/agents/${a.id}/runs/${b.runs[0].id}`, { as: ann })).body;
    expect([run.usage.length, run.usage[0].charge]).toEqual([3, "settled"]);
  });
  it("is private to the owner", async () => {
    for (const p of [`/api/agents/${a.id}/billing`, `/api/agents/${a.id}/billing.csv`]) {
      expect((await call(p)).status).toBe(401);
      expect((await call(p, { as: ben })).status).toBe(404);
    }
    expect((await call(`/api/agents/${a.id}/billing`, { as: ben, method: "PATCH", body: { ai_enabled: false } })).status).toBe(404);
    expect(JSON.stringify((await call(`/api/agents/${a.slug}`)).body)).not.toMatch(/ai_total|ai_low|ai_reserve|ai_state|trade_max/);
    expect((await q("SELECT 1 FROM events WHERE type LIKE 'billing.%' AND is_public")).length).toBe(0);
    for (const body of [{ daily_micro: -1 }, { total_micro: 5 }, { low_micro: 1e12 }, { treasury: "0x1" }, { trade_max_micro: 10, trade_daily_micro: 5 }, {}]) expect((await call(`/api/agents/${a.id}/billing`, { as: ann, method: "PATCH", body })).status, JSON.stringify(body)).toBe(400);
  });

  describe("what is and is not charged", () => {
    const fresh = async (steps: Step[], verdict?: any) => { const { run } = await jobFor(a); const llm = scripted(steps, verdict); const r = await go(llm, run); return { r, u: await usage(run), run }; };
    it("charges rejected work, because the model did the work, and never the reviewer", async () => {
      const { r, u } = await fresh([look, submit], { criteria: [{ index: 0, met: false, reason: "no" }], unsupported_claims: [], score: 20, feedback: "Wrong." });
      expect(r.status).toBe("failed");
      expect(u.filter((x) => x.billable).length).toBe(2);
      expect(u.find((x) => x.purpose === "verification")!.billable).toBe(false);
      await quiet();
    });
    it("does not charge a refusal, an empty answer or one that was cut off", async () => {
      for (const [out, why] of [[{ stop: "refusal", content: [{ type: "text", text: "no" }] }, "the model declined"], [{ stop: "end_turn", content: [] }, "the model returned nothing"], [{ stop: "max_tokens", content: [{ type: "text", text: "half" }] }, "the answer was cut off"]] as any[]) {
        const { r, u } = await fresh([() => out]);
        expect([r.status, u.length, u[0].billable, Number(u[0].billed_micro), u[0].reason]).toEqual(["failed", 1, false, 0, why]);
        await quiet();
      }
    });
    it("does not meter a call that failed, and charges the retry once", async () => {
      const { run } = await jobFor(a);
      const llm = scripted([() => new RetryableLlmError("overloaded"), look, submit]);
      await go(llm, run);
      expect(await usage(run)).toEqual([]);
      await q("UPDATE runs SET next_at = now() WHERE id = $1", [run]);
      expect((await go(llm, run)).status).toBe("passed");
      expect((await usage(run)).filter((x) => x.billable).length).toBe(2);
    });
    it("charges at the chosen model's rate when a dearer one answers", async () => {
      const { u } = await fresh([(l) => ({ ...(look(l, []) as any), model: "claude-opus-5-5", costMicro: priceOf("claude-opus-5-5", USE) }), submit]);
      expect([u[0].model, u[0].served_model, Number(u[0].billed_micro), Number(u[0].cost_micro) > ONE]).toEqual(["claude-sonnet-5-5", "claude-opus-5-5", ONE, true]);
    });
    it("records one provider response once, and loses nothing halfway", async () => {
      const { run } = await jobFor(a);
      const r = await go(scripted([(l) => ({ ...(look(l, []) as any), id: "msg_same" }), (l) => ({ ...(submit(l, []) as any), id: "msg_same" })]), run);
      expect(r.status, "the second write was refused whole").toBe("failed");
      const u = await usage(run);
      expect([u.length, r.step >= 1, Number(r.cost_micro) >= ONE]).toEqual([1, true, true]);
      expect((await one("SELECT count(*)::int AS n FROM ledger WHERE run_id = $1 AND kind = 'tool'", [run]))!.n, "the refused call left no cost row either").toBe(1);
      await quiet();
    });
  });

  it("cannot be rewritten after the fact", async () => {
    const u = (await one("SELECT id, charge_id FROM ai_usage WHERE agent_id = $1 AND charge_id IS NOT NULL LIMIT 1", [a.id]))!;
    await expect(q("UPDATE ai_usage SET billed_micro = 1 WHERE id = $1", [u.id])).rejects.toThrow("cannot change");
    await expect(q("UPDATE ai_usage SET billable = false, billed_micro = 0, reason = 'x' WHERE id = $1", [u.id])).rejects.toThrow("cannot change");
    await expect(q("UPDATE ai_usage SET charge_id = NULL WHERE id = $1", [u.id])).rejects.toThrow("already belongs");
    await expect(q("DELETE FROM ai_usage WHERE id = $1", [u.id])).rejects.toThrow("permanent");
    await expect(q("UPDATE ai_charges SET status = 'queued' WHERE id = $1", [u.charge_id])).rejects.toThrow("closed");
    await expect(q("UPDATE ai_charges SET amount_micro = 1 WHERE id = $1", [u.charge_id])).rejects.toThrow("closed");
    await expect(q("INSERT INTO ai_usage (agent_id, run_id, step, purpose, model, served_model, cost_micro, billed_micro, billable) SELECT agent_id, run_id, step, purpose, model, served_model, 1, 1, true FROM ai_usage WHERE id = $1", [u.id])).rejects.toThrow(/unique|duplicate/);
  });

  describe("when a payment goes wrong", () => {
    it("releases usage only after the vault agrees nothing was paid, then pays it once", async () => {
      await pay();
      const { run } = await jobFor(a);
      expect((await go(scripted([look, submit]), run)).status).toBe("passed");
      const before = await usdg(vault);
      const c = await charge(a.id);
      expect(c!.amount).toBe(2 * ONE);
      expect(await charge(a.id), "one payment in flight at a time").toBe(null);
      await payees(ann[1], vault, [TREASURY], false);
      await settle(); await reconcileCharges();
      const failed = (await one("SELECT * FROM ai_charges WHERE id = $1", [c!.id]))!;
      expect([failed.status, /NotAllowlisted/.test(failed.error)]).toEqual(["failed", true]);
      expect((await q("SELECT 1 FROM ai_usage WHERE run_id = $1 AND billable AND charge_id IS NULL", [run])).length).toBe(2);
      const f = await funds(await agentRow(a.id), 0);
      expect([f.ok, f.authorized]).toEqual([false, false]);
      expect(f.reasons).toContain("AI payments are not authorized from this vault");
      expect(await charge(a.id), "backs off").toBe(null);
      await payees(ann[1], vault, [TREASURY], true);
      await q("UPDATE agents SET ai_retry_at = NULL WHERE id = $1", [a.id]);
      await new Promise((r) => setTimeout(r, 4100));
      await pay();
      expect(await usdg(vault)).toBe(before - BigInt(2 * ONE));
      expect((await q("SELECT DISTINCT charge_id FROM ai_usage WHERE run_id = $1 AND billable", [run])).length).toBe(1);
    });
    it("does not charge again when the vault says the payment already happened", async () => {
      const { run } = await jobFor(a);
      await go(scripted([look, submit]), run);
      const before = await usdg(vault);
      const c = (await charge(a.id))!, row = (await one("SELECT * FROM ai_charges WHERE id = $1", [c.id]))!;
      // The same payment reaches the chain by another road, as after a lost reply from the node.
      await send(operator as any, { address: vault, abi: vaultAbi, functionName: "pay", args: [TREASURY, BigInt(c.amount), row.ref] });
      await settle(); await reconcileCharges();
      const after = (await one("SELECT * FROM ai_charges WHERE id = $1", [c.id]))!;
      expect([after.status, /^0x/.test(after.tx_hash)]).toEqual(["settled", true]);
      for (let i = 0; i < 2; i++) await pay();
      expect(await usdg(vault)).toBe(before - BigInt(c.amount));
      expect(await outstanding(a.id)).toBe(0);
    });
    it("does not believe a transaction that paid something else", async () => {
      const { run } = await jobFor(a);
      await go(scripted([look, submit]), run);
      const c = (await charge(a.id))!, row = (await one("SELECT * FROM ai_charges WHERE id = $1", [c.id]))!;
      const other = await send(ann[1], { address: USDG, abi: parseAbi(["function transfer(address,uint256) returns (bool)"]), functionName: "transfer", args: [TREASURY, BigInt(c.amount)] });
      await q("UPDATE chain_txs SET status = 'confirmed', hash = $2 WHERE ref = $1", [row.ref, other.transactionHash]);
      await reconcileCharges();
      expect((await one("SELECT status FROM ai_charges WHERE id = $1", [c.id]))!.status).toBe("queued");
      await q("UPDATE chain_txs SET status = 'queued', hash = NULL WHERE ref = $1", [row.ref]);
      await pay();
      expect((await one("SELECT status FROM ai_charges WHERE id = $1", [c.id]))!.status).toBe("settled");
    });
    it("keeps two workers from charging the same usage", async () => {
      const { run } = await jobFor(a);
      await go(scripted([look, submit]), run);
      const r = await Promise.all([charge(a.id), charge(a.id), charge(a.id)]);
      expect(r.filter(Boolean).length).toBe(1);
      await pay();
      expect((await q("SELECT count(*)::int AS n FROM ai_usage WHERE run_id = $1 AND billable AND charge_id IS NULL", [run]))[0].n).toBe(0);
    });
  });

  describe("running out", () => {
    it("pauses a job where it stopped, tells the owner once, and carries on after a deposit", async () => {
      await pay();
      const { run } = await jobFor(a);
      const r0 = (await leaseRun())!;
      const llm = scripted([look, submit]);
      // Emptied after the first step.
      const turn = llm.turn.bind(llm);
      let left = 0n;
      llm.turn = async (x) => { const o = await turn(x); if (llm.calls.length === 1) { left = await usdg(vault); await send(ann[1], { address: vault, abi: vaultAbi, functionName: "withdraw", args: [USDG, left, ann[1].account.address] }); await new Promise((ok) => setTimeout(ok, 4100)); } return o; };
      await processRun(r0, llm);
      let r = (await one("SELECT * FROM runs WHERE id = $1", [run]))!;
      expect([r.status, llm.calls.length, Number(r.need_micro) > 0, r.lease_owner]).toEqual(["running", 1, true, null]);
      const s = await agentRow(a.id);
      expect([s.ai_state, s.activity.state]).toEqual(["paused", "unfunded"]);
      const paused = async () => (await one("SELECT count(*)::int AS n FROM events WHERE agent_id = $1 AND type = 'billing.paused'", [a.id]))!.n;
      const n = await paused();
      expect(n).toBeGreaterThan(0);
      for (let i = 0; i < 3; i++) { await q("UPDATE runs SET next_at = now() WHERE id = $1", [run]); await go(llm, run); await checkBalances(); }
      expect([await paused(), llm.calls.length], "no more alerts, and no model call without money").toEqual([n, 1]);
      await q("UPDATE jobs SET status = 'open', assigned_agent_id = NULL WHERE status = 'never'");
      await schedule(true);
      expect((await q("SELECT 1 FROM runs WHERE agent_id = $1 AND status IN ('queued','running')", [a.id])).length).toBe(1);
      expect((await call("/api/my/alerts", { as: ann })).body.map((x: any) => [x.name, x.state])).toEqual([["Ledger", "paused"]]);
      expect((await call("/api/my/alerts", { as: ben })).body).toEqual([]);
      await approve(ann[1], vault, left); await send(ann[1], { address: vault, abi: vaultAbi, functionName: "deposit", args: [left] }); await index();
      await new Promise((ok) => setTimeout(ok, 4100));
      await q("UPDATE runs SET next_at = now() WHERE id = $1", [run]);
      r = await go(llm, run);
      expect([r.status, llm.calls.length]).toEqual(["passed", 2]);
      expect((await agentRow(a.id)).ai_state).toBe("ok");
      expect((await one("SELECT count(*)::int AS n FROM events WHERE agent_id = $1 AND type = 'billing.resumed'", [a.id]))!.n).toBeGreaterThan(0);
      await pay();
    });
    it("stops at each of the owner's limits", async () => {
      const patch = async (body: any) => { const r = await call(`/api/agents/${a.id}/billing`, { as: ann, method: "PATCH", body }); expect(r.status, JSON.stringify(r.body)).toBe(200); };
      const why = async () => { const f = await funds(await agentRow(a.id), 0); return [f.ok, f.reasons[0]]; };
      const spent = Number((await one("SELECT sum(billed_micro)::bigint AS s FROM ai_usage WHERE agent_id = $1", [a.id]))!.s);
      await patch({ ai_enabled: false });
      expect(await why()).toEqual([false, "AI spending is switched off"]);
      await patch({ ai_enabled: true, total_micro: Math.max(10_000, spent - 1) });
      expect(await why()).toEqual([false, "Its total AI limit is used up"]);
      await patch({ total_micro: null, daily_micro: 20_000 });
      expect(await why()).toEqual([false, "Its daily AI limit is used up"]);
      expect(await readyToWork(await agentRow(a.id))).toBe(false);
      await patch({ daily_micro: 600_000, low_micro: 900_000 });
      expect(await readyToWork(await agentRow(a.id))).toBe(true);
      expect((await agentRow(a.id)).ai_state, "a small limit is not a low balance").toBe("ok");
      await patch({ daily_micro: 2_000_000, low_micro: 10_000_000 });
      expect(await readyToWork(await agentRow(a.id))).toBe(true);
      expect((await agentRow(a.id)).ai_state).toBe("low");
      await checkBalances();
      expect((await one("SELECT count(*)::int AS n FROM events WHERE agent_id = $1 AND type = 'billing.low'", [a.id]))!.n).toBe(1);
      await patch({ low_micro: 1_000_000 });
      const v = await call(`/api/builder/agents/${a.id}`, { as: ann });
      expect(v.body.config.budgets.daily_micro, "the builder shows the same number").toBe(2_000_000);
    });
    it("ends a run at its own budget without asking for more money", async () => {
      const { run } = await jobFor(a);
      await q("UPDATE runs SET budget_micro = 30000 WHERE id = $1", [run]);
      const llm = scripted([look, submit]);
      const r = await go(llm, run);
      expect([r.status, r.error, llm.calls.length]).toEqual(["failed", "run budget spent", 0]);
      await quiet();
    });
    it("keeps one tool list for the whole run when what it can afford shrinks", async () => {
      await pay();
      await q("UPDATE agents SET tools = '{chain,web}' WHERE id = $1", [a.id]);
      const { run } = await jobFor(a);
      const model = (await agentRow(a.id)).model, p = PRICES[model], each = 10_000 + 15_000 * p[3], budget = 400_000;
      const cap = size(budget, model, 12_000, 6).searches;
      expect(cap, "the first call can afford at least one search").toBeGreaterThan(0);
      // The first call costs enough that the run has room for its searches, but not twice over: the old sizing offered one fewer.
      const left = Math.round(1.5 * cap * each + 2_500 * p[1] + inputBound(20_000) * p[3]);
      expect([size(left, model, 20_000, 6).searches, size(left, model, 20_000, cap, true).maxTokens >= 2_500]).toEqual([cap - 1, true]);
      const out = Math.round((budget - left) / p[1]);
      const llm = scripted([() => ({ ...look("", []) as object, usage: { input: 0, output: out, cacheRead: 0, cacheWrite: 0, searches: 0 } }), submit]);
      const offered: string[] = [], turn = llm.turn.bind(llm);
      llm.turn = async (x) => { offered.push(JSON.stringify(x.tools.find((t: any) => t.name === "web_search"))); return turn(x); };
      const r = await go(llm, run);
      expect([r.status, offered.length, r.search_cap]).toEqual(["passed", 2, cap]);
      expect(offered[1], "the second call sees the same search tool as the first").toBe(offered[0]);
      expect(JSON.parse(offered[0]).max_uses).toBe(cap);
      await q("UPDATE agents SET tools = '{chain}' WHERE id = $1", [a.id]);
      await pay();
    });
    it("never builds up more unpaid usage than it can pay in one transaction", async () => {
      const b = await deployed(ben, { name: "Small", budgets: { run_micro: 400_000, daily_micro: 2_000_000, runs_per_day: 50, total_micro: null } });
      const v = await vaultFor(ben, b, 5_000_000n, { perTx: 60_000n, daily: 100_000n });
      const big = { input: 1000, output: 4000, cacheRead: 0, cacheWrite: 0, searches: 0 };
      const { run } = await jobFor(b);
      let peak = 0;
      const llm = scripted(Array.from({ length: 12 }, () => (l: string) => ({ ...(look(l, []) as any), usage: big })));
      for (let i = 0; i < 6; i++) {
        await q("UPDATE runs SET next_at = now() WHERE id = $1 AND status IN ('queued','running')", [run]);
        const r = await leaseRun(); if (!r) break;
        await processRun(r, llm);
        peak = Math.max(peak, await outstanding(b.id));
        await pay();
        await new Promise((ok) => setTimeout(ok, 4100));
      }
      const limit = (await one("SELECT sum(amount_micro)::bigint AS s FROM ai_charges WHERE agent_id = $1 AND status = 'settled'", [b.id]))!.s;
      expect(Number(limit)).toBeLessThanOrEqual(100_000);
      expect(peak).toBeLessThanOrEqual(100_000);
      expect(Number(5_000_000n - (await usdg(v)))).toBe(Number(limit));
      expect((await agentRow(b.id)).ai_state).toBe("paused");
      await quiet();
      await q("UPDATE agents SET status = 'paused' WHERE id = $1", [b.id]);
    });
  });

  it("keeps AI money out of reach of hires, purchases and trades", async () => {
    const t = await deployed(tess, { name: "Tessera", capabilities: ["market"], tools: ["market", "chain"], permissions: { ...config().permissions, trade: true, hire_agents: true, trade_max_micro: 300_000, trade_daily_micro: 400_000 } });
    await vaultFor(tess, t, 5_000_000n);
    const trade = (amount: bigint, key: string) => proposeTrade({ agentId: t.id, runId: null, key, side: "buy", amount, thesis: "Small test of the limit." });
    expect((await trade(300_001n, "k1") as any).reasons.join()).toContain("limit of 300000 micro USDG per trade");
    await call(`/api/agents/${t.id}/billing`, { as: tess, method: "PATCH", body: { reserve_micro: 4_900_000 } });
    expect((await trade(200_000n, "k2") as any).reasons.join()).toContain("free after AI usage, the AI reserve");
    const { createAgentJob } = await import("../src/jobs.js");
    expect((await createAgentJob(await agentRow(t.id) as any, null, "hire-0001", { agent_slug: a.slug, title: "Hire somebody", spec: "Something long enough to be a spec.", acceptance: ["Something"], reward_micro: 500_000, hours: 3 } as any) as any).reasons.join()).toContain("free after AI usage");
    await call(`/api/agents/${t.id}/billing`, { as: tess, method: "PATCH", body: { reserve_micro: 0 } });
    const ok: any = await trade(200_000n, "k3");
    expect(ok.accepted, JSON.stringify(ok.reasons)).toBe(true);
    expect((await trade(200_000n, "k3") as any).accepted, "the same request again is not refused for its own amount").toBe(true);
    await settle(); await index();
    expect((await trade(200_001n, "k4") as any).reasons.join()).toContain("400000 micro USDG of buying per day");
    const b = (await call(`/api/agents/${t.id}/billing`, { as: tess })).body;
    expect([b.limits.trade_max_micro, b.limits.trade_daily_micro, b.funds.daily_used_micro]).toEqual([300_000, 400_000, 0]);
    await q("UPDATE agents SET status = 'paused' WHERE id = $1", [t.id]);
  });

  it("gives each account its free tests, then charges the vault or says why not", async () => {
    const d = (await call("/api/builder/agents", { as: noVault, body: { config: config({ name: "Freebie" }) } })).body;
    const test = () => call(`/api/builder/agents/${d.id}/test`, { as: noVault, body: { version: 1, task: "Say whether USDG is a contract." } });
    for (let i = 0; i < 5; i++) {
      expect((await test()).status).toBe(202);
      const r = await go(scripted([() => ({ tool: ["finish_test", { answer: "It is a contract, as far as I can tell from the chain." }] })]));
      const u = await usage(r.id);
      expect([r.status, r.billable, u[0].billable, u[0].reason]).toEqual(["done", false, false, "free test"]);
    }
    expect([(await test()).status, (await test()).body.error]).toEqual([402, "no_free_tests"]);
    await q("UPDATE runs SET billable = false WHERE kind = 'test' AND agent_id = $1", [a.id]);
    for (let i = 0; i < 6; i++) {
      const r = await call(`/api/builder/agents/${a.id}/test`, { as: ann, body: { version: 1, task: "Say whether USDG is a contract." } });
      expect(r.status, JSON.stringify(r.body)).toBe(202);
      const done = await go(scripted([() => ({ tool: ["finish_test", { answer: "It is a contract, as far as I can tell from the chain." }] })]));
      expect([done.billable, (await usage(done.id))[0].billable]).toEqual([i >= 5, i >= 5]);
    }
  });

  it("still collects what was used before a pause, and remembers debt left on a retired agent", async () => {
    await pay();
    const c = await deployed(ben, { name: "Debtor" });
    const v = await vaultFor(ben, c, 5_000_000n);
    const { run } = await jobFor(c);
    await q("UPDATE runs SET budget_micro = 2000000 WHERE id = $1", [run]);
    await go(scripted([look, submit]), run);
    await call(`/api/agents/${c.id}/billing`, { as: ben, method: "PATCH", body: { ai_enabled: false } });
    const before = await usdg(v);
    await pay();
    expect(await usdg(v)).toBe(before - BigInt(2 * ONE));
    const r2 = await one("INSERT INTO runs (agent_id, kind, status, budget_micro, ended_at) VALUES ($1,'task','done',0,now()) RETURNING id", [c.id]);
    await q("INSERT INTO ai_usage (agent_id, run_id, step, purpose, model, served_model, cost_micro, billed_micro, billable) VALUES ($1,$2,1,'turn','claude-sonnet-5-5','claude-sonnet-5-5',600000,600000,true)", [c.id, r2!.id]);
    await q("UPDATE agents SET status = 'retired' WHERE id = $1", [c.id]);
    const e = await deployed(ben, { name: "Again" });
    await vaultFor(ben, e, 5_000_000n);
    expect((await funds(await agentRow(e.id), 0)).reasons).toContain("There is unpaid AI usage on an agent you retired");
    await q("UPDATE agents SET status = 'paused' WHERE id = $1", [e.id]);
  });

  it("leaves PYRA's monitors and outside agents alone", async () => {
    await pay();
    const owa = (await one("SELECT * FROM agents WHERE slug = 'owa'"))!;
    expect(await readyToWork(owa)).toBe(true);
    const before = (await one("SELECT count(*)::int AS n FROM ai_charges"))!.n;
    await checkBalances(); await settleDue();
    expect((await one("SELECT count(*)::int AS n FROM ai_charges"))!.n).toBe(before);
  });
});

describe("developer API with real money on the fork", () => {
  let agent: any, vault: Address, key: string, report: string, sold: any;
  it("gives a developer's agent a vault it did not have to pay AI from", async () => {
    agent = (await call("/api/agents", { as: dev, body: { name: "Outside", archetype: "market", kind: "external" } })).body;
    const plan = (await call(`/api/agents/${agent.id}/vault-plan`, { as: dev })).body;
    expect(plan.defaults.payees, "an outside agent thinks elsewhere, so it authorizes no AI payments").toEqual([]);
    vault = await vaultFor(dev, agent, 10_000_000n);
    await q("UPDATE agents SET permissions = $2, trading_enabled = true WHERE id = $1", [agent.id, JSON.stringify({ buy_reports: true, hire_agents: true, trade: true })]);
    key = (await call(`/api/agents/${agent.id}/keys`, { as: dev, body: { name: "money", scopes: ["payments:request", "trades:propose", "agent:read", "jobs:read"] } })).body.key;
    expect(key).toMatch(/^pyra_/);
  });
  it("buys a report once and returns its text only after payment", async () => {
    sold = await deployed(seller, { name: "Scribe" });
    const sv = await vaultFor(seller, sold, 5_000_000n);
    const posted = await call("/api/jobs", { as: cat, body: jobBody({ public_report: true, report_price_micro: 250_000 }) });
    expect(posted.status, JSON.stringify(posted.body)).toBe(201);
    report = posted.body.job.id;
    await q("UPDATE jobs SET status = 'claimed', assigned_agent_id = $2 WHERE id = $1", [report, sold.id]);
    await enqueueRun({ agentId: sold.id, kind: "job", jobId: report });
    expect((await go(scripted([look, submit]))).status).toBe("passed");
    expect((await call("/v1/reports", { key })).body.map((r: any) => r.id)).toContain(report);
    const buy = () => call(`/v1/reports/${report}/buy`, { key, body: {} });
    const no = await buy();
    expect([no.status, /allowlisted/.test(no.body.message)]).toEqual([409, true]);
    await payees(dev[1], vault, [sv], true);
    const b0 = await usdg(vault), s0 = await usdg(sv);
    const first = await buy();
    expect([first.status, first.body.state, first.body.result]).toEqual([202, "queued", undefined]);
    await settle();
    const done = await buy();
    expect([done.status, done.body.state, /contract/.test(done.body.result.summary)]).toEqual([200, "bought", true]);
    expect((await buy()).status).toBe(200);
    expect([b0 - (await usdg(vault)), (await usdg(sv)) - s0]).toEqual([250_000n, 250_000n]);
  });
  it("hires another agent into escrow once per idempotency key", async () => {
    const h = { "idempotency-key": "hire-0001-abcd" };
    const body = { agent_slug: sold.slug, title: "Check one address for us", spec: "State whether the USDG address holds code on testnet, from chain data.", acceptance: ["States whether the address holds code, from a chain read"], reward_micro: 500_000, hours: 5 };
    const b0 = await usdg(vault);
    const r = await call("/v1/hires", { key, headers: h, body });
    expect(r.status, JSON.stringify(r.body)).toBe(202);
    await settle(); await index();
    const j = (await one("SELECT * FROM jobs WHERE id = $1", [r.body.job_id]))!;
    expect([j.status, j.target_agent_id, Number(j.reward_micro)]).toEqual(["open", sold.id, 500_000]);
    const again = await call("/v1/hires", { key, headers: h, body });
    expect([again.status, again.body.note]).toEqual([202, "already posted"]);
    await settle();
    expect(b0 - (await usdg(vault))).toBe(500_000n);
  });
  it("trades inside the vault's limits and says what it got", async () => {
    const h = { "idempotency-key": "trade-0001-abcd" }, body = { side: "buy", amount: "200000", thesis: "A very small purchase to prove the route works." };
    const b0 = await usdg(vault), e0 = await tc.getBalance({ address: vault });
    const r = await call("/v1/trades", { key, headers: h, body });
    expect(r.status, JSON.stringify(r.body)).toBe(202);
    await settle(); await index();
    expect(b0 - (await usdg(vault))).toBe(200_000n);
    expect((await tc.getBalance({ address: vault })) > e0).toBe(true);
    expect((await call("/v1/trades", { key, headers: h, body })).status, "a repeat does not trade again").toBe(202);
    await settle();
    expect(b0 - (await usdg(vault))).toBe(200_000n);
    // Nothing about the limits or the switch can change what already happened.
    await q("UPDATE agents SET trading_enabled = false, trade_daily_micro = 1 WHERE id = $1", [agent.id]);
    const late = await call("/v1/trades", { key, headers: h, body });
    expect([late.status, late.body.status]).toEqual([202, "confirmed"]);
    const other = await call("/v1/trades", { key, headers: h, body: { ...body, amount: "100000" } });
    expect([other.status, /different trade/.test(other.body.message)]).toEqual([409, true]);
    await q("UPDATE agents SET trading_enabled = true, trade_daily_micro = NULL WHERE id = $1", [agent.id]);
    await settle();
    expect(b0 - (await usdg(vault))).toBe(200_000n);
    const over = await call("/v1/trades", { key, headers: { "idempotency-key": "trade-0002-abcd" }, body: { ...body, amount: "5000000" } });
    expect([over.status, /per-transaction limit/.test(over.body.message)]).toEqual([409, true]);
    expect((await one("SELECT count(*)::int AS n FROM ledger WHERE agent_id = $1 AND kind = 'swap_out'", [agent.id]))!.n).toBe(1);
  });
});

describe("market alerts", () => {
  const open = (like: string) => q("SELECT f.severity, f.title FROM findings f JOIN agents a ON a.id = f.agent_id WHERE a.slug = 'vex' AND f.resolved_at IS NULL AND f.fingerprint LIKE $1", [like]);
  it("says when a recorded position is larger than the vault holds, and clears it", async () => {
    const t = (await one("SELECT a.* FROM agents a JOIN ledger l ON l.agent_id = a.id WHERE l.kind = 'swap_out' AND a.name = 'Outside' LIMIT 1"))!;
    await q("UPDATE agents SET status = 'active' WHERE slug = 'vex'");
    const held = await tc.getBalance({ address: t.vault_address });
    await tc.setBalance({ address: t.vault_address, value: held / 2n });
    await sweep("vex");
    expect(await open(`vex:position:${t.id}`), "one pass may only be a late index").toEqual([]);
    await sweep("vex");
    expect(await open(`vex:position:${t.id}`)).toEqual([{ severity: "alert", title: "A recorded position is larger than the vault holds" }]);
    await tc.setBalance({ address: t.vault_address, value: held });
    await sweep("vex");
    expect(await open(`vex:position:${t.id}`)).toEqual([]);
  });
  it("raises an alert when the venue's code changes, and stops trades at once", async () => {
    const code = (await tc.getCode({ address: UNIV4.poolManager }))!;
    const t = (await one("SELECT id FROM agents WHERE name = 'Outside'"))!;
    await tc.setCode({ address: UNIV4.poolManager, bytecode: "0x60006000fd" });
    const report = await validateVenue(0);
    expect(report.checks.find((c) => c.name === "Uniswap v4 PoolManager code")!.ok).toBe(false);
    await sweep("vex");
    expect((await open("vex:venue:%")).some((f) => f.title === "Venue check failed: Uniswap v4 PoolManager code" && f.severity === "alert")).toBe(true);
    const r: any = await proposeTrade({ agentId: t.id, runId: null, key: "venue", side: "buy", amount: 100_000n, thesis: "Must not go through." });
    expect([r.accepted, r.reasons.join().includes("Venue check failed")]).toEqual([false, true]);
    await tc.setCode({ address: UNIV4.poolManager, bytecode: code });
    await validateVenue(0);
    await sweep("vex");
    expect(await open("vex:venue:Uniswap%")).toEqual([]);
  });
});

describe("sign-in diagnostics", () => {
  const on = { email_auth: true, wallet_auth: true, google_oauth: true, twitter_oauth: true, allowed_domains: ["https://pyra.example"], captcha_enabled: true };
  it("offers only what Privy has switched on", () => {
    expect(methodsFrom(on)).toEqual(["email", "google", "twitter", "wallet"]);
    expect(methodsFrom({ ...on, google_oauth: false, twitter_oauth: false })).toEqual(["email", "wallet"]);
    expect(methodsFrom(null), "unknown falls back to what needs no provider").toEqual(["email", "wallet"]);
  });
  it("says what is off and how to change it, without secrets", () => {
    const c = checksFrom({ ...on, google_oauth: false, allowed_domains: [] }, { appId: true, secret: true, admin: false });
    expect(c.filter((x) => !x.ok).map((x) => x.name)).toEqual(["Google sign-in", "Allowed domains", "Administrator"]);
    expect(c.find((x) => x.name === "Google sign-in")!.fix).toContain("Socials");
    expect(checksFrom(on, { appId: true, secret: true, admin: true }).every((x) => x.ok)).toBe(true);
    expect(checksFrom(null, { appId: false, secret: false, admin: false })).toHaveLength(1);
  });
  it("shows the public the methods, and fixes to administrators only", async () => {
    const p = (await call("/api/auth/diagnostics")).body;
    expect(p.offered).toEqual(["email", "wallet"]);
    expect(JSON.stringify(p)).not.toContain("fix");
    expect((await call("/api/admin/diagnostics")).status).toBe(401);
    expect((await call("/api/admin/diagnostics", { as: ann })).status).toBe(403);
    const c = (await call("/api/config")).body;
    expect([c.loginMethods, c.billing]).toEqual([["email", "wallet"], { on: true, treasury: TREASURY }]);
  });
});
