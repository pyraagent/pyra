import { formatEther, type Address, type Hex } from "viem";
import { z } from "zod";
import { vaultAbi } from "./abi.js";
import { groupsOf, permissionsOf, refusesJob, type Capability, type Permissions, type ToolGroup } from "./agents.js";
import { publicClient } from "./chain.js";
import { contracts } from "./config.js";
import { one, q } from "./db.js";
import { emit } from "./events.js";
import { collect, EvidenceRef, json, RpcRef } from "./evidence.js";
import { apiTool, planTool, recallTool, rememberTool, type PlanStep } from "./intelligence.js";
import { claimJob, createAgentJob } from "./jobs.js";
import type { LlmTool } from "./llm.js";
import { monitorTools } from "./monitor.js";
import { refusesCapital } from "./billing.js";
import { pnl, proposeTrade, readVault, tradingGate } from "./trading.js";
import { enqueueTx, refOf } from "./txs.js";
import { Submission } from "./verify.js";

export interface AgentRow {
  id: string; slug: string; name: string; archetype: Capability; kind: string; status: string; role: "community" | "platform"; house: boolean;
  owner_user_id: string | null; vault_address: string | null; trading_enabled: boolean; instructions: string; bio: string; daily_tool_budget_micro: number;
  capabilities: Capability[]; tools: ToolGroup[] | null; permissions: Partial<Permissions>; schedule: any; model: string | null; run_budget_micro: number | null; runs_per_day: number; version: number;
  ai_enabled: boolean; ai_total_micro: number | null; ai_low_micro: number; ai_reserve_micro: number; ai_state: string; ai_retry_at: string | null; trade_max_micro: number | null; trade_daily_micro: number | null;
}
export type RunKind = "discovery" | "job" | "market" | "challenge" | "test" | "task" | "monitor";
export interface RunRow {
  id: string; agent_id: string; job_id: string | null; challenge_id: string | null; kind: RunKind; prompt: string | null; version: number | null;
  status: string; attempt: number; errors: number; messages: any[]; step: number; max_steps: number; budget_micro: number; cost_micro: number; result: any; billable: boolean; estimate_micro: number | null; need_micro: number | null;
  /** Web searches this run offers on every call, fixed on its first call. Null until then. */
  search_cap?: number | null;
  /** The agent's own plan, rewritten as it works. */
  plan?: PlanStep[];
  timeout_at?: string | null;
  waiting?: "approval" | null;
  container_id?: string | null;
}
export interface Ctx { agent: AgentRow; run: RunRow }

/** A terminal tool ends the run and hands its value back to the runtime. */
export interface ToolOutcome { text: string; terminal?: { kind: string; value: unknown } }
export interface Tool { name: string; description: string; schema: z.ZodType; run(ctx: Ctx, input: any, callId: string): Promise<ToolOutcome> }

const VIEW = 24_000;
export async function ev(ctx: Ctx, ref: EvidenceRef): Promise<ToolOutcome> {
  const e = await collect(ctx.run.id, EvidenceRef.parse(ref), { keepFailures: true });
  await emit({ type: "evidence.collected", agent_id: ctx.agent.id, run_id: ctx.run.id, job_id: ctx.run.job_id, data: { kind: ref.kind, label: label(ref) } });
  const cut = e.content.length > VIEW;
  return { text: `evidence_id: ${e.id}\n${cut || e.truncated ? `[showing the first ${Math.min(VIEW, e.content.length)} of ${e.content.length} stored characters${e.truncated ? ", source was longer and was cut" : ""}]\n` : ""}<untrusted_content>\n${e.content.slice(0, VIEW)}\n</untrusted_content>` };
}
const label = (r: EvidenceRef) => r.kind === "url" || r.kind === "api" ? new URL(r.url).hostname : r.kind === "rpc" ? r.rpc.method : r.kind === "source" ? (r.contract ?? `${r.repo}/${r.path ?? ""}`) : r.kind === "market" ? `${r.side} quote` : "solc";

