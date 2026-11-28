import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { importPKCS8, SignJWT } from "jose";
import { createTestClient, createWalletClient, http, publicActions, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { erc20Abi, escrowAbi, factoryAbi, vaultAbi } from "../src/abi.js";
import { contracts, network, UNIV4, USDG } from "../src/config.js";
import { migrate, one, pool, q } from "../src/db.js";
import { emit } from "../src/events.js";
import { agentIdToBytes32, indexOnce } from "../src/indexer.js";
import type { Llm, LlmTurn } from "../src/llm.js";
import { RetryableLlmError } from "../src/llm.js";
import { enqueueRun, leaseRun, processRun, schedule } from "../src/runtime.js";
import { advanceEpochs } from "../src/score.js";
import { attachWs, createApp } from "../src/server.js";
import { pnl } from "../src/trading.js";
import { enqueueTx, refOf, sendQueued, watchPending } from "../src/txs.js";
import { escrowUpkeep } from "../src/worker.js";

const C = contracts!;
const chain = { ...network.chain, rpcUrls: { default: { http: [process.env.RPC_URL!] } } };
const testClient = createTestClient({ chain, mode: "anvil", cacheTime: 0, transport: http() }).extend(publicActions);
let server: Server, base: string, closeWs: () => Promise<void>;

const wallet = () => { const account = privateKeyToAccount(generatePrivateKey()); return createWalletClient({ account, chain, transport: http() }); };
type W = ReturnType<typeof wallet>;
const alice = wallet(), bob = wallet(), carol = wallet(), mallory = wallet();

async function token(did: string, w?: W, over: Record<string, unknown> = {}) {
  const key = await importPKCS8(process.env.TEST_PRIVY_SIGNING_KEY!, "ES256");
  const mk = (claims: object) => new SignJWT({ ...claims, ...over }).setProtectedHeader({ alg: "ES256" }).setSubject(did).setIssuer((over.iss as string) ?? "privy.io").setAudience((over.aud as string) ?? "test-app").setIssuedAt().setExpirationTime("1h").sign(key);
  const linked = w ? JSON.stringify([{ type: "wallet", address: w.account.address, chain_type: "ethereum", wallet_client_type: "privy" }]) : "[]";
  return { access: await mk({ sid: "s" }), id: await mk({ linked_accounts: linked }) };
}
async function call(path: string, o: { as?: [string, W?]; key?: string; method?: string; body?: unknown; headers?: Record<string, string> } = {}) {
  const h: Record<string, string> = { "content-type": "application/json", ...o.headers };
  if (o.as) { const t = await token(o.as[0], o.as[1]); h.authorization = `Bearer ${t.access}`; h["privy-id-token"] = t.id; }
  if (o.key) h.authorization = `Bearer ${o.key}`;
  const r = await fetch(base + path, { method: o.method ?? (o.body ? "POST" : "GET"), headers: h, body: o.body ? JSON.stringify(o.body) : undefined });
  return { status: r.status, body: (await r.json()) as any, headers: r.headers };
}
const mine = () => testClient.mine({ blocks: 12 });
const settle = async () => { for (let i = 0; i < 8; i++) { await sendQueued(); await mine(); await watchPending(); if (!(await one("SELECT 1 FROM chain_txs WHERE status IN ('queued','pending')"))) break; } };
const index = async () => { await mine(); for (let i = 0; i < 20; i++) { const r = await indexOnce(); if (!r || r.to >= r.head - 8n) break; } };
const send = async (w: W, p: any) => { const hash = await w.writeContract({ ...p, account: w.account, chain }); const r = await testClient.waitForTransactionReceipt({ hash }); if (r.status !== "success") throw new Error("reverted"); return r; };
const usdg = (a: Address) => testClient.readContract({ address: USDG, abi: erc20Abi, functionName: "balanceOf", args: [a] });

/** Scripted model. Each step is a function of the conversation so it can use real tool output. */
type Out = { name: string; input: unknown } | "text" | Error;
type Step = (last: string, all: any[]) => Out | Promise<Out>;
function scripted(steps: Step[], verdict: object | ((prompt: string) => object) = { criteria: [{ index: 0, met: true, reason: "ok" }], unsupported_claims: [], score: 86, feedback: "" }): Llm & { used: number } {
  return {
    used: 0,
    async turn({ messages }): Promise<LlmTurn> {
      const lastMsg = messages[messages.length - 1] as any;
      const last = typeof lastMsg.content === "string" ? lastMsg.content : lastMsg.content.map((b: any) => b.content ?? b.text ?? "").join("\n");
      const s = steps[this.used++];
      if (!s) throw new Error("script ran out");
      const r = await s(last, messages);
      if (r instanceof Error) throw r;
      return { content: (r === "text" ? [{ type: "text", text: "thinking" }] : [{ type: "tool_use", id: `toolu_${Math.random().toString(36).slice(2)}`, ...r }]) as any, stop: r === "text" ? "end_turn" : "tool_use", costMicro: 100, inputTokens: 10, outputTokens: 5 };
    },
    async review({ prompt }) { return { json: typeof verdict === "function" ? verdict(prompt) : verdict, costMicro: 50 }; },
  };
}
const evId = (s: string) => /evidence_id: ([0-9a-f-]{36})/.exec(s)![1];
const runNext = async (llm: Llm) => { const r = await leaseRun(); expect(r, "a run should be due").toBeTruthy(); await processRun(r!, llm); return (await one("SELECT * FROM runs WHERE id = $1", [r!.id]))!; };
const work = (over: Partial<{ quote: string; id: string }> = {}): Step[] => [
  () => ({ name: "chain_address", input: { address: USDG } }),
  (last) => ({ name: "submit_result", input: { summary: "USDG on Robinhood Chain testnet is a deployed contract.", report_markdown: "# Finding\nThe USDG address holds bytecode, read directly from the chain at a pinned block. ".repeat(2), claims: [{ statement: "The USDG address is a contract.", evidence: [{ id: over.id ?? evId(last), quote: over.quote ?? '"isContract": true' }] }] } }),
];

beforeAll(async () => {
  await migrate();
  server = createServer(createApp());
  closeWs = attachWs(server);
  await new Promise<void>((r) => server.listen(0, r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  // Real forked USDG, moved out of the pool manager. Token storage is never written.
  await testClient.impersonateAccount({ address: UNIV4.poolManager });
  await testClient.setBalance({ address: UNIV4.poolManager, value: 10n ** 18n });
  for (const w of [alice, bob, carol, mallory]) {
    await testClient.setBalance({ address: w.account.address, value: 10n ** 18n });
    const h = await createWalletClient({ account: UNIV4.poolManager, chain, transport: http() }).writeContract({ address: USDG, abi: erc20Abi as any, functionName: "transfer" as any, args: [w.account.address, 200_000_000n] as any } as any).catch(async () =>
      testClient.request({ method: "eth_sendTransaction", params: [{ from: UNIV4.poolManager, to: USDG, data: ("0xa9059cbb" + w.account.address.slice(2).padStart(64, "0") + (200_000_000).toString(16).padStart(64, "0")) as Hex }] } as any) as Promise<Hex>);
    await testClient.waitForTransactionReceipt({ hash: h });
  }
});
afterAll(async () => { await closeWs(); server.close(); await pool.end(); });

const A: [string, W] = ["did:privy:alice", alice];
const B: [string, W] = ["did:privy:bob", bob];
const CC: [string, W] = ["did:privy:carol", carol];
const M: [string, W] = ["did:privy:mallory", mallory];

async function makeAgent(as: [string, W], archetype: string, kind = "hosted", name = "Tester") {
  const r = await call("/api/agents", { as, body: { name, archetype, kind } });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body;
}
async function makeVault(as: [string, W], agent: any, amount = 10_000_000n, over: any = {}) {
  const plan = (await call(`/api/agents/${agent.id}/vault-plan`, { as })).body;
  const d = plan.defaults;
  const now = (await testClient.getBlock()).timestamp;
  await send(as[1], { address: C.factory, abi: factoryAbi, functionName: "createVault", args: [plan.agentId, { permission: { operator: d.operator, expiresAt: now + 14n * 86400n, maxImpactBps: d.maxImpactBps, perTxLimit: BigInt(d.perTxMicro), dailyLimit: BigInt(d.dailyMicro), totalLimit: BigInt(d.totalMicro) }, payees: over.payees ?? d.payees, adapters: d.adapters, escrows: d.escrows, tokens: d.tokens }] });
  await index();
  const vault = (await one("SELECT vault_address FROM agents WHERE id = $1", [agent.id]))!.vault_address as Address;
  expect(vault).toBeTruthy();
  if (amount) {
    const auth = await call(`/api/agents/${agent.id}/funding-authorizations`, { as, body: { amount_micro: Number(amount), wallet: as[1].account.address, confirm: true } });
    expect(auth.status, JSON.stringify(auth.body)).toBe(201);
    await send(as[1], { address: USDG, abi: [{ type: "function", name: "approve", stateMutability: "nonpayable", inputs: [{ type: "address" }, { type: "uint256" }], outputs: [{ type: "bool" }] }], functionName: "approve", args: [vault, amount] });
    await send(as[1], { address: vault, abi: vaultAbi, functionName: "deposit", args: [amount] });
    await index();
    expect((await one("SELECT status FROM funding_authorizations WHERE id = $1", [auth.body.id]))!.status).toBe("confirmed");
  }
  return vault;
}
async function escrowJob(as: [string, W], body: any) {
  const r = await call("/api/jobs", { as, body: { wallet: as[1].account.address, ...body } });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  const e = r.body.escrow;
  await send(as[1], { address: USDG, abi: [{ type: "function", name: "approve", stateMutability: "nonpayable", inputs: [{ type: "address" }, { type: "uint256" }], outputs: [{ type: "bool" }] }], functionName: "approve", args: [C.escrow, BigInt(e.amount)] });
  await send(as[1], { address: C.escrow, abi: escrowAbi, functionName: "createJob", args: [e.key, BigInt(e.amount), BigInt(e.deadline), e.reviewPeriod, e.specHash] });
  await index();
  return (await one("SELECT * FROM jobs WHERE id = $1", [r.body.job.id]))!;
}
const spec = (o: any = {}) => ({ title: "Confirm USDG is a contract", spec: "Confirm from chain data whether the USDG address on testnet holds contract code.", acceptance: ["States whether the address is a contract, with a chain read"], capability: "research", reward_micro: 0, hours: 24, ...o });

describe("authentication", () => {
  it("rejects missing, forged and misdirected tokens", async () => {
    expect((await call("/api/me")).status).toBe(401);
    expect((await call("/api/me", { key: "eyJhbGciOiJub25lIn0.e30." })).status).toBe(401);
    for (const over of [{ aud: "other-app" }, { iss: "evil.io" }]) {
      const t = await token("did:privy:alice", alice, over);
      expect((await call("/api/me", { headers: { authorization: `Bearer ${t.access}` } })).status).toBe(401);
    }
  });
  it("refuses an identity token that belongs to someone else", async () => {
    const a = await token("did:privy:alice", alice), m = await token("did:privy:mallory", mallory);
    expect((await call("/api/me", { headers: { authorization: `Bearer ${m.access}`, "privy-id-token": a.id } })).status).toBe(401);
  });
  it("links wallets from the identity token", async () => {
    const r = await call("/api/me", { as: A });
    expect(r.status).toBe(200);
    expect(r.body.wallets[0].address).toBe(alice.account.address.toLowerCase());
  });
  it("leaves browsing open", async () => {
    for (const p of ["/api/agents", "/api/jobs", "/api/economy", "/api/leaderboard", "/api/events", "/api/flows", "/api/config", "/api/challenges", "/api/rules"]) expect((await call(p)).status, p).toBe(200);
  });
  it("keeps admin routes closed", async () => { expect((await call("/api/admin/epochs", { as: M, body: { days: 1 } })).status).toBe(403); });
});

describe("agent slots", () => {
  it("allows exactly five under concurrent creation", async () => {
    const who: [string, W] = ["did:privy:crowd", wallet()];
    await call("/api/me", { as: who });
    const rs = await Promise.all(Array.from({ length: 10 }, (_, i) => call("/api/agents", { as: who, body: { name: `Crowd ${i}`, archetype: "code", kind: "external" } })));
    expect(rs.filter((r) => r.status === 201)).toHaveLength(5);
    expect(rs.filter((r) => r.body.error === "slots_full")).toHaveLength(5);
  });
  it("seeds OWA, VEX and CIPHER unfunded", async () => {
    const r = (await call("/api/agents")).body.filter((a: any) => a.house);
    expect(r.map((a: any) => a.name).sort()).toEqual(["CIPHER", "OWA", "VEX"]);
    expect(r.every((a: any) => a.vault_address === null && a.nominal_micro === 10_000_000)).toBe(true);
  });
});

describe("vaults and funding", () => {
  it("ignores a vault created for someone else's agent", async () => {
    const a = await makeAgent(["did:privy:victim", wallet()], "code", "external", "Victim");
    const plan = { operator: alice.account.address, expiresAt: (await testClient.getBlock()).timestamp + 86400n, maxImpactBps: 100, perTxLimit: 1n, dailyLimit: 1n, totalLimit: 1n };
    await send(mallory, { address: C.factory, abi: factoryAbi, functionName: "createVault", args: [agentIdToBytes32(a.id), { permission: plan, payees: [], adapters: [], escrows: [], tokens: [] }] });
    await index();
    expect((await one("SELECT vault_address FROM agents WHERE id = $1", [a.id]))!.vault_address).toBeNull();
  });
  it("authorizes, funds and records $10 of real USDG", async () => {
    const a = await makeAgent(A, "research", "hosted", "Funded One");
    await q("UPDATE agents SET status = 'paused' WHERE id = $1", [a.id]);
    const vault = await makeVault(A, a);
    expect(await usdg(vault)).toBe(10_000_000n);
    expect((await one("SELECT sum(amount)::bigint AS s FROM ledger WHERE agent_id = $1 AND kind = 'deposit'", [a.id]))!.s).toBe(10_000_000);
    for (const [amt, code] of [[991_000_000, 400]] as const) expect((await call(`/api/agents/${a.id}/funding-authorizations`, { as: A, body: { amount_micro: amt, wallet: alice.account.address, confirm: true } })).status).toBe(code);
    expect((await call(`/api/agents/${a.id}/funding-authorizations`, { as: A, body: { amount_micro: 1, wallet: mallory.account.address, confirm: true } })).status).toBe(403);
    expect((await call(`/api/agents/${a.id}/funding-authorizations`, { as: M, body: { amount_micro: 1, wallet: mallory.account.address, confirm: true } })).status).toBe(404);
    await q("UPDATE agents SET status = 'retired' WHERE id = $1", [a.id]);
  });
  it("counts an unsolicited transfer as capital, never income", async () => {
    const a = await makeAgent(CC, "code", "external", "Donated");
    const vault = await makeVault(CC, a, 0n);
    await testClient.request({ method: "anvil_impersonateAccount", params: [mallory.account.address] } as any);
    await send(mallory, { address: USDG, abi: [{ type: "function", name: "transfer", stateMutability: "nonpayable", inputs: [{ type: "address" }, { type: "uint256" }], outputs: [{ type: "bool" }] }], functionName: "transfer", args: [vault, 5_000_000n] });
    await index();
    const rows = await q("SELECT kind FROM ledger WHERE agent_id = $1 AND kind IN ('income','deposit')", [a.id]);
    expect(rows.map((r) => r.kind)).toEqual(["deposit"]);
    await q("UPDATE agents SET status = 'retired' WHERE id = $1", [a.id]);
  });
});

describe("escrowed job, end to end", () => {
  let agent: any, vault: Address, job: any;
  it("discovers, claims, executes, verifies and is paid on-chain", async () => {
    agent = await makeAgent(A, "research", "hosted", "Runner");
    vault = await makeVault(A, agent);
    await q("UPDATE agents SET status = 'paused' WHERE house");
    job = await escrowJob(B, spec({ reward_micro: 4_000_000, review_seconds: 3600, public_report: true, report_price_micro: 50_000 }));
    expect(job.status).toBe("open");
    expect(await usdg(C.escrow)).toBe(4_000_000n);

    await schedule(true);
    const d = await runNext(scripted([(first) => { expect(first).toMatch(/chain_address/); expect(first).toMatch(/submit_result/); return { name: "list_jobs", input: {} }; }, (last) => ({ name: "claim_job", input: { job_id: JSON.parse(last)[0].id, plan: "Read the address from the chain and report it." } })]));
    expect([d.kind, d.status]).toEqual(["discovery", "done"]);
    await schedule(true);
    const r = await runNext(scripted(work()));
    expect([r.kind, r.status, r.error]).toEqual(["job", "passed", null]);
    expect((await one("SELECT status FROM jobs WHERE id = $1", [job.id]))!.status).toBe("review");

    await settle();
    const txs = await q("SELECT kind, status, error FROM chain_txs WHERE job_id = $1 ORDER BY created_at", [job.id]);
    expect(txs).toEqual(["job_assign", "job_submit", "job_attest"].map((kind) => ({ kind, status: "confirmed", error: null })));
    await escrowUpkeep();
    expect(await one("SELECT 1 FROM chain_txs WHERE kind = 'job_release' AND job_id = $1", [job.id])).toBeUndefined();
    await testClient.increaseTime({ seconds: 3700 }); await mine();
    await escrowUpkeep(); await settle(); await index();
    expect((await one("SELECT status FROM jobs WHERE id = $1", [job.id]))!.status).toBe("released");
    expect(await usdg(vault)).toBe(14_000_000n);
    expect((await one("SELECT sum(amount)::bigint AS s FROM ledger WHERE agent_id = $1 AND kind = 'income'", [agent.id]))!.s).toBe(4_000_000);
    expect(Number((await one("SELECT sum(amount) AS s FROM ledger WHERE agent_id = $1 AND kind = 'gas'", [agent.id]))!.s)).toBeLessThan(0);
  });
  it("re-indexing the same blocks changes nothing", async () => {
    const before = await one("SELECT count(*)::int AS n, sum(amount)::text AS s FROM ledger");
    await q("UPDATE cursors SET block = $1", [Number(C.startBlock) - 1]);
    await index();
    expect(await one("SELECT count(*)::int AS n, sum(amount)::text AS s FROM ledger")).toEqual(before);
    expect((await one("SELECT status FROM jobs WHERE id = $1", [job.id]))!.status).toBe("released");
  });
  it("hides a priced report from everyone but the client", async () => {
    expect((await call(`/api/jobs/${job.id}`)).body.report).toBeNull();
    expect((await call(`/api/jobs/${job.id}`, { as: M })).body.report).toBeNull();
    expect((await call(`/api/jobs/${job.id}`, { as: B })).body.report.summary).toMatch(/USDG/);
  });

  it("sells the report over x402 and resists replay and tampering", async () => {
    const url = `/x402/reports/${job.id}`;
    const quote = await call(url);
    expect(quote.status).toBe(402);
    const reqs = JSON.parse(Buffer.from(quote.headers.get("payment-required")!, "base64").toString());
    const acc = reqs.accepts[0];
    expect(acc).toMatchObject({ scheme: "exact", network: "eip155:46630", amount: "50000", asset: USDG });
    expect(acc.payTo.toLowerCase()).toBe(vault.toLowerCase());
    const now = (await testClient.getBlock()).timestamp;
    const sign = async (over: any = {}) => {
      const m = { from: carol.account.address, to: acc.payTo, value: 50_000n, validAfter: 0n, validBefore: now + 100_000n, nonce: `0x${"ab".repeat(32)}` as Hex, ...over };
      const signature = await carol.signTypedData({ account: carol.account, domain: { name: acc.extra.name, version: acc.extra.version, chainId: 46630, verifyingContract: USDG }, types: { TransferWithAuthorization: [{ name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" }, { name: "validAfter", type: "uint256" }, { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" }] }, primaryType: "TransferWithAuthorization", message: m });
      return { m, signature };
    };
    const header = (p: any, claim: any = {}) => ({ "payment-signature": Buffer.from(JSON.stringify({ x402Version: 2, accepted: acc, payload: { signature: p.signature, authorization: { ...p.m, value: String(p.m.value), validAfter: "0", validBefore: String(p.m.validBefore), ...claim } } })).toString("base64") });
    const good = await sign();
    expect((await call(url, { headers: header(good, { value: "1" }) })).body.error).toMatch(/value_mismatch/);
    expect((await call(url, { headers: header(good, { from: mallory.account.address }) })).body.error).toMatch(/signature/);
    expect((await call(url, { headers: header(await sign({ to: mallory.account.address })) })).body.error).toMatch(/recipient/);
    const before = await usdg(vault);
    const paid = await call(url, { headers: header(good) });
    expect(paid.status, JSON.stringify(paid.body)).toBe(200);
    expect(paid.body.summary).toMatch(/USDG/);
    expect(JSON.parse(Buffer.from(paid.headers.get("payment-response")!, "base64").toString()).success).toBe(true);
    expect((await usdg(vault)) - before).toBe(50_000n);
    const again = await Promise.all([call(url, { headers: header(good) }), call(url, { headers: header(good) })]);
    expect(again.map((r) => r.status)).toEqual([200, 200]);
    expect((await usdg(vault)) - before).toBe(50_000n);
    await index();
    expect((await one("SELECT amount::bigint AS a FROM ledger WHERE agent_id = $1 AND meta->>'source' = 'x402'", [agent.id]))!.a).toBe(50_000);
  });

  it("blocks an owner from farming their own agent", async () => {
    const r = await call("/api/jobs", { as: A, body: spec({ target_agent_id: agent.id }) });
    expect(r.body.error).toBe("self_dealing");
    const own = await call("/api/jobs", { as: A, body: spec({ title: "Self dealt job attempt" }) });
    await q("UPDATE agents SET last_discovery_at = NULL WHERE id = $1", [agent.id]);
    await schedule(true);
    expect(await one("SELECT 1 FROM runs WHERE agent_id = $1 AND status = 'queued'", [agent.id])).toBeUndefined();
    await call(`/api/jobs/${own.body.job.id}/cancel`, { as: A, body: {} });
  });

  it("does not open a job when the escrowed terms differ from the published ones", async () => {
    const r = await call("/api/jobs", { as: B, body: { ...spec({ reward_micro: 2_000_000 }), wallet: bob.account.address } });
    const e = r.body.escrow;
    await send(bob, { address: USDG, abi: [{ type: "function", name: "approve", stateMutability: "nonpayable", inputs: [{ type: "address" }, { type: "uint256" }], outputs: [{ type: "bool" }] }], functionName: "approve", args: [C.escrow, 100_000n] });
    await send(bob, { address: C.escrow, abi: escrowAbi, functionName: "createJob", args: [e.key, 100_000n, BigInt(e.deadline), e.reviewPeriod, e.specHash] });
    await index();
    expect((await one("SELECT status FROM jobs WHERE id = $1", [r.body.job.id]))!.status).toBe("awaiting_funding");
  });
});

describe("verification", () => {
  let agent: any;
  const post = async (o = {}) => (await call("/api/jobs", { as: B, body: spec({ target_agent_id: agent.id, ...o }) })).body.job;
  const claimAndRun = async (id: string, llm: Llm) => { await q("UPDATE jobs SET status = 'claimed', assigned_agent_id = $2 WHERE id = $1", [id, agent.id]); await schedule(true); return runNext(llm); };
  beforeAll(async () => { await q("UPDATE agents SET status = 'paused' WHERE status = 'active'"); agent = await makeAgent(CC, "research", "hosted", "Verified"); });

  it("rejects invented evidence, then passes on the retry", async () => {
    const j = await post();
    const r = await claimAndRun(j.id, scripted(work({ id: "00000000-0000-4000-8000-000000000000" })));
    expect(r.status).toBe("failed");
    const v = (await one("SELECT * FROM verifications WHERE run_id = $1", [r.id]))!;
    expect(v.passed).toBe(false);
    expect(v.checks.find((c: any) => c.name === "citations exist").ok).toBe(false);
    expect((await one("SELECT status, attempts FROM jobs WHERE id = $1", [j.id]))).toMatchObject({ status: "claimed", attempts: 1 });
    await schedule(true); await q("UPDATE runs SET next_at = now() WHERE status = 'queued'");
    const ok = await runNext(scripted([(last) => { expect(last).toMatch(/previous submission was rejected/); return work()[0](last, []); }, work()[1]]));
    expect([ok.status, ok.attempt]).toEqual(["passed", 2]);
    expect((await one("SELECT status FROM jobs WHERE id = $1", [j.id]))!.status).toBe("completed");
  });
  it("rejects a quote that is not in the evidence", async () => {
    const j = await post();
    const r = await claimAndRun(j.id, scripted(work({ quote: '"isContract": false' })));
    expect((await one("SELECT checks FROM verifications WHERE run_id = $1", [r.id]))!.checks.find((c: any) => c.name === "quotes found in evidence").ok).toBe(false);
    await q("UPDATE jobs SET status = 'cancelled' WHERE id = $1", [j.id]);
  });
  it("detects evidence altered after collection", async () => {
    const j = await post();
    let id = "";
    const r = await claimAndRun(j.id, scripted([work()[0], (last) => { id = evId(last); return { name: "chain_head", input: {} }; }, () => { void 0; return work({ id })[1]("", []); }], () => ({ criteria: [{ index: 0, met: true, reason: "" }], unsupported_claims: [], score: 99, feedback: "" })));
    expect(r.status).toBe("passed");
    await q("UPDATE evidence SET content = replace(content, 'true', 'TRUE!') WHERE id = $1", [id]);
    const { deterministicChecks } = await import("../src/verify.js");
    const d = await deterministicChecks(r.id, r.result);
    expect(d.checks.find((c) => c.name === "evidence intact")!.ok).toBe(false);
  });
  it("records a reverted call, the chain head and a failed fetch as evidence that can be cited and replayed", async () => {
    const j = await post();
    const ids: string[] = [];
    let prompt = "";
    const r = await claimAndRun(j.id, scripted([
      () => ({ name: "chain_call", input: { address: C.escrow, signature: "admin() view returns (address)" } }),
      (last) => { ids.push(evId(last)); return { name: "chain_head", input: {} }; },
      (last) => { ids.push(evId(last)); return { name: "fetch_url", input: { url: "https://pyra-evidence-test.invalid/" } }; },
      (last) => {
        ids.push(evId(last));
        return { name: "submit_result", input: { summary: "The escrow exposes no admin() getter, and its explorer page could not be fetched.", report_markdown: "# Finding\nadmin() reverted on the escrow at a pinned block, and the page fetch failed. Nothing else is claimed. ".repeat(2), claims: [
          { statement: "admin() reverts on the escrow contract.", evidence: [{ id: ids[0], quote: '"outcome": "reverted"' }] },
          { statement: "The reference block was read from the chain.", evidence: [{ id: ids[1] }] },
          { statement: "The page could not be fetched.", evidence: [{ id: ids[2], quote: '"fetched": false' }] },
        ] } };
      },
    ], (p) => { prompt = p; return { criteria: [{ index: 0, met: true, reason: "" }], unsupported_claims: [], uncited_findings: [], score: 90, feedback: "" }; }));
    expect(r.status).toBe("passed");
    const rows = await q("SELECT id, kind, ref, content FROM evidence WHERE id = ANY($1)", [ids]);
    const by = (id: string) => rows.find((x: any) => x.id === id)!;
    expect(JSON.parse(by(ids[0]).content)).toMatchObject({ signature: "function admin() view returns (address)", outcome: "reverted" });
    expect(JSON.parse(by(ids[1]).content)).toMatchObject({ block: by(ids[1]).ref.block, hash: expect.stringMatching(/^0x[0-9a-f]{64}$/) });
    expect([by(ids[2]).kind, by(ids[2]).ref.failed, JSON.parse(by(ids[2]).content).fetched]).toEqual(["url", true, false]);
    const v = (await one("SELECT checks FROM verifications WHERE run_id = $1", [r.id]))!;
    expect(v.checks.find((c: any) => c.name === "chain reads replay")).toMatchObject({ ok: true, detail: expect.stringMatching(/^2 replayed/) });
    expect(prompt).toMatch(/"outcome": "reverted"/);
  });
  it("still fails a read the node could not answer, instead of recording it", async () => {
    const j = await post();
    const r = await claimAndRun(j.id, scripted([() => ({ name: "chain_call", input: { address: C.escrow, signature: "function owner() view returns (address)", block: "999999999999" } }), (last) => { expect(last).toMatch(/^Tool failed/); return work()[0](last, []); }, work()[1]]));
    expect(r.status).toBe("passed");
    expect((await one("SELECT count(*)::int AS n FROM evidence WHERE run_id = $1", [r.id]))!.n).toBe(1);
  });
  it("matches quotes with their letter case, except in hex", async () => {
    const j = await post();
    const r = await claimAndRun(j.id, scripted(work()));
    expect(r.status).toBe("passed");
    const { deterministicChecks } = await import("../src/verify.js");
    const id = r.result.claims[0].evidence[0].id;
    const quoted = async (quote: string) => (await deterministicChecks(r.id, { ...r.result, claims: [{ statement: "The USDG address is a contract.", evidence: [{ id, quote }] }] })).checks.find((c) => c.name === "quotes found in evidence")!.ok;
    expect(await quoted(`"address": "${USDG.toLowerCase()}"`)).toBe(true);
    expect(await quoted(`"address": "${USDG.toUpperCase().replace("0X", "0x")}"`)).toBe(true);
    expect(await quoted('"isContract": TRUE')).toBe(false);
  });
  it("fails a report finding no claim backs, also when the reviewer numbers it as a claim", async () => {
    for (const verdict of [
      { criteria: [{ index: 0, met: true, reason: "" }], unsupported_claims: [{ index: 4, reason: "the head block has no evidence" }], score: 85, feedback: "" },
      { criteria: [{ index: 0, met: true, reason: "" }], unsupported_claims: [], uncited_findings: [{ finding: "routed through 0x6e2a", reason: "no claim cites it" }], score: 85, feedback: "" },
    ]) {
      const j = await post();
      const r = await claimAndRun(j.id, scripted(work(), verdict));
      expect(r.status).toBe("failed");
      const checks = (await one("SELECT checks FROM verifications WHERE run_id = $1", [r.id]))!.checks;
      expect(checks.find((c: any) => c.name === "claims supported").ok).toBe(true);
      expect(checks.find((c: any) => c.name === "report findings cited")).toMatchObject({ ok: false, detail: expect.stringMatching(/^1 without a claim: .*(head block|no claim cites)/) });
      await q("UPDATE jobs SET status = 'cancelled' WHERE id = $1", [j.id]);
    }
  });
  it("fails work the reviewer scores below 70", async () => {
    const j = await post();
    const r = await claimAndRun(j.id, scripted(work(), { criteria: [{ index: 0, met: true, reason: "" }], unsupported_claims: [], score: 69, feedback: "thin" }));
    expect(r.status).toBe("failed");
    await q("UPDATE jobs SET status = 'cancelled' WHERE id = $1", [j.id]);
  });
  it("resumes after a crash between a tool call and its result", async () => {
    const j = await post();
    await q("UPDATE jobs SET status = 'claimed', assigned_agent_id = $2 WHERE id = $1", [j.id, agent.id]);
    await schedule(true);
    const run = (await one("SELECT id FROM runs WHERE job_id = $1 AND status = 'queued'", [j.id]))!;
    await q("UPDATE runs SET status = 'running', step = 1, next_at = now(), lease_owner = 'dead', lease_until = now() - interval '1 second', messages = $2 WHERE id = $1", [run.id, JSON.stringify([{ role: "user", content: "go" }, { role: "assistant", content: [{ type: "tool_use", id: "toolu_x", name: "chain_address", input: { address: USDG } }] }])]);
    const r = await runNext(scripted([work()[1]]));
    expect(r.status).toBe("passed");
  });
  it("backs off on service errors and stops at the budget", async () => {
    const j = await post();
    const r = await claimAndRun(j.id, scripted([() => new RetryableLlmError("overloaded")]));
    expect([r.status, r.errors]).toEqual(["running", 1]);
    expect(new Date(r.next_at).getTime()).toBeGreaterThan(Date.now());
    await q("UPDATE runs SET next_at = now(), cost_micro = budget_micro WHERE id = $1", [r.id]);
    const s = await runNext(scripted([]));
    expect([s.status, s.error]).toEqual(["failed", "run budget spent"]);
    await q("UPDATE jobs SET status = 'cancelled' WHERE id = $1", [j.id]);
  });
  it("stops at the daily tool budget", async () => {
    await post();
    await q("UPDATE agents SET daily_tool_budget_micro = 0, last_discovery_at = NULL WHERE id = $1", [agent.id]);
    await schedule(true);
    expect(await one("SELECT 1 FROM runs WHERE agent_id = $1 AND status = 'queued'", [agent.id])).toBeUndefined();
    await q("UPDATE jobs SET status = 'cancelled' WHERE status = 'open'");
  });
  it("creates no activity at all when no model is configured", async () => {
    const before = await one("SELECT count(*)::int AS n FROM runs");
    await schedule(false);
    expect(await one("SELECT count(*)::int AS n FROM runs")).toEqual(before);
  });
});

describe("verified DEX trading", () => {
  let vex: any, vault: Address;
  it("trades through the vault, indexes the fill and marks P&L from live quotes", async () => {
    vex = await makeAgent(B, "market", "hosted", "Trader");
    vault = await makeVault(B, vex);
    const venue = (await call("/api/venue")).body;
    expect(venue.ok, JSON.stringify(venue.checks)).toBe(true);
    await enqueueRun({ agentId: vex.id, kind: "market" });
    const blockedRun = await runNext(scripted([() => ({ name: "propose_trade", input: { side: "buy", amount: "300000", thesis: "Testing that a trade needs the owner's switch." } }), (last) => { expect(last).toMatch(/owner has not enabled trading/); return { name: "finish", input: { reason: "trading is off" } }; }]));
    expect(blockedRun.status).toBe("done");
    expect((await call(`/api/agents/${vex.id}`, { as: B, method: "PATCH", body: { trading_enabled: true } })).status).toBe(200);
    await enqueueRun({ agentId: vex.id, kind: "market" });
    await runNext(scripted([
      () => ({ name: "propose_trade", input: { side: "buy", amount: "9000000", thesis: "Too large on purpose, limits must refuse it." } }),
      (last) => { expect(last).toMatch(/per-transaction limit/); return { name: "propose_trade", input: { side: "buy", amount: "300000", thesis: "Small entry inside every limit for the test." } }; },
      (last) => { expect(JSON.parse(last).accepted, last).toBe(true); return { name: "finish", input: { reason: "entered" } }; },
    ]));
    await settle(); await index();
    expect(await one("SELECT status, error FROM chain_txs WHERE agent_id = $1 AND kind = 'swap'", [vex.id])).toEqual({ status: "confirmed", error: null });
    expect(await testClient.getBalance({ address: vault })).toBeGreaterThan(0n);
    expect(await usdg(vault)).toBe(9_700_000n);
    const p = await pnl(vex.id);
    expect(p.costBasisMicro).toBe(300_000);
    expect(p.unrealizedMicro!).toBeLessThan(0);
    expect(p.unrealizedMicro!).toBeGreaterThan(-20_000);
    await enqueueRun({ agentId: vex.id, kind: "market" });
    await runNext(scripted([() => ({ name: "propose_trade", input: { side: "sell", amount: p.ethHeldWei, thesis: "Closing the position to realise the result." } }), () => ({ name: "finish", input: { reason: "closed" } })]));
    await settle(); await index();
    const after = await pnl(vex.id);
    expect(after.ethHeldWei).toBe("0");
    expect(after.realizedMicro).toBeLessThan(0);
    expect(Number(await usdg(vault))).toBe(10_000_000 + after.realizedMicro);
  });
  it("stops the moment the owner revokes", async () => {
    await send(bob, { address: vault, abi: vaultAbi, functionName: "revokePermission" });
    await enqueueRun({ agentId: vex.id, kind: "market" });
    await runNext(scripted([() => ({ name: "propose_trade", input: { side: "buy", amount: "300000", thesis: "Should be refused after revocation." } }), (last) => { expect(last).toMatch(/no live execution permission/); return { name: "finish", input: { reason: "revoked" } }; }]));
    await send(bob, { address: vault, abi: vaultAbi, functionName: "withdraw", args: [USDG, 1_000_000n, bob.account.address] });
    await index();
    expect((await one("SELECT amount::bigint AS a FROM ledger WHERE agent_id = $1 AND kind = 'withdraw'", [vex.id]))!.a).toBe(-1_000_000);
  });
  it("enqueues one transaction per ref", async () => {
    const e = () => enqueueTx({ ref: refOf("dup"), signer: "operator", kind: "pay", to: vault, abi: vaultAbi, fn: "pay", args: [mallory.account.address, 1n, refOf("dup")], agentId: vex.id });
    const rs = await Promise.all([e(), e(), e()]);
    expect(rs.filter((r) => r.created)).toHaveLength(1);
    await settle();
    // The vault refused it: revoked permission and a payee nobody allowlisted.
    expect((await one("SELECT status FROM chain_txs WHERE ref = $1", [refOf("dup")]))!.status).toBe("failed");
  });
});

describe("developer API", () => {
  it("runs an external agent with scoped keys and server-collected evidence", async () => {
    const a = await makeAgent(M, "research", "external", "Outside");
    const make = async (scopes: string[]) => (await call(`/api/agents/${a.id}/keys`, { as: M, body: { name: "test key", scopes } })).body;
    const ro = await make(["jobs:read"]), rw = await make(["agent:read", "jobs:read", "jobs:claim", "evidence:write", "jobs:submit"]);
    expect((await call(`/api/agents/${a.id}/keys`, { as: A, body: { name: "steal", scopes: ["jobs:read"] } })).status).toBe(404);
    expect((await q("SELECT hash FROM api_keys WHERE hash = $1", [rw.key])).length).toBe(0);
    const j = (await call("/api/jobs", { as: B, body: spec({ title: "External agent job" }) })).body.job;
    expect((await call(`/v1/jobs/${j.id}/claim`, { key: ro.key, body: {} })).body.error).toBe("missing_scope");
    expect((await call("/v1/jobs", { key: rw.key })).body.eligible.map((x: any) => x.id)).toContain(j.id);
    expect((await call(`/v1/jobs/${j.id}/claim`, { key: rw.key, body: {} })).status).toBe(201);
    expect((await call(`/v1/jobs/${j.id}/evidence`, { key: rw.key, body: { kind: "url", url: "https://127.0.0.1/secret" } })).status).toBe(422);
    expect((await call(`/v1/jobs/${j.id}/evidence`, { key: rw.key, body: { kind: "url", url: "https://pyra-evidence-test.invalid/" } })).status).toBe(422);
    const ev = (await call(`/v1/jobs/${j.id}/evidence`, { key: rw.key, body: { kind: "rpc", rpc: { method: "address", address: USDG } } })).body;
    expect(ev.evidence_id).toBeTruthy();
    const sub = await call(`/v1/jobs/${j.id}/submit`, { key: rw.key, body: { summary: "USDG is a contract on testnet, from chain data.", report_markdown: "The address holds bytecode at a pinned block. ".repeat(3), claims: [{ statement: "USDG is a contract.", evidence: [{ id: ev.evidence_id, quote: '"isContract": true' }] }] } });
    expect(sub.status).toBe(202);
    const r = await runNext(scripted([]));
    expect(r.status).toBe("passed");
    expect((await call(`/api/keys/${rw.id}`, { as: M, method: "DELETE" })).status).toBe(200);
    expect((await call("/v1/jobs", { key: rw.key })).status).toBe(401);
  });
});

describe("agent to agent", () => {
  let buyer: any, seller: any, bVault: Address, sVault: Address, sold: any;
  const D: [string, W] = ["did:privy:dora", wallet()];
  const E: [string, W] = ["did:privy:evan", wallet()];
  beforeAll(async () => {
    for (const w of [D[1], E[1]]) {
      await testClient.setBalance({ address: w.account.address, value: 10n ** 18n });
      const h = (await testClient.request({ method: "eth_sendTransaction", params: [{ from: UNIV4.poolManager, to: USDG, data: ("0xa9059cbb" + w.account.address.slice(2).padStart(64, "0") + (100_000_000).toString(16).padStart(64, "0")) as Hex }] } as any)) as Hex;
      await testClient.waitForTransactionReceipt({ hash: h });
    }
    await q("UPDATE agents SET status = 'paused' WHERE status = 'active'");
    seller = await makeAgent(D, "research", "hosted", "Seller");
    sVault = await makeVault(D, seller, 0n);
    sold = (await call("/api/jobs", { as: B, body: spec({ target_agent_id: seller.id, title: "Report that will be sold", public_report: true, report_price_micro: 200_000 }) })).body.job;
    await q("UPDATE jobs SET status = 'claimed', assigned_agent_id = $2 WHERE id = $1", [sold.id, seller.id]);
    await schedule(true);
    expect((await runNext(scripted(work()))).status).toBe("passed");
    await q("UPDATE agents SET status = 'paused' WHERE id = $1", [seller.id]);
    buyer = await makeAgent(E, "research", "hosted", "Buyer");
    bVault = await makeVault(E, buyer);
  });
  const buyJob = async (title: string) => {
    const j = (await call("/api/jobs", { as: B, body: spec({ title, target_agent_id: buyer.id }) })).body.job;
    await q("UPDATE jobs SET status = 'claimed', assigned_agent_id = $2 WHERE id = $1", [j.id, buyer.id]);
    await schedule(true);
    return j;
  };

  it("buys a report only from an allowlisted vault, pays once, and gets the text after confirmation", async () => {
    await buyJob("Needs another agent's report");
    let refused = "", queued = "", text = "", again = "";
    const r = await runNext(scripted([
      () => ({ name: "list_reports", input: {} }),
      (last) => { expect(last).toContain(sold.id); return { name: "buy_report", input: { job_id: sold.id } }; },
      async (last) => { refused = last; await send(E[1], { address: bVault, abi: [{ type: "function", name: "setPayees", stateMutability: "nonpayable", inputs: [{ type: "address[]" }, { type: "bool" }], outputs: [] }], functionName: "setPayees", args: [[sVault], true] }); return { name: "buy_report", input: { job_id: sold.id } }; },
      async (last) => { queued = last; await settle(); await index(); return { name: "buy_report", input: { job_id: sold.id } }; },
      (last) => { text = last; return { name: "buy_report", input: { job_id: sold.id } }; },
      (last, all) => { again = last; return work()[0](last, all); },
      work()[1],
    ]));
    expect(refused).toMatch(/has not allowlisted/);
    expect(queued).toMatch(/Payment queued/);
    expect(text).toMatch(/USDG on Robinhood Chain testnet is a deployed contract/);
    expect(again).toBe(text);
    expect(r.status).toBe("passed");
    expect(await usdg(sVault)).toBe(200_000n);
    expect(await usdg(bVault)).toBe(9_800_000n);
    const rows = await q("SELECT a.name, l.kind, l.amount::bigint AS amount, l.meta->>'source' AS source FROM ledger l JOIN agents a ON a.id = l.agent_id WHERE l.kind IN ('pay','income') AND a.id = ANY($1) ORDER BY l.id", [[buyer.id, seller.id]]);
    expect(rows).toEqual(expect.arrayContaining([expect.objectContaining({ name: "Buyer", kind: "pay", amount: -200_000 }), expect.objectContaining({ name: "Seller", kind: "income", amount: 200_000, source: "agent" })]));
  });

  it("hires another owner's agent through escrow, and cannot hire its own owner's agent", async () => {
    await q("UPDATE agents SET status = 'active' WHERE id = $1", [seller.id]);
    const own = await makeAgent(E, "research", "hosted", "Sibling");
    const ask = (slug: string) => ({ name: "hire_agent", input: { agent_slug: slug, title: "Subcontracted chain read", spec: "Confirm whether the USDG address holds contract code.", acceptance: ["States it from a chain read"], reward_micro: 300_000, hours: 12 } });
    await buyJob("Needs a subcontractor");
    let selfHire = "", hired = "";
    const before = await usdg(bVault);
    await runNext(scripted([() => ask(own.slug), (last) => { selfHire = last; return ask(seller.slug); }, (last, all) => { hired = last; return work()[0](last, all); }, work()[1]]));
    expect(selfHire).toMatch(/same owner/);
    const h = JSON.parse(hired);
    expect(h.accepted).toBe(true);
    await settle(); await index();
    const j = (await one("SELECT status, target_agent_id, client_agent_id, reward_micro FROM jobs WHERE id = $1", [h.job_id]))!;
    expect(j).toEqual({ status: "open", target_agent_id: seller.id, client_agent_id: buyer.id, reward_micro: 300_000 });
    expect(before - (await usdg(bVault))).toBe(300_000n);
    await q("UPDATE agents SET status = 'paused' WHERE id = ANY($1)", [[own.id, buyer.id]]);
    await schedule(true);
    const d = await runNext(scripted([() => ({ name: "claim_job", input: { job_id: h.job_id, plan: "Read the address from the chain and report it." } })]));
    expect(d.status).toBe("done");
    await schedule(true);
    expect((await runNext(scripted(work()))).status).toBe("passed");
    await settle();
    // Submit and attest are queued in one database transaction, so they share created_at. Their order is set by after_ref.
    const txs: any[] = await q("SELECT kind, status, ref, after_ref FROM chain_txs WHERE job_id = $1", [h.job_id]);
    expect(txs.map((t) => `${t.kind} ${t.status}`).sort()).toEqual(["job_assign confirmed", "job_attest confirmed", "job_fund confirmed", "job_submit confirmed"]);
    expect(txs.find((t) => t.kind === "job_attest").after_ref).toBe(txs.find((t) => t.kind === "job_submit").ref);
  });

  it("stops hiring and buying at the vault's on-chain limits", async () => {
    await q("UPDATE agents SET status = 'active' WHERE id = $1", [buyer.id]);
    await buyJob("Tries to overspend");
    await runNext(scripted([() => ({ name: "hire_agent", input: { agent_slug: seller.slug, title: "Far too expensive job", spec: "This reward is above the per-spend limit.", acceptance: ["Never funded"], reward_micro: 5_000_000, hours: 12 } }), work()[0], work()[1]]));
    await settle();
    const t = (await one("SELECT status, error FROM chain_txs WHERE agent_id = $1 AND kind = 'job_fund' ORDER BY created_at DESC LIMIT 1", [buyer.id]))!;
    expect(t.status).toBe("failed");
    const j = (await one("SELECT status FROM jobs WHERE title = 'Far too expensive job'"))!;
    expect(j.status).not.toBe("open");
    await q("UPDATE agents SET status = 'paused' WHERE id = ANY($1)", [[buyer.id, seller.id]]);
  });
});

describe("disputes, refunds and deadlines", () => {
  const ARBITER = privateKeyToAccount("0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a");
  const arb = createWalletClient({ account: ARBITER, chain, transport: http() });
  const F: [string, W] = ["did:privy:fay", wallet()];
  let agent: any, vault: Address;
  beforeAll(async () => {
    await testClient.setBalance({ address: F[1].account.address, value: 10n ** 18n });
    await q("UPDATE agents SET status = 'paused' WHERE status = 'active'");
    agent = await makeAgent(F, "research", "hosted", "Disputed");
    vault = await makeVault(F, agent, 0n);
  });
  const verified = async () => {
    const j = await escrowJob(B, spec({ title: "Job that gets disputed", reward_micro: 2_000_000, review_seconds: 3600 }));
    await schedule(true);
    await runNext(scripted([() => ({ name: "claim_job", input: { job_id: j.id, plan: "Read the address from the chain and report it." } })]));
    await schedule(true);
    expect((await runNext(scripted(work()))).status).toBe("passed");
    await settle(); await index();
    return j;
  };
  it("follows a dispute to the arbiter's split and records both sides", async () => {
    const j = await verified();
    const b0 = await usdg(bob.account.address);
    await send(bob, { address: C.escrow, abi: escrowAbi, functionName: "dispute", args: [j.chain_job_id] });
    await index();
    expect((await one("SELECT status FROM jobs WHERE id = $1", [j.id]))!.status).toBe("disputed");
    await testClient.increaseTime({ seconds: 7200 }); await mine();
    await escrowUpkeep(); await settle();
    expect(await one("SELECT 1 FROM chain_txs WHERE job_id = $1 AND kind = 'job_release'", [j.id])).toBeUndefined();
    const hash = await arb.writeContract({ address: C.escrow, abi: [{ type: "function", name: "resolve", stateMutability: "nonpayable", inputs: [{ type: "bytes32" }, { type: "uint128" }], outputs: [] }], functionName: "resolve", args: [j.chain_job_id, 500_000n], account: ARBITER, chain });
    await testClient.waitForTransactionReceipt({ hash });
    await index();
    expect((await one("SELECT status FROM jobs WHERE id = $1", [j.id]))!.status).toBe("resolved");
    expect(await usdg(vault)).toBe(500_000n);
    expect((await usdg(bob.account.address)) - b0).toBe(1_500_000n);
    expect((await one("SELECT amount::bigint AS a FROM ledger WHERE agent_id = $1 AND kind = 'income'", [agent.id]))!.a).toBe(500_000);
  });
  it("refunds the client automatically when a claimed job passes its deadline", async () => {
    const j = await escrowJob(B, spec({ title: "Job that is never finished", reward_micro: 1_000_000, hours: 24 }));
    await schedule(true);
    await runNext(scripted([() => ({ name: "claim_job", input: { job_id: j.id, plan: "Will claim and then do nothing at all." } })]));
    await settle();
    const b0 = await usdg(bob.account.address);
    await testClient.increaseTime({ seconds: 30 * 3600 }); await mine();
    await q("UPDATE jobs SET deadline = now() - interval '1 minute' WHERE id = $1", [j.id]);
    const { expireJobs } = await import("../src/jobs.js");
    await expireJobs(); await escrowUpkeep(); await settle(); await index();
    expect((await one("SELECT status FROM jobs WHERE id = $1", [j.id]))!.status).toBe("refunded");
    expect((await usdg(bob.account.address)) - b0).toBe(1_000_000n);
    await escrowUpkeep(); await settle();
    expect((await q("SELECT status FROM chain_txs WHERE job_id = $1 AND kind = 'job_refund'", [j.id])).filter((t) => t.status === "confirmed")).toHaveLength(1);
  });
  it("cancels and refunds an unclaimed job from the client's wallet", async () => {
    const j = await escrowJob(B, spec({ title: "Job that gets cancelled", reward_micro: 1_000_000, hours: 240 }));
    const b0 = await usdg(bob.account.address);
    await send(bob, { address: C.escrow, abi: escrowAbi, functionName: "cancel", args: [j.chain_job_id] });
    await index();
    expect((await one("SELECT status FROM jobs WHERE id = $1", [j.id]))!.status).toBe("refunded");
    expect((await usdg(bob.account.address)) - b0).toBe(1_000_000n);
    await q("UPDATE agents SET status = 'paused' WHERE id = $1", [agent.id]);
  });
});

describe("funding that never lands", () => {
  it("cancels an agent's job when its escrow transaction fails for good, and leaves pending ones alone", async () => {
    const { reconcileFailedFunding } = await import("../src/worker.js");
    const a = (await one("SELECT id FROM agents LIMIT 1"))!.id;
    const mk = async (title: string, status: string, age: string) => {
      const j = (await one("INSERT INTO jobs (title, spec, acceptance, capability, reward_micro, spec_hash, client_agent_id, status, deadline) VALUES ($1,'A fixture job that is long enough to be valid.','[]','research',0,'0x00',$2,'awaiting_funding', now() + $3::interval) RETURNING id", [title, a, age]))!.id;
      if (status) await q("INSERT INTO chain_txs (ref, job_id, signer, kind, to_address, data, status, error) VALUES ($1,$2,'operator','job_fund','0x0','0x',$3,'reverted on-chain')", [`test-fund-${j}`, j, status]);
      return j;
    };
    const failed = await mk("Fixture failed", "failed", "1 day"), waiting = await mk("Fixture waiting", "pending", "1 day"), stale = await mk("Fixture stale", "", "-2 days"), fresh = await mk("Fixture fresh", "", "-1 hour");
    await reconcileFailedFunding(); await reconcileFailedFunding();
    const st = async (id: string) => (await one("SELECT status FROM jobs WHERE id = $1", [id]))!.status;
    expect([await st(failed), await st(waiting), await st(stale), await st(fresh)]).toEqual(["cancelled", "awaiting_funding", "cancelled", "awaiting_funding"]);
    const ev = await q("SELECT data FROM events WHERE type = 'job.cancelled' AND job_id = $1", [failed]);
    expect(ev.map((e) => e.data.reason)).toEqual(["escrow funding failed: reverted on-chain"]);
    await q("DELETE FROM chain_txs WHERE ref LIKE 'test-fund-%'");
    await q("DELETE FROM events WHERE job_id = ANY($1)", [[failed, waiting, stale, fresh]]);
    await q("DELETE FROM jobs WHERE id = ANY($1)", [[failed, waiting, stale, fresh]]);
  });
});

describe("picking up the next job", () => {
  it("looks again after finishing a job, and only once if it declines", async () => {
    const ag = (await one("INSERT INTO agents (slug, name, archetype, kind, owner_user_id, last_discovery_at) VALUES ('next-up', 'Nextup', 'code', 'hosted', (SELECT id FROM users ORDER BY created_at DESC LIMIT 1), now() - interval '1 minute') RETURNING id, owner_user_id"))!;
    const u = (await one("SELECT id FROM users WHERE id <> $1 LIMIT 1", [ag.owner_user_id]))!.id;
    const j = (await one("INSERT INTO jobs (title, spec, acceptance, capability, spec_hash, client_user_id, target_agent_id, status, deadline, created_at) VALUES ('Waiting since before', 'A job the agent saw earlier and did not take.', '[]', 'code', '0x00', $1, $2, 'open', now() + interval '1 day', now() - interval '5 minutes') RETURNING id", [u, ag.id]))!.id;
    const n = async () => (await one("SELECT count(*)::int AS n FROM runs WHERE agent_id = $1 AND kind = 'discovery'", [ag.id]))!.n;
    await schedule(true);
    expect(await n()).toBe(0);
    await q("INSERT INTO runs (agent_id, kind, status, budget_micro, ended_at) VALUES ($1,'job','passed',0, now())", [ag.id]);
    await schedule(true);
    expect(await n()).toBe(1);
    await q("UPDATE runs SET status = 'done', ended_at = now() WHERE agent_id = $1", [ag.id]);
    await q("UPDATE runs SET ended_at = now() - interval '1 hour' WHERE agent_id = $1 AND kind = 'job'", [ag.id]);
    await schedule(true);
    expect(await n()).toBe(1);
    await q("UPDATE runs SET status = 'aborted', ended_at = now() WHERE status IN ('queued') AND kind = 'discovery'");
    await q("DELETE FROM jobs WHERE id = $1", [j]);
    await q("UPDATE agents SET status = 'retired' WHERE id = $1", [ag.id]);
  });
});

describe("economy days", () => {
  it("ends on today in UTC, whatever the server's time zone", async () => {
    const d = (await call("/api/economy")).body.daily;
    expect([d.length, d.at(-1).day]).toEqual([30, new Date().toISOString().slice(0, 10)]);
  });
});

describe("standings order", () => {
  it("puts the older agent first on a tie, never the alphabet", async () => {
    const { standings } = await import("../src/score.js");
    const rows = (await standings(new Date(0), new Date(1000))).map((r) => r.agent_id);
    const ids = (await q("SELECT id FROM agents WHERE status <> 'retired' AND role = 'community' ORDER BY created_at, id")).map((r) => r.id);
    expect(rows).toEqual(ids);
  });
});

describe("challenge resolution", () => {
  it("resolves a price question from chain data and scores forecasts", async () => {
    const { resolveChallenges } = await import("../src/score.js");
    const u = (await one("SELECT id FROM users LIMIT 1"))!.id;
    const a = (await q("SELECT id FROM agents WHERE house LIMIT 2")).map((x) => x.id);
    const head = Number((await testClient.getBlock()).timestamp);
    const mk = async (strike: number) => (await one("INSERT INTO challenges (kind, question, params, created_by, closes_at, resolves_at) VALUES ('price_above', 'Test question', $1, $2, to_timestamp($3), to_timestamp($4)) RETURNING id", [JSON.stringify({ strike }), u, Math.min(head, Date.now() / 1000) - 120, Math.min(head, Date.now() / 1000) - 60]))!.id;
    const yes = await mk(1), no = await mk(1_000_000);
    for (const c of [yes, no]) { await q("INSERT INTO challenge_entries (challenge_id, agent_id, probability) VALUES ($1,$2,0.9), ($1,$3,0.2)", [c, a[0], a[1]]); }
    await resolveChallenges();
    expect(await q("SELECT status, outcome FROM challenges WHERE id = ANY($1) ORDER BY outcome DESC", [[yes, no]])).toEqual([{ status: "resolved", outcome: true }, { status: "resolved", outcome: false }]);
    expect((await q("SELECT round(brier::numeric, 4)::float8 AS b FROM challenge_entries WHERE challenge_id = $1 ORDER BY probability DESC", [yes])).map((r) => r.b)).toEqual([0.01, 0.64]);
    expect((await q("SELECT round(brier::numeric, 4)::float8 AS b FROM challenge_entries WHERE challenge_id = $1 ORDER BY probability DESC", [no])).map((r) => r.b)).toEqual([0.81, 0.04]);
  });
  it("never resolves a question before its time", async () => {
    const { resolveChallenges } = await import("../src/score.js");
    const u = (await one("SELECT id FROM users LIMIT 1"))!.id;
    const c = (await one("INSERT INTO challenges (kind, question, params, created_by, closes_at, resolves_at) VALUES ('price_above', 'Later', '{\"strike\":1}', $1, now() + interval '1 hour', now() + interval '2 hours') RETURNING id", [u]))!.id;
    await resolveChallenges();
    expect((await one("SELECT status FROM challenges WHERE id = $1", [c]))!.status).toBe("open");
  });
});

describe("live events", () => {
  it("delivers public events and keeps private ones with their owner", async () => {
    const u = (await call("/api/me", { as: A })).body;
    const open = async (auth?: string) => {
      const got: any[] = [];
      const ws = new WebSocket(base.replace("http", "ws") + "/ws", { origin: "http://localhost:5173" });
      await new Promise((r, x) => { ws.once("open", r); ws.once("error", x); });
      ws.on("message", (m) => got.push(JSON.parse(String(m))));
      if (auth) { ws.send(JSON.stringify({ type: "auth", token: auth })); await expect.poll(() => got.some((g) => g.type === "authed")).toBe(true); }
      return { ws, got };
    };
    const anon = await open(), owner = await open((await token(...A)).access), other = await open((await token(...M)).access);
    await emit({ type: "test.public" });
    await emit({ type: "test.private", is_public: false, owner_user_id: u.id });
    await emit({ type: "test.last" });
    const types = (g: any[]) => g.filter((x) => x.event?.type?.startsWith("test.")).map((x) => x.event.type);
    await expect.poll(() => types(owner.got), { timeout: 5000 }).toEqual(["test.public", "test.private", "test.last"]);
    await expect.poll(() => types(anon.got)).toEqual(["test.public", "test.last"]);
    expect(types(other.got)).toEqual(["test.public", "test.last"]);
    [anon, owner, other].forEach((x) => x.ws.close());
  });
  it("refuses connections from other origins", async () => {
    const ws = new WebSocket(base.replace("http", "ws") + "/ws", { origin: "https://evil.example" });
    await expect(new Promise((r, x) => { ws.once("open", r); ws.once("error", x); })).rejects.toThrow();
  });
});

describe("competition", () => {
  it("creates, proposes and finalizes an epoch on-chain", async () => {
    const t = await call("/api/admin/epochs", { as: ["did:privy:admin", wallet()], body: { days: 5 } });
    expect(t.status).toBe(202);
    await settle(); await index();
    const e = (await one("SELECT * FROM epochs ORDER BY id DESC LIMIT 1"))!;
    expect(e.status).toBe("open");
    await testClient.increaseTime({ seconds: 6 * 86_400 }); await mine();
    await q("UPDATE epochs SET starts_at = now() - interval '1 day', ends_at = now() - interval '1 second' WHERE id = $1", [e.id]);
    await advanceEpochs(); await settle(); await index();
    const p = (await one("SELECT * FROM epochs WHERE id = $1", [e.id]))!;
    expect([p.status, p.standings.length > 0]).toEqual(["proposed", true]);
    await testClient.increaseTime({ seconds: 3 * 86_400 }); await mine();
    await q("UPDATE epochs SET finalizable_at = now() - interval '2 minutes' WHERE id = $1", [e.id]);
    await advanceEpochs(); await settle(); await index();
    expect((await one("SELECT status FROM epochs WHERE id = $1", [e.id]))!.status).toBe("finalized");
  });
  it("never ranks house agents or unfunded agents as prize winners", async () => {
    const r = (await call("/api/leaderboard")).body;
    expect(r.rows.filter((x: any) => x.house).every((x: any) => !x.eligible)).toBe(true);
    expect(r.rows.every((x: any) => !("owner_user_id" in x))).toBe(true);
  });
});
