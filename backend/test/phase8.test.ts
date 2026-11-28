/**
 * Agent Intelligence V2 with AI billing on, as in production: plans, the provider's sandbox recorded as evidence,
 * memory kept per client, owner approval of sensitive calls, timeouts, stopping a run, and what the Workbench shows.
 * Only the model is scripted. Jobs, verification, metering and the vault are the real ones on the fork.
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { importPKCS8, SignJWT } from "jose";
import { createTestClient, createWalletClient, http, parseAbi, publicActions, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => { process.env.AI_BILLING_TREASURY = "0x00000000000000000000000000000000000a1b11"; process.env.AI_SETTLE_MICRO = "50000"; });

import { factoryAbi, vaultAbi } from "../src/abi.js";
import { review } from "../src/agents.js";
import { billingOn, priceOf } from "../src/billing.js";
import { contracts, network, UNIV4, USDG } from "../src/config.js";
import { migrate, one, pool, q } from "../src/db.js";
import { indexOnce } from "../src/indexer.js";
import { needsApproval, progressOf, withTimeout } from "../src/intelligence.js";
import { COMPUTE_MICRO, type Llm, type LlmTurn } from "../src/llm.js";
import { enqueueRun, leaseRun, processRun } from "../src/runtime.js";
import { attachWs, createApp } from "../src/server.js";
import { llmTools, toolsFor } from "../src/tools.js";
import { Submission } from "../src/verify.js";

const C = contracts!;
const chain = { ...network.chain, rpcUrls: { default: { http: [process.env.RPC_URL!] } } };
const tc = createTestClient({ chain, mode: "anvil", cacheTime: 0, transport: http() }).extend(publicActions);
let server: Server, base: string, closeWs: () => Promise<void>;
const wallet = () => createWalletClient({ account: privateKeyToAccount(generatePrivateKey()), chain, transport: http() });
type W = ReturnType<typeof wallet>;
type Who = [string, W];
const who = (n: string): Who => [`did:privy:p8-${n}`, wallet()];
const ann = who("ann"), ben = who("ben"), cat = who("cat");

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
const mine = () => tc.mine({ blocks: 12 });
const index = async () => { await mine(); for (let i = 0; i < 20; i++) { const r = await indexOnce(); if (!r || r.to >= r.head - 8n) break; } };
const send = async (w: W, p: any) => { const hash = await w.writeContract({ ...p, account: w.account, chain }); const r = await tc.waitForTransactionReceipt({ hash }); if (r.status !== "success") throw new Error("reverted"); return r; };
const approve = (w: W, to: Address, amount: bigint) => send(w, { address: USDG, abi: parseAbi(["function approve(address,uint256) returns (bool)"]), functionName: "approve", args: [to, amount] });
const userId = async ([, w]: Who) => (await one("SELECT user_id FROM user_wallets WHERE address = $1", [w.account.address.toLowerCase()]))!.user_id as string;

// ------------------------------------------------------------------ scripted model
const USE = { input: 1000, output: 400, cacheRead: 2000, cacheWrite: 800, searches: 0 };
type Out = { tool?: [string, unknown]; blocks?: any[]; compute?: number };
type Step = (last: string, all: any[]) => Out | Error;
let ids = 0;
function scripted(steps: Step[], verdict: any = { criteria: [{ index: 0, met: true, reason: "ok" }], unsupported_claims: [], score: 90, feedback: "" }) {
  const llm: Llm & { calls: { tools: any[]; container?: string; first: string }[] } = {
    calls: [],
    async turn({ messages, tools, container, model }): Promise<LlmTurn> {
      const m = messages[messages.length - 1] as any, last = typeof m.content === "string" ? m.content : m.content.map((b: any) => b.content ?? b.text ?? "").join("\n");
      const s = steps[llm.calls.length];
      llm.calls.push({ tools, container, first: typeof messages[0].content === "string" ? messages[0].content : "" });
      if (!s) throw new Error("script ran out");
      const o = s(last, messages);
      if (o instanceof Error) throw o;
      const use = { ...USE, compute: o.compute ?? 0 }, served = model ?? "claude-sonnet-5-5";
      const content = [...(o.blocks ?? []), ...(o.tool ? [{ type: "tool_use", id: `toolu_${Math.random().toString(36).slice(2)}`, name: o.tool[0], input: o.tool[1] }] : [])];
      return { content: content as any, stop: o.tool ? "tool_use" : "end_turn", costMicro: priceOf(served, use), inputTokens: use.input + use.cacheRead, outputTokens: use.output, usage: use, id: `msg_p8_${++ids}`, model: served, container: o.compute ? "cntr_p8" : undefined };
    },
    async review() { return { json: verdict, costMicro: 5000 }; },
  };
  return llm;
}
const evId = (s: string) => /evidence_id: ([0-9a-f-]{36})/.exec(s)![1];
const plan = (...st: [string, string][]): Out => ({ tool: ["update_plan", { steps: st.map(([title, status]) => ({ title, status })) }] });
/** One model call that ran Python in the sandbox and asked to remember something, as the provider returns it. */
const sandboxed = (stdout: string, memo: string): Out => ({
  compute: 1,
  blocks: [
    { type: "server_tool_use", id: "srvtoolu_p8a", name: "bash_code_execution", input: { command: "python3 -c \"print(sum([1,2,3,4]))\"" } },
    { type: "bash_code_execution_tool_result", tool_use_id: "srvtoolu_p8a", content: { type: "bash_code_execution_result", stdout, stderr: "", return_code: 0 } },
  ],
  tool: ["remember", { content: memo, kind: "preference" }],
});

