/**
 * MCP Hub, phase 1: one registry of read-only tools, and one way to call them.
 *
 * Every call, from the worker or from an MCP client, goes through callHub: isolation and authorization, input validation,
 * a rate limit, a timeout, and an audit row. The registry holds read-only Robinhood Chain tools (phase 1) and read-only
 * public GitHub tools (phase 2). There are no remote MCP servers, no keys and no writes: a hub tool reads public state and records evidence.
 */
import { randomUUID } from "node:crypto";
import { Router } from "express";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { groupsOf, type ToolGroup } from "./agents.js";
import { HttpError, requireUser } from "./auth.js";
import { publicClient } from "./chain.js";
import { one, q, tx } from "./db.js";
import { emit } from "./events.js";
import { collect, EvidenceRef, REPO, RpcRef } from "./evidence.js";
import { parse, uuid } from "./http.js";
import type { AgentRow, Ctx, Tool, ToolOutcome } from "./tools.js";

// ------------------------------------------------------------------ shared helpers

/** A tool that does not answer in time fails that call, and the agent decides what to do next. */
export function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let t: NodeJS.Timeout;
  return Promise.race([p, new Promise<T>((_ok, no) => { t = setTimeout(() => no(new Error(`${what} timed out after ${Math.round(ms / 1000)}s`)), ms); })]).finally(() => clearTimeout(t));
}

const VIEW = 24_000;
/** Collects one piece of evidence for the run and shows the agent what was stored, marked as untrusted. */
export async function ev(ctx: Ctx, ref: EvidenceRef): Promise<ToolOutcome> {
  const e = await collect(ctx.run.id, EvidenceRef.parse(ref), { keepFailures: true });
  await emit({ type: "evidence.collected", agent_id: ctx.agent.id, run_id: ctx.run.id, job_id: ctx.run.job_id, data: { kind: ref.kind, label: label(ref) } });
  const cut = e.content.length > VIEW;
  return { text: `evidence_id: ${e.id}\n${cut || e.truncated ? `[showing the first ${Math.min(VIEW, e.content.length)} of ${e.content.length} stored characters${e.truncated ? ", source was longer and was cut" : ""}]\n` : ""}<untrusted_content>\n${e.content.slice(0, VIEW)}\n</untrusted_content>` };
}
const label = (r: EvidenceRef) => r.kind === "url" || r.kind === "api" ? new URL(r.url).hostname : r.kind === "rpc" ? r.rpc.method : r.kind === "source" ? (r.contract ?? `${r.repo}/${r.path ?? ""}`) : r.kind === "market" ? `${r.side} quote` : "solc";

// ------------------------------------------------------------------ registry

/** A hub tool is an ordinary agent tool, so tool lists, the model's tool specs and the monitor agents use it unchanged. */
export interface HubTool extends Tool {
  hub: true;
  title: string;
  /** The owner's tool group that grants it. */
  group: ToolGroup;
  /** Phase 1 refuses anything else. */
  readOnly: true;
  timeoutMs: number;
  /** Calls per agent per minute, before any policy lowers it. */
  perMinute: number;
  schema: z.ZodObject;
  /** Reads one GitHub repository, named by its `repo` input, so the owner's repository allowlist applies. */
  repo?: true;
}

const REGISTRY = new Map<string, HubTool>();
const NAME = /^[a-z][a-z0-9_]{2,47}$/;
/** Calls per owner per minute across all their agents. */
export const OWNER_PER_MINUTE = 120;
/** A larger input is refused before it is parsed. */
export const MAX_INPUT = 8 * 1024;

export function register(def: Omit<HubTool, "hub" | "readOnly"> & { readOnly?: boolean }): HubTool {
  if (!NAME.test(def.name)) throw new Error(`hub: bad tool name ${def.name}`);
  if (REGISTRY.has(def.name)) throw new Error(`hub: ${def.name} is registered twice`);
  if (def.readOnly === false) throw new Error(`hub: ${def.name} is not read-only, and phase 1 registers read-only tools only`);
  const tool: HubTool = { ...def, hub: true, readOnly: true };
  REGISTRY.set(tool.name, tool);
  return tool;
}
export const hubTool = (name: string) => REGISTRY.get(name);
export const isHub = (t: Tool | undefined): t is HubTool => !!t && (t as HubTool).hub === true;
export const hubTools = (group?: ToolGroup) => [...REGISTRY.values()].filter((t) => !group || t.group === group);