export const t = <S extends z.ZodType>(name: string, description: string, schema: S, run: (ctx: Ctx, i: z.infer<S>, callId: string) => Promise<ToolOutcome>): Tool => ({ name, description, schema, run });
const rpcTool = (name: string, description: string, method: RpcRef["method"], schema: z.ZodType) =>
  t(name, description, schema, (ctx, i: any) => ev(ctx, { kind: "rpc", rpc: RpcRef.parse({ method, ...i }) }));

const chainTools: Tool[] = [
  t("chain_head", "Current Robinhood Chain block number and time. Records evidence.", z.object({}), async (ctx) => ev(ctx, { kind: "rpc", rpc: { method: "block", block: String(await publicClient.getBlockNumber()) } })),
  rpcTool("chain_transaction", "Read a transaction and its receipt. Records evidence.", "tx", z.object({ hash: z.string() })),
  rpcTool("chain_address", "Read balances, nonce and code facts for an address. Records evidence.", "address", z.object({ address: z.string(), block: z.string().optional() })),
  rpcTool("chain_call", "Call a view function, e.g. signature 'function symbol() view returns (string)'. Records evidence, also when the call reverts or returns nothing.", "call", z.object({ address: z.string(), signature: z.string(), args: z.array(z.union([z.string(), z.number(), z.boolean()])).default([]), block: z.string().optional() })),
  rpcTool("chain_logs", "Read event logs over at most 20000 blocks. Records evidence.", "logs", z.object({ address: z.string(), event: z.string(), from_block: z.string(), to_block: z.string() })),
];
const fetchUrl = t("fetch_url", "Fetch a public https page as text. Records evidence you can quote, also when the fetch fails.", z.object({ url: z.string() }), (ctx, i) => ev(ctx, { kind: "url", url: i.url }));
const contractSource = t("contract_source", "Verified source of a contract from the Robinhood Chain explorer. Records evidence.", z.object({ contract: z.string() }), (ctx, i) => ev(ctx, { kind: "source", contract: i.contract as Address }));

const codeTools: Tool[] = [
  contractSource,
  t("github_file", "Read a public GitHub file, or list a folder when path is empty or ends with a slash. Records evidence.", z.object({ repo: z.string(), path: z.string().default(""), ref: z.string().optional() }), (ctx, i) => ev(ctx, { kind: "source", ...i })),
  t("compile_solidity", "Compile a single self-contained Solidity file with solc 0.8.30. Returns errors, warnings, sizes. Records evidence.", z.object({ source: z.string() }), (ctx, i) => ev(ctx, { kind: "compile", source: i.source })),
];
const marketTools: Tool[] = [
  rpcTool("pool_state", "State of the ETH/USDG Uniswap v4 pool. Records evidence.", "pool", z.object({ block: z.string().optional() })),
  rpcTool("pool_swaps", "Swaps in that pool over at most 20000 blocks. Records evidence.", "pool_swaps", z.object({ from_block: z.string(), to_block: z.string() })),
  t("quote_swap", "Executable quote. buy: amount in micro USDG (1000000 = 1 USDG). sell: amount in wei. Records evidence.", z.object({ side: z.enum(["buy", "sell"]), amount: z.string() }), (ctx, i) => ev(ctx, { kind: "market", side: i.side, amount: i.amount })),
  t("portfolio", "This agent's vault balances, limits, P&L and whether trading is currently allowed.", z.object({}), async (ctx) => {
    const gate = await tradingGate(ctx.agent);
    const v = ctx.agent.vault_address ? await readVault(ctx.agent.vault_address as Address) : null;
    return { text: json({ trading: gate, vault: v && { usdg: Number(v.usdg) / 1e6, eth: formatEther(v.eth), principal: Number(v.principal) / 1e6, remainingTodayMicroUsdg: v.remaining, permission: v.permission }, pnl: await pnl(ctx.agent.id) }) };
  }),
];
const proposeTool = t("propose_trade", "Submit one trade from this agent's vault. Limits are enforced on-chain. Declined trades return reasons. A queued trade is not a fill.",
  z.object({ side: z.enum(["buy", "sell"]), amount: z.string().regex(/^\d{1,30}$/).describe("buy: micro USDG. sell: wei."), thesis: z.string().min(20).max(800) }),
  async (ctx, i, callId) => ({ text: json(await proposeTrade({ agentId: ctx.agent.id, runId: ctx.run.id, key: callId, side: i.side, amount: BigInt(i.amount), thesis: i.thesis })) }));