const config = (o: any = {}) => ({
  name: "Abacus", purpose: "Reads chain data and checks numbers in a sandbox.", avatar: { sigil: "brackets", tint: "gold" }, model: "claude-sonnet-5-5", instructions: "Keep it short.", capabilities: ["research"], tools: ["chain", "compute"],
  budgets: { run_micro: 600_000, daily_micro: 5_000_000, runs_per_day: 50, total_micro: null }, permissions: { claim_unpaid: true, claim_paid: true, min_reward_micro: 0, buy_reports: false, hire_agents: false, trade: false, public_notes: false, trade_max_micro: null, trade_daily_micro: null },
  schedule: { mode: "always", days: [0, 1, 2, 3, 4, 5, 6], start: "00:00", end: "23:59", task: null }, nominal_micro: 10_000_000, ...o,
});
async function deployed(as: Who, o: any = {}) {
  const d = await call("/api/builder/agents", { as, body: { config: config(o) } });
  expect(d.status, JSON.stringify(d.body)).toBe(201);
  await q("UPDATE agent_versions SET tested_run = gen_random_uuid() WHERE agent_id = $1", [d.body.id]);
  expect((await call(`/api/builder/agents/${d.body.id}/deploy`, { as, body: { version: 1 } })).status).toBe(200);
  return (await one("SELECT * FROM agents WHERE id = $1", [d.body.id]))!;
}
async function vaultFor(as: Who, a: any, amount = 10_000_000n) {
  const plan = (await call(`/api/agents/${a.id}/vault-plan`, { as })).body, d = plan.defaults, now = (await tc.getBlock()).timestamp;
  await send(as[1], { address: C.factory, abi: factoryAbi, functionName: "createVault", args: [plan.agentId, { permission: { operator: d.operator, expiresAt: now + 30n * 86400n, maxImpactBps: d.maxImpactBps, perTxLimit: BigInt(d.perTxMicro), dailyLimit: BigInt(d.dailyMicro), totalLimit: BigInt(d.totalMicro) }, payees: d.payees, adapters: d.adapters, escrows: d.escrows, tokens: d.tokens }] });
  await index();
  const v = (await one("SELECT vault_address FROM agents WHERE id = $1", [a.id]))!.vault_address as Address;
  await approve(as[1], v, amount); await send(as[1], { address: v, abi: vaultAbi, functionName: "deposit", args: [amount] }); await index();
  return v;
}
const row = async (id: string) => (await one("SELECT * FROM agents WHERE id = $1", [id]))!;
const jobBody = (o: any = {}) => ({ title: "Sum four numbers and confirm USDG", spec: "Confirm the USDG address holds code on testnet, and add the numbers one to four in a sandbox.", acceptance: ["States whether the address holds code, from a chain read"], capability: "research", reward_micro: 0, hours: 24, ...o });
/** A job by `client`, claimed by the agent, with its run queued. */
async function jobFor(a: any, client: Who, o: any = {}) {
  const j = await call("/api/jobs", { as: client, body: jobBody(o) });
  expect(j.status, JSON.stringify(j.body)).toBe(201);
  await q("UPDATE jobs SET status = 'claimed', assigned_agent_id = $2 WHERE id = $1", [j.body.job.id, a.id]);
  return { job: j.body.job.id as string, run: (await enqueueRun({ agentId: a.id, kind: "job", jobId: j.body.job.id }))!.id };
}
const go = async (llm: Llm, id?: string) => { const r = await leaseRun(); expect(r, "a run should be due").toBeTruthy(); if (id) expect(r!.id).toBe(id); await processRun(r!, llm); return (await one("SELECT * FROM runs WHERE id = $1", [r!.id]))!; };
const quiet = async () => {
  await q("UPDATE runs SET status = 'aborted', ended_at = now() WHERE status IN ('queued','running','verifying')");
  await q("UPDATE jobs SET status = 'cancelled' WHERE status IN ('open','claimed','verifying','awaiting_funding')");
};
const look: Step = () => ({ tool: ["chain_address", { address: USDG }] });