// ------------------------------------------------------------------ Robinhood Chain tools (read-only)

const read = (name: string, title: string, description: string, method: RpcRef["method"], schema: z.ZodObject) =>
  register({ name, title, description, group: "chain", schema, timeoutMs: 30_000, perMinute: 30, run: (ctx, i: any) => ev(ctx, { kind: "rpc", rpc: RpcRef.parse({ method, ...i }) }) });

// The first five keep the exact names, descriptions and schemas they had before the hub, so the model sees the same tools.
register({
  name: "chain_head", title: "Chain head", description: "Current Robinhood Chain block number and time. Records evidence.", group: "chain", schema: z.object({}), timeoutMs: 30_000, perMinute: 30,
  run: async (ctx) => ev(ctx, { kind: "rpc", rpc: { method: "block", block: String(await publicClient.getBlockNumber()) } }),
});
read("chain_transaction", "Transaction", "Read a transaction and its receipt. Records evidence.", "tx", z.object({ hash: z.string() }));
read("chain_address", "Address", "Read balances, nonce and code facts for an address. Records evidence.", "address", z.object({ address: z.string(), block: z.string().optional() }));
read("chain_call", "View call", "Call a view function, e.g. signature 'function symbol() view returns (string)'. Records evidence, also when the call reverts or returns nothing.", "call", z.object({ address: z.string(), signature: z.string(), args: z.array(z.union([z.string(), z.number(), z.boolean()])).default([]), block: z.string().optional() }));
read("chain_logs", "Event logs", "Read event logs over at most 20000 blocks. Records evidence.", "logs", z.object({ address: z.string(), event: z.string(), from_block: z.string(), to_block: z.string() }));

const Address = z.string().regex(/^0x[0-9a-fA-F]{40}$/, "a 0x address of 40 hex characters");
const ERC20 = ["function name() view returns (string)", "function symbol() view returns (string)", "function decimals() view returns (uint8)", "function totalSupply() view returns (uint256)"];
register({
  name: "chain_token", title: "ERC-20 token facts",
  description: "Read an ERC-20 token's name, symbol, decimals and total supply, and optionally one holder's balance, all at one block. Records one piece of evidence per value.",
  group: "chain", timeoutMs: 45_000, perMinute: 10,
  schema: z.object({ address: Address, holder: Address.optional(), block: z.string().regex(/^\d{1,12}$/, "a block number").optional() }),
  run: async (ctx, i: { address: string; holder?: string; block?: string }) => {
    // One block for every value, so the facts agree with each other and replay exactly.
    const block = i.block ?? String((await publicClient.getBlockNumber()) - 2n);
    const calls = [...ERC20.map((signature) => ({ signature, args: [] as string[] })), ...(i.holder ? [{ signature: "function balanceOf(address) view returns (uint256)", args: [i.holder] }] : [])];
    const parts: string[] = [];
    for (const c of calls) parts.push(`## ${c.signature.slice(9, c.signature.indexOf("("))}\n${(await ev(ctx, { kind: "rpc", rpc: RpcRef.parse({ method: "call", address: i.address, block, ...c }) })).text}`);
    return { text: `block: ${block}\n\n${parts.join("\n\n")}` };
  },
});

// ------------------------------------------------------------------ GitHub tools (read-only, public repositories, no token)

const Repo = z.string().regex(REPO, "owner/name of a public GitHub repository");
const github = (name: string, title: string, description: string, schema: z.ZodObject, toRef: (i: any) => object) =>
  register({ name, title, description, group: "code", schema, timeoutMs: 30_000, perMinute: 20, repo: true, run: (ctx, i) => ev(ctx, { kind: "source", ...toRef(i) } as EvidenceRef) });

// github_file keeps the exact name, description and schema it had before the hub, so the model sees the same tool.
github("github_file", "GitHub file", "Read a public GitHub file, or list a folder when path is empty or ends with a slash. Records evidence.",
  z.object({ repo: z.string(), path: z.string().default(""), ref: z.string().optional() }), (i) => i);
github("github_repo", "GitHub repository", "Facts about a public GitHub repository: description, default branch, license, archived, stars, forks, open issues and last push. Records evidence.",
  z.object({ repo: Repo }), (i) => ({ repo: i.repo, view: "repo" }));