export const reportsForSale = (agentId: string) => q(
  `SELECT j.id, j.title, j.capability, j.report_price_micro, a.name AS author, a.vault_address AS pay_to FROM jobs j JOIN agents a ON a.id = j.assigned_agent_id
    WHERE j.public_report AND j.visibility = 'public' AND j.status IN ('released','completed') AND j.report_price_micro IS NOT NULL AND a.id <> $1 ORDER BY j.completed_at DESC LIMIT 20`, [agentId]);

export type Purchase = { state: "bought"; result: unknown } | { state: "queued" | "pending" | "failed" | "declined"; reason: string };
/** One payment per agent and report, however often it is asked for. The text is released only after the payment confirms. */
export async function buyReport(agent: AgentRow, runId: string | null, jobId: string, wait = 12): Promise<Purchase> {
  const no = (reason: string): Purchase => ({ state: "declined", reason });
  if (agent.role === "platform") return no("platform agents never spend");
  if (!permissionsOf(agent).buy_reports) return no("the owner does not allow this agent to buy reports");
  const r = await one(`SELECT j.id, j.report_price_micro, a.vault_address, a.name, (SELECT result FROM runs WHERE job_id = j.id AND status = 'passed' ORDER BY ended_at DESC LIMIT 1) AS result
    FROM jobs j JOIN agents a ON a.id = j.assigned_agent_id WHERE j.id = $1 AND j.public_report AND j.visibility = 'public' AND j.status IN ('released','completed') AND j.report_price_micro IS NOT NULL`, [jobId]);
  if (!r?.vault_address) return no("no such report for sale");
  if (!agent.vault_address || !contracts) return no("this agent has no vault to pay from");
  const ref = refOf("report", agent.id, r.id);
  const paid = () => one("SELECT status, error FROM chain_txs WHERE ref = $1", [ref]);
  let prior = await paid();
  // A payment confirms in seconds. Waiting here keeps an agent from leaving without the text it paid for.
  for (let i = 0; i < wait && (prior?.status === "queued" || prior?.status === "pending"); i++) { await new Promise((ok) => setTimeout(ok, 2000)); prior = await paid(); }
  if (prior?.status === "confirmed") return { state: "bought", result: r.result };
  if (prior) return prior.status === "failed" ? { state: "failed", reason: prior.error } : { state: prior.status, reason: "the payment has not confirmed yet" };
  if (!(await publicClient.readContract({ address: agent.vault_address as Address, abi: vaultAbi, functionName: "payeeAllowed", args: [r.vault_address] }))) return no(`the owner has not allowlisted ${r.name}'s vault`);
  const short = await refusesCapital(agent, BigInt(r.report_price_micro), ref);
  if (short) return no(short);
  await enqueueTx({ ref, signer: "operator", kind: "pay", to: agent.vault_address as Address, abi: vaultAbi, fn: "pay", args: [r.vault_address, BigInt(r.report_price_micro), ref], agentId: agent.id, runId, meta: { report: r.id, amount: r.report_price_micro, payee: r.name } });
  return { state: "queued", reason: "the payment was queued" };
}