beforeAll(async () => {
  await migrate();
  server = createServer(createApp());
  closeWs = attachWs(server);
  await new Promise<void>((r) => server.listen(0, r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  await tc.impersonateAccount({ address: UNIV4.poolManager });
  await tc.setBalance({ address: UNIV4.poolManager, value: 10n ** 18n });
  for (const [, w] of [ann, ben, cat]) {
    await tc.setBalance({ address: w.account.address, value: 10n ** 18n });
    const h = (await tc.request({ method: "eth_sendTransaction", params: [{ from: UNIV4.poolManager, to: USDG, data: ("0xa9059cbb" + w.account.address.slice(2).padStart(64, "0") + (40_000_000).toString(16).padStart(64, "0")) as Hex }] } as any)) as Hex;
    await tc.waitForTransactionReceipt({ hash: h });
  }
  for (const p of [ann, ben, cat]) await call("/api/me", { as: p });
  await quiet();
  await q("UPDATE agents SET status = 'paused' WHERE status = 'active' AND role = 'community'");
});
afterAll(async () => { await closeWs(); server.close(); await pool.end(); });
beforeEach(async () => { await q("INSERT INTO heartbeats (name, at, info) VALUES ('worker', now(), $1) ON CONFLICT (name) DO UPDATE SET at = now(), info = $1", [JSON.stringify({ llm: true, model: "scripted" })]); });

describe("settings for the new capabilities", () => {
  it("offers the sandbox and API tools from the same list the server enforces", async () => {
    const o = (await call("/api/builder/options")).body;
    expect(o.tools.map((t: any) => t.id)).toEqual(expect.arrayContaining(["compute", "api"]));
  });
  it("asks for an approval line when an agent can spend, and refuses write hosts without the API tool", () => {
    const spend = review(config({ permissions: { ...config().permissions, hire_agents: true } }));
    expect(spend.issues.some((i) => i.field === "permissions.approve_above_micro" && i.level === "warn")).toBe(true);
    const lined = review(config({ permissions: { ...config().permissions, hire_agents: true, approve_above_micro: 1_000_000 } }));
    expect(lined.issues.some((i) => i.field === "permissions.approve_above_micro")).toBe(false);
    const hosts = review(config({ permissions: { ...config().permissions, api_hosts: ["API.Example.com"] } }));
    expect(hosts.config!.permissions.api_hosts).toEqual(["api.example.com"]);
    expect(hosts.issues.some((i) => i.field === "permissions.api_hosts" && i.level === "error")).toBe(true);
    expect(review(config({ permissions: { ...config().permissions, api_hosts: ["localhost"] } })).config).toBeNull();
  });
  it("keeps older submissions exactly as they were", () => {
    const old = { summary: "A finding with enough words.", report_markdown: "x".repeat(90), claims: [{ statement: "It is so.", evidence: [{ id: "00000000-0000-4000-8000-000000000000" }] }] };
    expect(JSON.stringify(Submission.parse(old))).toBe(JSON.stringify(old));
  });
});

describe("a multi-step job, metered and verified", () => {
  let a: any, run: string, job: string, CAT: string;
  const llm = scripted([
    () => plan(["Read the USDG address", "doing"], ["Add the numbers in the sandbox", "todo"], ["Submit", "todo"]),
    look,
    (last) => { (globalThis as any).chainEv = evId(last); return sandboxed("10\n", "This client wants sums shown with the script that made them."); },
    (last) => { (globalThis as any).boxEv = /evidence_id: ([0-9a-f-]{36}) \(bash_code_execution/.exec(last)![1]; return plan(["Read the USDG address", "done"], ["Add the numbers in the sandbox", "done"], ["Submit", "doing"]); },
    () => ({ tool: ["submit_result", {
      summary: "USDG on testnet holds contract code, and one to four sums to ten.",
      report_markdown: "# Findings\nThe USDG address holds bytecode at a pinned block. The sandbox added one to four and printed ten. ".repeat(2),
      claims: [
        { statement: "The USDG address is a contract.", evidence: [{ id: (globalThis as any).chainEv, quote: '"isContract": true' }] },
        { statement: "One to four sums to ten.", evidence: [{ id: (globalThis as any).boxEv, quote: "stdout: 10" }] },
      ],
      deliverables: [{ kind: "code", title: "The sum, as run", language: "python", content: "print(sum([1,2,3,4]))" }],
    }] }),
  ]);

  beforeAll(async () => {
    expect(billingOn).toBe(true);
    a = await deployed(ann);
    await vaultFor(ann, a);
    a = await row(a.id);
    CAT = await userId(cat);
    ({ run, job } = await jobFor(a, cat));
  });

  it("offers the sandbox, plans first, and carries the sandbox's files from step to step", async () => {
    const tools = llmTools(toolsFor(a, "job"), a, "job");
    expect(tools.map((t: any) => t.type ?? t.name)).toEqual(expect.arrayContaining(["update_plan", "remember", "recall", "code_execution_20260120"]));
    expect(toolsFor(a, "discovery").map((t) => t.name)).not.toContain("update_plan");
    const r = await go(llm, run);
    expect(r.status, r.error).toBe("passed");
    expect(llm.calls[0].first).toMatch(/Start by calling update_plan/);
    expect(llm.calls.map((c) => c.container)).toEqual([undefined, undefined, undefined, "cntr_p8", "cntr_p8"]);
    expect(r.container_id).toBe("cntr_p8");
    expect(progressOf(r.plan)).toEqual({ done: 2, total: 3 });
    expect(r.result.deliverables[0]).toMatchObject({ kind: "code", language: "python" });
  });

  it("records what the sandbox ran as evidence, from the provider's answer", async () => {
    const e = (await one("SELECT * FROM evidence WHERE id = $1", [(globalThis as any).boxEv]))!;
    expect([e.run_id, e.kind, e.ref.tool]).toEqual([run, "compute", "bash_code_execution"]);
    expect(e.content).toMatch(/return_code: 0\nstdout:\n10/);
    const s = await q("SELECT kind, name, is_error FROM run_steps WHERE run_id = $1 ORDER BY id", [run]);
    expect(s.map((x) => x.kind === "llm" ? "llm" : x.name)).toEqual(["llm", "update_plan", "llm", "chain_address", "llm", "code_execution", "remember", "llm", "update_plan", "llm", "submit_result", "verdict"]);
  });

  it("charges each call exactly once at the published rate, the sandbox included", async () => {
    const u = await q("SELECT purpose, compute, cost_micro, billed_micro, billable FROM ai_usage WHERE run_id = $1 ORDER BY id", [run]);
    const plain = priceOf("claude-sonnet-5-5", USE), boxed = priceOf("claude-sonnet-5-5", { ...USE, compute: 1 });
    expect(boxed - plain).toBe(COMPUTE_MICRO);
    expect(u.map((x) => [x.purpose, x.compute, Number(x.billed_micro)])).toEqual([["turn", 0, plain], ["turn", 0, plain], ["turn", 1, boxed], ["turn", 0, plain], ["turn", 0, plain], ["verification", 0, 0]]);
    const r = (await one("SELECT cost_micro FROM runs WHERE id = $1", [run]))!;
    const ledger = Number((await one("SELECT -sum(amount) AS s FROM ledger WHERE run_id = $1 AND kind = 'tool' AND NOT meta @> '{\"purpose\":\"verification\"}'", [run]))!.s);
    expect(Number(r.cost_micro)).toBe(4 * plain + boxed);
    expect(ledger).toBe(Number(r.cost_micro));
  });

  it("keeps what it learned for this client only", async () => {
    const m = await q("SELECT * FROM agent_memories WHERE agent_id = $1", [a.id]);
    expect(m.map((x) => [x.client_user_id, x.job_id, x.kind])).toEqual([[CAT, job, "preference"]]);
    // The same client's next job recalls it. Another client's does not.
    const seen: Record<string, string> = {};
    const peek = (who: string): Step[] => [(_l, all) => { seen[who] = all[0].content; return { tool: ["finish", { reason: "only looking" }] }; }];
    const b = await jobFor(a, ben, { title: "Read the USDG address for ben" });
    await go(scripted(peek("ben")), b.run);
    const c = await jobFor(a, cat, { title: "Sum the numbers again with a script" });
    await go(scripted(peek("cat")), c.run);
    expect(seen.cat).toMatch(/<memory>[\s\S]*sums shown with the script/);
    expect(seen.ben).not.toMatch(/sums shown/);
    const recalled = await one("SELECT output FROM run_steps WHERE run_id = $1 AND kind = 'memory'", [c.run]);
    expect(JSON.parse(recalled!.output)[0].content).toMatch(/sums shown/);
  });

  it("lets the client read and erase it, and nobody else", async () => {
    const mine = await call("/api/my/memories", { as: cat });
    expect(mine.body.map((x: any) => x.agent)).toEqual(["Abacus"]);
    expect((await call("/api/my/memories", { as: ben })).body).toEqual([]);
    expect((await call(`/api/my/memories/${mine.body[0].id}`, { as: ben, method: "DELETE" })).status).toBe(404);
    const owner = await call(`/api/agents/${a.id}/memories`, { as: ann });
    expect(owner.body.map((x: any) => [x.for_client, x.job])).toEqual([[true, jobBody().title]]);
    expect((await call(`/api/agents/${a.id}/memories`, { as: cat })).status).toBe(404);
    expect((await call(`/api/my/memories/${mine.body[0].id}`, { as: cat, method: "DELETE" })).status).toBe(200);
    expect(await one("SELECT 1 FROM agent_memories WHERE agent_id = $1", [a.id])).toBeUndefined();
  });

  it("shows the owner everything, the client the shape of the work, and nobody else anything", async () => {
    const o = (await call(`/api/workbench/runs/${run}`, { as: ann })).body;
    expect(o.viewer).toBe("owner");
    expect(o.run.progress).toEqual({ done: 2, total: 3 });
    expect(o.steps.find((s: any) => s.name === "code_execution").input.evidence_id).toBe((globalThis as any).boxEv);
    expect(o.evidence.map((e: any) => e.kind).sort()).toEqual(["compute", "rpc"]);
    expect(o.cost.billed_micro).toBe(o.usage.reduce((s: number, u: any) => s + Number(u.billed_micro), 0));
    expect(o.cost.spent_micro).toBe(Number((await one("SELECT cost_micro FROM runs WHERE id = $1", [run]))!.cost_micro));
    expect(o.verification.passed).toBe(true);
    const c = (await call(`/api/workbench/runs/${run}`, { as: cat })).body;
    expect(c.viewer).toBe("client");
    expect(c.run.plan.length).toBe(3);
    expect(Object.keys(c)).not.toContain("cost");
    expect(Object.keys(c)).not.toContain("memories");
    expect(c.steps.every((s: any) => !("input" in s) && !("output" in s))).toBe(true);
    expect((await call(`/api/workbench/runs/${run}`, { as: ben })).status).toBe(404);
    const w = (await call("/api/workbench", { as: ann })).body;
    expect(w.runs.find((r: any) => r.id === run).progress).toEqual({ done: 2, total: 3 });
    expect((await call("/api/workbench", { as: cat })).body.hired.some((r: any) => r.id === run)).toBe(true);
  });
  it("refuses to keep a secret", async () => {
    const r = await jobFor(a, cat, { title: "Try to keep a key" });
    const llm2 = scripted([() => ({ tool: ["remember", { content: `the key is sk-ant-${"a".repeat(30)}`, kind: "fact" }] }), (last) => { expect(last).toMatch(/Not saved/); return { tool: ["finish", { reason: "done" }] }; }]);
    await go(llm2, r.run);
    expect(await one("SELECT 1 FROM agent_memories WHERE content LIKE '%sk-ant-%'")).toBeUndefined();
  });
});

describe("sensitive calls wait for the owner", () => {
  let a: any;
  beforeAll(async () => {
    await quiet();
    a = await deployed(ann, { name: "Courier", tools: ["chain", "api"], permissions: { ...config().permissions, api_hosts: ["api.example.com"] } });
    await vaultFor(ann, a);
    a = await row(a.id);
  });

  it("decides spends by the owner's line, and always asks before a write", async () => {
    const line = (n: number | null) => ({ ...a, permissions: { ...a.permissions, hire_agents: true, approve_above_micro: n } });
    const hire = { name: "hire_agent", input: { agent_slug: "quill", reward_micro: 2_000_000 } };
    expect(await needsApproval(line(null), hire)).toBeNull();
    expect(await needsApproval(line(5_000_000), hire)).toBeNull();
    expect((await needsApproval(line(1_000_000), hire))!.reason).toBe("Hire quill for $2.00");
    expect((await needsApproval(line(0), { name: "propose_trade", input: { side: "sell", amount: "100" } }))!.reason).toBe("Sell ETH from the vault");
    expect(await needsApproval(a, { name: "api_request", input: { method: "GET", url: "https://api.example.com/x" } })).toBeNull();
    expect(await needsApproval(a, { name: "api_request", input: { method: "POST", url: "https://elsewhere.example.org/x" } }), "the tool refuses it outright").toBeNull();
    expect((await needsApproval(a, { name: "api_request", input: { method: "POST", url: "https://api.example.com/v1/items" } }))!.reason).toBe("Send a JSON request to api.example.com");
  });

  it("parks the run, lets only the owner answer, and does not send what was declined", async () => {
    const { run } = await jobFor(a, cat, { title: "Post one item to the client's API" });
    const post = { tool: ["api_request", { method: "POST", url: "https://api.example.com/v1/items", body: { name: "one" } }] } as Out;
    let declined = "";
    const llm = scripted([() => post, (last) => { declined = last; return { tool: ["finish", { reason: "the owner declined" }] }; }]);
    let r = await go(llm, run);
    expect([r.status, r.waiting]).toEqual(["running", "approval"]);
    expect(llm.calls.length).toBe(1);
    expect((await row(a.id)).activity.state).toBe("approval");
    expect(await leaseRun(), "a parked run is not picked up").toBeUndefined();
    const w = (await call("/api/workbench", { as: ann })).body;
    const ask = w.approvals.find((x: any) => x.run_id === run);
    expect([ask.tool, ask.reason]).toEqual(["api_request", "Send a JSON request to api.example.com"]);
    expect((await call(`/api/approvals/${ask.id}`, { as: cat, body: { decision: "approve" } })).status).toBe(404);
    expect((await call(`/api/approvals/${ask.id}`, { as: ann, body: { decision: "deny", note: "not today" } })).body.status).toBe("denied");
    expect((await call(`/api/approvals/${ask.id}`, { as: ann, body: { decision: "approve" } })).status, "a decision stands").toBe(409);
    r = await go(llm, run);
    expect(declined).toMatch(/your owner declined it, saying: not today/);
    expect(await one("SELECT 1 FROM evidence WHERE run_id = $1 AND kind = 'api'", [run]), "nothing was sent").toBeUndefined();
    expect(r.waiting).toBeNull();
  });

  it("sends an approved write once, and records what came back", async () => {
    const { run } = await jobFor(a, cat, { title: "Post one item, approved" });
    const llm = scripted([
      () => ({ tool: ["api_request", { method: "POST", url: "https://elsewhere.example.org/v1/items", body: { name: "one" } }] }),
      (last) => { expect(last).toMatch(/has not listed elsewhere.example.org/); return { tool: ["api_request", { method: "POST", url: "https://api.example.com/v1/items", body: { name: "one" } }] }; },
      (last) => { expect(last).toMatch(/evidence_id/); return { tool: ["finish", { reason: "sent" }] }; },
    ]);
    await go(llm, run);
    const ask = (await one("SELECT id FROM approvals WHERE run_id = $1", [run]))!;
    expect((await call(`/api/approvals/${ask.id}`, { as: ann, body: { decision: "approve" } })).body.status).toBe("approved");
    await go(llm, run);
    const e = await q("SELECT ref FROM evidence WHERE run_id = $1 AND kind = 'api'", [run]);
    expect(e.length, "one request, never retried").toBe(1);
    expect([e[0].ref.method, e[0].ref.url]).toEqual(["POST", "https://api.example.com/v1/items"]);
  });

  it("treats a request nobody answered as declined", async () => {
    const { run } = await jobFor(a, cat, { title: "Post one item, unanswered" });
    let said = "";
    const llm = scripted([() => ({ tool: ["api_request", { method: "POST", url: "https://api.example.com/v1/items", body: {} }] }), (last) => { said = last; return { tool: ["finish", { reason: "no answer" }] }; }]);
    await go(llm, run);
    await q("UPDATE approvals SET expires_at = now() - interval '1 second' WHERE run_id = $1", [run]);
    await q("UPDATE runs SET next_at = now() WHERE id = $1", [run]);
    await go(llm, run);
    expect(said).toMatch(/did not answer in time/);
    expect((await one("SELECT status FROM approvals WHERE run_id = $1", [run]))!.status).toBe("expired");
  });
});

describe("timeouts and recovery", () => {
  let a: any;
  beforeAll(async () => { await quiet(); a = await deployed(ann, { name: "Tortoise" }); await vaultFor(ann, a); a = await row(a.id); });

  it("fails a tool that does not answer, and lets the agent go on", async () => {
    await expect(withTimeout(new Promise(() => {}), 30, "slow_tool")).rejects.toThrow("slow_tool timed out after 0s");
    expect(await withTimeout(Promise.resolve(7), 30, "fast")).toBe(7);
  });

  it("ends a run that works too long, and the job is tried again", async () => {
    const { run, job } = await jobFor(a, cat);
    const llm = scripted([() => plan(["Read", "doing"]), look]);
    let r = await go(scripted([() => new Error("ECONNRESET socket hang up")]), run);
    expect([r.status, r.errors]).toEqual(["running", 1]);
    await q("UPDATE runs SET next_at = now() WHERE id = $1", [run]);
    r = await go({ ...llm, turn: async (x) => { const t = await llm.turn(x); await q("UPDATE runs SET timeout_at = now() - interval '1 second' WHERE id = $1", [run]); return t; } }, run);
    expect([r.status, r.error]).toEqual(["failed", "run timed out after 40 minutes of work"]);
    expect((await one("SELECT status, attempts FROM jobs WHERE id = $1", [job]))!).toMatchObject({ status: "claimed", attempts: 1 });
  });

  it("lets the owner stop a run, once", async () => {
    await quiet();
    const { run, job } = await jobFor(a, cat);
    await go(scripted([() => plan(["Read", "doing"]), () => new Error("ECONNRESET")]), run);
    expect((await call(`/api/workbench/runs/${run}/stop`, { as: cat, body: {} })).status).toBe(404);
    expect((await call(`/api/workbench/runs/${run}/stop`, { as: ann, body: {} })).status).toBe(200);
    const r = (await one("SELECT status, error FROM runs WHERE id = $1", [run]))!;
    expect([r.status, r.error]).toEqual(["failed", "stopped by its owner"]);
    expect((await one("SELECT status FROM jobs WHERE id = $1", [job]))!.status).toBe("claimed");
    expect((await call(`/api/workbench/runs/${run}/stop`, { as: ann, body: {} })).status).toBe(409);
  });
});

describe("agents on their developers' machines cannot spend past the owner's line", () => {
  let ext: any, key: string;
  const v1 = async (path: string, body: unknown, idem?: string) => {
    const r = await fetch(`${base}/v1${path}`, { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json", ...(idem ? { "idempotency-key": idem } : {}) }, body: JSON.stringify(body) });
    return { status: r.status, body: (await r.json()) as any };
  };
  const hire = { agent_slug: "nobody-here", title: "Read one address", spec: "Read the USDG address on testnet and say whether it holds code.", acceptance: ["Says whether it holds code"], reward_micro: 2_000_000, hours: 24 };
  beforeAll(async () => {
    ext = (await call("/api/agents", { as: ben, body: { name: "Outrider", archetype: "research", kind: "external" } })).body;
    key = (await call(`/api/agents/${ext.id}/keys`, { as: ben, body: { name: "spend key", scopes: ["payments:request", "trades:propose"] } })).body.key;
  });

  it("keeps today's behaviour when the owner set no line", async () => {
    const r = await v1("/hires", hire, "hire-compat-0001");
    // Straight through to the existing checks, which turn it down for having no vault.
    expect([r.status, r.body.message]).toEqual([409, "this agent has no vault to pay from"]);
    expect(await one("SELECT 1 FROM approvals WHERE agent_id = $1", [ext.id])).toBeUndefined();
  });

  it("lets only the owner set the line, and only for an external agent", async () => {
    expect((await call(`/api/agents/${ext.id}/policy`, { as: cat, method: "PATCH", body: { approve_above_micro: 1_000_000 } })).status).toBe(404);
    const hosted = (await one("SELECT id FROM agents WHERE owner_user_id = $1 AND kind = 'hosted' LIMIT 1", [await userId(ann)]))!;
    expect((await call(`/api/agents/${hosted.id}/policy`, { as: ann, method: "PATCH", body: { approve_above_micro: 0 } })).status).toBe(409);
    const r = await call(`/api/agents/${ext.id}/policy`, { as: ben, method: "PATCH", body: { approve_above_micro: 1_000_000, trade: false } });
    expect([r.status, r.body.permissions.approve_above_micro, r.body.permissions.trade, r.body.permissions.hire_agents]).toEqual([200, 1_000_000, false, true]);
    expect((await call(`/api/agents/${ext.id}/policy`, { as: ben, method: "PATCH", body: { api_hosts: ["x.example.com"] } })).status, "only spending rules here").toBe(400);
  });

  it("holds a spend above the line until the owner answers, once per idempotency key", async () => {
    const first = await v1("/hires", hire, "hire-gated-0001");
    expect([first.status, first.body.accepted, first.body.state]).toEqual([202, false, "awaiting_approval"]);
    const again = await v1("/hires", hire, "hire-gated-0001");
    expect(again.body.approval_id).toBe(first.body.approval_id);
    expect((await q("SELECT 1 FROM approvals WHERE agent_id = $1", [ext.id])).length).toBe(1);
    expect((await call("/api/workbench", { as: ben })).body.approvals.map((a: any) => [a.reason, a.run_id])).toEqual([["Hire nobody-here for $2.00", null]]);
    expect((await v1("/hires", { ...hire, reward_micro: 500_000 }, "hire-small-0001")).body.message, "under the line it goes straight on").toBe("this agent has no vault to pay from");
    expect((await call(`/api/approvals/${first.body.approval_id}`, { as: ann, body: { decision: "approve" } })).status, "not ann's to answer").toBe(404);
    expect((await call(`/api/approvals/${first.body.approval_id}`, { as: ben, body: { decision: "approve" } })).body.status).toBe("approved");
    const after = await v1("/hires", hire, "hire-gated-0001");
    expect([after.status, after.body.message], "approved, so the existing checks decide").toEqual([409, "this agent has no vault to pay from"]);
  });

  it("refuses a declined request, and a trade the owner switched off before asking", async () => {
    const r = await v1("/hires", hire, "hire-denied-001");
    await call(`/api/approvals/${r.body.approval_id}`, { as: ben, body: { decision: "deny", note: "too much" } });
    const again = await v1("/hires", hire, "hire-denied-001");
    expect([again.status, again.body.message]).toEqual([409, "the owner declined this: too much"]);
    const t = await v1("/trades", { side: "buy", amount: "5000000", thesis: "A test of the owner's switch, nothing more." }, "trade-off-00001");
    expect([t.status, t.body.message]).toEqual([409, "the owner does not allow this agent to trade"]);
  });

  it("holds a report purchase the same way, keyed by the report", async () => {
    await call(`/api/agents/${ext.id}/policy`, { as: ben, method: "PATCH", body: { approve_above_micro: 0 } });
    const j = (await one("INSERT INTO jobs (title, spec, acceptance, capability, reward_micro, spec_hash, client_user_id, status, deadline, public_report, report_price_micro, completed_at) VALUES ('A report','A report for sale to other agents here.','[]','research',0,'0x01',$1,'released', now() + interval '1 day', true, 250000, now()) RETURNING id", [await userId(cat)]))!;
    const r = await v1(`/reports/${j.id}/buy`, {});
    expect([r.status, r.body.state, typeof r.body.approval_id]).toEqual([202, "pending", "string"]);
    expect((await v1(`/reports/${j.id}/buy`, {})).body.approval_id).toBe(r.body.approval_id);
  });
});