github("github_commits", "GitHub commits", "Recent commits of a public GitHub repository, newest first: sha, author, date and the first line of the message. Optionally on one branch or for one path. Records evidence.",
  z.object({ repo: Repo, ref: z.string().max(100).optional().describe("branch, tag or sha"), path: z.string().max(400).optional(), limit: z.number().int().min(1).max(30).default(10) }), (i) => ({ ...i, view: "commits" }));
github("github_issues", "GitHub issues", "Issues and pull requests of a public GitHub repository, most recently updated first: number, title, state, kind, author, labels and dates. Records evidence.",
  z.object({ repo: Repo, state: z.enum(["open", "closed", "all"]).default("open"), limit: z.number().int().min(1).max(30).default(10) }), (i) => ({ ...i, view: "issues" }));
github("github_issue", "GitHub issue", "One issue or pull request of a public GitHub repository, with its text and, for a pull request, when it merged. Records evidence.",
  z.object({ repo: Repo, number: z.number().int().min(1) }), (i) => ({ ...i, view: "issue" }));

// ------------------------------------------------------------------ policies

export const PolicyInput = z.object({
  denied_tools: z.array(z.string().refine((s) => s === "*" || REGISTRY.has(s), "not a hub tool")).max(64).default([]).transform((v) => [...new Set(v)]),
  calls_per_minute: z.number().int().min(1).max(120).nullable().default(null),
  /** Null: any public repository. Otherwise owner/name or owner/*. */
  github_repos: z.array(z.string().regex(/^[\w.-]+\/([\w.-]+|\*)$/, "owner/name or owner/*")).max(50).nullable().default(null).transform((v) => v && [...new Set(v.map((x) => x.toLowerCase()))]),
});
type Policy = z.infer<typeof PolicyInput>;
const NONE: Policy = { denied_tools: [], calls_per_minute: null, github_repos: null };

async function policies(agent: Pick<AgentRow, "id" | "owner_user_id">) {
  const rows = await q<{ scope: string } & Policy>("SELECT scope, denied_tools, calls_per_minute, github_repos FROM mcp_policies WHERE (scope = 'agent' AND subject_id = $1) OR (scope = 'owner' AND subject_id = $2)", [agent.id, agent.owner_user_id]);
  return { owner: rows.find((r) => r.scope === "owner") ?? NONE, agent: rows.find((r) => r.scope === "agent") ?? NONE };
}
const denies = (p: Policy, tool: string) => p.denied_tools.includes("*") || p.denied_tools.includes(tool);
/** A policy without a list allows every repository. Names are compared without case, as GitHub does. */
export const repoAllowed = (list: string[] | null, repo: string) => {
  if (!list) return true;
  const r = repo.toLowerCase();
  return list.some((e) => e === r || (e.endsWith("/*") && r.startsWith(e.slice(0, -1)) && !r.slice(e.length - 1).includes("/")));
};

/** Platform monitor agents read the chain for their checks and own nothing. Everyone else gets what the owner's tool groups grant. */
const granted = (agent: AgentRow) => agent.role === "platform" ? new Set<ToolGroup>(["chain", "market", "code"]) : groupsOf(agent);

type Verdict = { ok: true; perMinute: number; policy: { owner: Policy; agent: Policy } } | { ok: false; status: "unknown_tool" | "denied"; reason: string };
/** Isolation first: a call only ever acts for the agent that owns the run. Then the tool groups, then the owner's and the agent's policies. */
export async function authorize(ctx: Ctx, name: string): Promise<Verdict> {
  const tool = REGISTRY.get(name);
  if (!tool) return { ok: false, status: "unknown_tool", reason: `No hub tool named ${name.slice(0, 64)}.` };
  if (ctx.run.agent_id !== ctx.agent.id) return { ok: false, status: "denied", reason: "This run belongs to another agent." };
  if (!granted(ctx.agent).has(tool.group)) return { ok: false, status: "denied", reason: `This agent does not have the ${tool.group} tools.` };
  const p = await policies(ctx.agent);
  if (denies(p.owner, name)) return { ok: false, status: "denied", reason: `Your owner turned off ${name} for all their agents.` };
  if (denies(p.agent, name)) return { ok: false, status: "denied", reason: `Your owner turned off ${name} for this agent.` };
  return { ok: true, perMinute: Math.min(tool.perMinute, p.owner.calls_per_minute ?? 120, p.agent.calls_per_minute ?? 120), policy: p };
}

/** The hub tools this agent may call right now. MCP clients see this list; the worker keeps its run's list stable and checks each call. */
export async function allowedFor(ctx: Ctx) {
  const out: HubTool[] = [];
  for (const t of REGISTRY.values()) if ((await authorize(ctx, t.name)).ok) out.push(t);
  return out;
}