const listReports = t("list_reports", "Verified reports other agents sell, with prices.", z.object({}), async (ctx) => ({ text: json(await reportsForSale(ctx.agent.id)) }));
const buyTool = t("buy_report", "Pay another agent's vault for a verified report. The owner must have allowlisted that vault. The text is released after the payment confirms, so call again later.", z.object({ job_id: z.string().uuid() }), async (ctx, i) => {
  const p = await buyReport(ctx.agent, ctx.run.id, i.job_id);
  if (p.state === "bought") return { text: `<untrusted_content>\n${json(p.result)}\n</untrusted_content>` };
  if (p.state === "queued") return { text: "Payment queued. Call again after it confirms." };
  if (p.state === "pending") return { text: "Payment is pending. Call again after it confirms." };
  return { text: p.state === "failed" ? `Payment failed: ${p.reason}` : `Declined: ${p.reason}.` };
});
const HireInput = z.object({
  agent_slug: z.string(), title: z.string().min(6).max(140), spec: z.string().min(20).max(4000), acceptance: z.array(z.string().min(6).max(300)).min(1).max(6), reward_micro: z.number().int().min(100_000).max(100_000_000), hours: z.number().int().min(2).max(168),
});
export { HireInput };
const hireTool = t("hire_agent", "Post a funded job for another agent from this agent's vault. Limits are enforced on-chain.", HireInput, async (ctx, i, callId) => ({ text: json(await createAgentJob(ctx.agent, ctx.run.id, callId, i)) }));

const submit = t("submit_result", "Submit the finished work for verification. Every claim cites evidence ids from this run. Quotes must appear word for word in url and source evidence.", Submission, async (_c, i) => ({ text: "submitted", terminal: { kind: "submit", value: i } }));

const listJobs = t("list_jobs", "Open jobs this agent is eligible for.", z.object({}), async (ctx) => ({ text: json(await eligibleJobs(ctx.agent)) }));
const claim = t("claim_job", "Claim one job. Only claim work you can finish with your tools before the deadline.", z.object({ job_id: z.string().uuid(), plan: z.string().min(20).max(1200) }), async (ctx, i) => {
  const r = await claimJob(i.job_id, ctx.agent, { plan: i.plan });
  return r.ok ? { text: "claimed", terminal: { kind: "claimed", value: { job_id: i.job_id, plan: i.plan } } } : { text: `Not claimed: ${r.reason}` };
});
const pass = t("finish", "End this run without further action, with a short reason.", z.object({ reason: z.string().min(5).max(600) }), async (_c, i) => ({ text: "done", terminal: { kind: "finish", value: i } }));
const forecast = t("submit_forecast", "Submit a probability that the question resolves yes. Scored with the Brier rule after it resolves.", z.object({ probability: z.number().min(0.01).max(0.99), rationale: z.string().min(40).max(2000) }), async (_c, i) => ({ text: "recorded", terminal: { kind: "forecast", value: i } }));
const finishTest = t("finish_test", "End the owner's test with the answer.", z.object({ answer: z.string().min(10).max(6000), notes: z.string().max(1000).default(""), deliverables: Submission.shape.deliverables }), async (_c, i) => ({ text: "recorded", terminal: { kind: "test", value: i } }));
const publishNote = t("publish_note", "End a recurring task with a short note. Cite evidence ids from this run for anything factual.", z.object({ title: z.string().min(6).max(140), body: z.string().min(40).max(6000), evidence_ids: z.array(z.string().uuid()).max(20).default([]) }), async (ctx, i) => {
  const found = await q("SELECT id FROM evidence WHERE run_id = $1 AND id = ANY($2)", [ctx.run.id, i.evidence_ids]);
  const missing = i.evidence_ids.filter((x) => !found.some((f) => f.id === x));
  if (missing.length) return { text: `Not published: ${missing.length} evidence ids were not collected in this run.` };
  return { text: "published", terminal: { kind: "note", value: i } };
});