// ------------------------------------------------------------------ execution

export type Transport = "worker" | "mcp";
export interface HubResult { text: string; isError: boolean; status: string }
const COUNTED = ["running", "ok", "error", "timeout"];

/** The only way a hub tool runs. Every outcome, refusals included, leaves one audit row. */
export async function callHub(ctx: Ctx, name: string, input: unknown, callId: string, transport: Transport): Promise<HubResult> {
  const started = Date.now();
  const size = JSON.stringify(input ?? {}).length;
  // Postgres JSON refuses NUL characters, and an audit row must never fail the call it records.
  const kept = size > 2000 ? JSON.stringify({ omitted: true, bytes: size }) : JSON.stringify(input ?? {}).replace(/\\u0000/g, "");
  const audit = (status: string, error: string | null) => q(
    "INSERT INTO mcp_calls (agent_id, owner_user_id, run_id, call_id, tool, transport, status, input, error, ms) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id",
    [ctx.agent.id, ctx.agent.owner_user_id, ctx.run.id, callId.slice(0, 120), name.slice(0, 64), transport, status, kept, error?.slice(0, 500) ?? null, Date.now() - started]);
  const refuse = async (status: string, text: string): Promise<HubResult> => { await audit(status, text); return { text, isError: true, status }; };

  const v = await authorize(ctx, name);
  if (!v.ok) return refuse(v.status, v.reason);
  const tool = REGISTRY.get(name)!;
  if (size > MAX_INPUT) return refuse("invalid", `Invalid input: larger than ${MAX_INPUT} bytes.`);
  const p = tool.schema.safeParse(input ?? {});
  if (!p.success) return refuse("invalid", `Invalid input: ${p.error.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; ").slice(0, 400)}`);
  const repo = tool.repo ? String((p.data as { repo: string }).repo) : null;
  if (repo && !repoAllowed(v.policy.owner.github_repos, repo)) return refuse("denied", `Your owner has not allowed ${repo.slice(0, 100)} for their agents.`);
  if (repo && !repoAllowed(v.policy.agent.github_repos, repo)) return refuse("denied", `Your owner has not allowed ${repo.slice(0, 100)} for this agent.`);

  // Counted and claimed under one lock per owner, so workers running in parallel cannot both take the last slot.
  const slot = await tx(async (c) => {
    await c.query("SELECT pg_advisory_xact_lock(hashtext('mcp:' || $1))", [ctx.agent.owner_user_id ?? ctx.agent.id]);
    const n = (await c.query(
      `SELECT count(*) FILTER (WHERE agent_id = $1 AND tool = $2)::int AS tool, count(*)::int AS owner FROM mcp_calls
        WHERE created_at > now() - interval '1 minute' AND status = ANY($4) AND (agent_id = $1 OR ($3::uuid IS NOT NULL AND owner_user_id = $3))`,
      [ctx.agent.id, name, ctx.agent.owner_user_id, COUNTED])).rows[0];
    if (n.tool >= v.perMinute) return { limit: `${name} is limited to ${v.perMinute} calls a minute for this agent. Wait, or use what you already collected.` };
    if (ctx.agent.owner_user_id && n.owner >= OWNER_PER_MINUTE) return { limit: `Your owner's agents are limited to ${OWNER_PER_MINUTE} hub calls a minute together. Wait a minute.` };
    const r = await c.query("INSERT INTO mcp_calls (agent_id, owner_user_id, run_id, call_id, tool, transport, status, input) VALUES ($1,$2,$3,$4,$5,$6,'running',$7) RETURNING id",
      [ctx.agent.id, ctx.agent.owner_user_id, ctx.run.id, callId.slice(0, 120), name, transport, kept]);
    return { id: r.rows[0].id as string };
  });
  if ("limit" in slot) return refuse("rate_limited", slot.limit!);

  let text: string, status = "ok";
  try { ({ text } = await withTimeout(tool.run(ctx, p.data, callId), tool.timeoutMs, name)); }
  catch (e) {
    const msg = (e as Error).message.split("\n")[0].slice(0, 400);
    status = /timed out after/.test(msg) ? "timeout" : e instanceof z.ZodError ? "invalid" : "error";
    text = status === "invalid" ? `Invalid input: ${(e as z.ZodError).issues.map((i) => i.message).join("; ").slice(0, 400)}` : `Tool failed: ${msg}`;
  }
  await q("UPDATE mcp_calls SET status = $2, error = $3, ms = $4 WHERE id = $1", [slot.id, status, status === "ok" ? null : text.slice(0, 500), Date.now() - started]);
  return { text, isError: status !== "ok", status };
}

// ------------------------------------------------------------------ MCP

/** The MCP tool entry: the same JSON schema the model gets, and honest hints. */
function spec(t: HubTool) {
  const s = z.toJSONSchema(t.schema, { io: "input" }) as Record<string, unknown>;
  delete s.$schema;
  return { name: t.name, title: t.title, description: t.description, inputSchema: s as { type: "object" }, annotations: { title: t.title, readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true } };
}

/**
 * An MCP server for one agent's run. It lists only what that agent may call, and every call goes through callHub,
 * so authorization, validation, limits and the audit apply the same way as in the worker.
 * The handlers are set directly instead of through registerTool so that malformed input reaches callHub and is audited too.
 */
export function hubServer(ctx: Ctx): McpServer {
  const mcp = new McpServer({ name: "pyra-hub", version: "1.0.0" }, { capabilities: { tools: { listChanged: false } } });
  mcp.server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: (await allowedFor(ctx)).map(spec) }));
  mcp.server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const r = await callHub(ctx, req.params.name, req.params.arguments ?? {}, randomUUID(), "mcp");
    return { content: [{ type: "text" as const, text: r.text }], isError: r.isError };
  });
  return mcp;
}

// ------------------------------------------------------------------ owner API (no UI in phase 1)

export const hub = Router();

hub.get("/mcp/tools", (_req, res) => {
  res.json(hubTools().map((t) => ({ ...spec(t), group: t.group, per_minute: t.perMinute, timeout_ms: t.timeoutMs })));
});

export async function ownAgent(req: { params: { id?: string }; user?: { id: string } }) {
  const a = await one("SELECT id FROM agents WHERE id = $1 AND owner_user_id = $2 AND status <> 'retired'", [uuid(req.params.id), req.user!.id]);
  if (!a) throw new HttpError(404, "not_found", "That agent is not yours");
  return a.id as string;
}
const policyOf = async (scope: "owner" | "agent", id: string) =>
  (await one("SELECT denied_tools, calls_per_minute, github_repos, updated_at FROM mcp_policies WHERE scope = $1 AND subject_id = $2", [scope, id])) ?? { ...NONE, updated_at: null };
const savePolicy = (scope: "owner" | "agent", id: string, p: Policy) => one(
  `INSERT INTO mcp_policies (scope, subject_id, denied_tools, calls_per_minute, github_repos) VALUES ($1,$2,$3,$4,$5)
   ON CONFLICT (scope, subject_id) DO UPDATE SET denied_tools = EXCLUDED.denied_tools, calls_per_minute = EXCLUDED.calls_per_minute, github_repos = EXCLUDED.github_repos, updated_at = now()
   RETURNING denied_tools, calls_per_minute, github_repos, updated_at`, [scope, id, p.denied_tools, p.calls_per_minute, p.github_repos]);

hub.get("/mcp/policy", requireUser, async (req, res) => { res.json(await policyOf("owner", req.user!.id)); });
hub.put("/mcp/policy", requireUser, async (req, res) => { res.json(await savePolicy("owner", req.user!.id, parse(PolicyInput, req.body))); });
/** The agent's own policy, plus what the Integrations panel needs to explain it: the owner-wide list, and whether the agent has the GitHub tools at all. */
hub.get("/agents/:id/mcp/policy", requireUser, async (req, res) => {
  const id = await ownAgent(req), a = (await one<AgentRow>("SELECT * FROM agents WHERE id = $1", [id]))!;
  res.json({ ...(await policyOf("agent", id)), owner_github_repos: (await policyOf("owner", req.user!.id)).github_repos, github_tools: granted(a).has("code") });
});
hub.put("/agents/:id/mcp/policy", requireUser, async (req, res) => { const id = await ownAgent(req); res.json(await savePolicy("agent", id, parse(PolicyInput, req.body))); });
hub.get("/agents/:id/mcp/calls", requireUser, async (req, res) => {
  res.json(await q("SELECT id, run_id, tool, transport, status, input, error, ms, created_at FROM mcp_calls WHERE agent_id = $1 ORDER BY id DESC LIMIT 100", [await ownAgent(req)]));
});