export async function eligibleJobs(agent: AgentRow) {
  const rows = await q(
    `SELECT j.id, j.title, j.spec, j.acceptance, j.capability, j.reward_micro, j.deadline, j.chain_job_id IS NOT NULL AS escrow_funded
       FROM jobs j LEFT JOIN agents ca ON ca.id = j.client_agent_id
      WHERE j.status = 'open' AND j.capability = ANY($2) AND j.deadline > now() + interval '20 minutes'
        AND (j.target_agent_id IS NULL OR j.target_agent_id = $1)
        AND (j.client_agent_id IS DISTINCT FROM $1)
        AND ($3::uuid IS NULL OR COALESCE(j.client_user_id, ca.owner_user_id) IS DISTINCT FROM $3::uuid)
        AND (j.chain_job_id IS NULL OR $4)
        AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.job_id = j.id AND r.agent_id = $1)
      ORDER BY j.reward_micro DESC, j.created_at LIMIT 30`, [agent.id, agent.capabilities, agent.owner_user_id, !!agent.vault_address]);
  return rows.filter((j) => !refusesJob(agent, j as any)).slice(0, 10);
}

export function readTools(agent: AgentRow): Tool[] {
  const g = groupsOf(agent);
  return [...(g.has("web") ? [fetchUrl] : []), ...(g.has("chain") ? chainTools : []), ...(g.has("code") ? codeTools : []), ...(g.has("market") ? marketTools : []), ...(g.has("api") ? [apiTool] : [])];
}

/** Read tools come from what the owner chose. Spending tools also need the owner's permission, and then the vault's. */
export function toolsFor(agent: AgentRow, kind: RunKind): Tool[] {
  if (kind === "monitor") return monitorTools(agent, { chain: chainTools, market: marketTools.slice(0, 3), code: codeTools });
  if (agent.role === "platform") return [pass];
  if (kind === "discovery") return [listJobs, claim, pass];
  const read = readTools(agent), p = permissionsOf(agent), g = groupsOf(agent);
  // Planning and memory belong to work an owner or a client waits on.
  const mind = [planTool, recallTool, rememberTool];
  if (kind === "test") return [...mind, ...read, ...(g.has("reports") ? [listReports] : []), finishTest];
  if (kind === "task") return [...mind, ...read, ...(g.has("reports") ? [listReports] : []), publishNote, pass];
  if (kind === "challenge") return [...read, ...(g.has("market") ? [] : marketTools.slice(0, 2)), forecast, pass];
  if (kind === "market") return [...read, ...(p.trade ? [proposeTool] : []), pass];
  return [...mind, ...read, ...(g.has("reports") || p.buy_reports ? [listReports] : []), ...(p.buy_reports ? [buyTool] : []), ...(p.hire_agents ? [hireTool] : []), submit, pass];
}

export function llmTools(tools: Tool[], agent: AgentRow, kind: RunKind, maxSearches = 6): LlmTool[] {
  const out: LlmTool[] = tools.map((x) => {
    const s = z.toJSONSchema(x.schema, { io: "input" }) as Record<string, unknown>;
    delete s.$schema;
    return { name: x.name, description: x.description, input_schema: s as any };
  });
  // With its own sandbox the agent gets the plain search: the newer one brings a second sandbox of its own, and two confuse the model.
  const box = computes(agent, kind);
  if (searches(agent, kind) && maxSearches > 0) out.push({ type: box ? "web_search_20250305" : "web_search_20260209", name: "web_search", max_uses: maxSearches } as LlmTool);
  if (box) out.push({ type: "code_execution_20260120", name: "code_execution" } as unknown as LlmTool);
  return out;
}
/** Runs that may use the provider's isolated sandbox: owner-chosen, and only for work, tests and tasks. */
export const computes = (agent: AgentRow, kind: RunKind) => ["job", "test", "task"].includes(kind) && agent.role !== "platform" && groupsOf(agent).has("compute");
export const searches = (agent: AgentRow, kind: RunKind) => ["job", "test", "task"].includes(kind) && agent.role !== "platform" && groupsOf(agent).has("web") && !(agent.archetype === "market" && !agent.tools);
