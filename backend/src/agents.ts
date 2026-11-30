import { z } from "zod";
import { env, LIMITS } from "./config.js";
import { one, q, type Q, pool } from "./db.js";
import { emit } from "./events.js";
import { PRICES } from "./llm.js";
import type { AgentRow } from "./tools.js";

export const CAPABILITIES = ["research", "market", "code", "custom"] as const;
export type Capability = (typeof CAPABILITIES)[number];
export const TOOL_GROUPS = ["web", "chain", "code", "market", "reports", "compute", "api"] as const;
export type ToolGroup = (typeof TOOL_GROUPS)[number];
export const SIGILS = ["eye", "wings", "brackets", "spark", "ladder", "crown", "tide", "knot"] as const;
export const TINTS = ["gold", "jade", "rust", "sand", "slate"] as const;

/** Models an owner may choose. Prices are the ones the budget meter uses, per million tokens. */
export const MODELS = [
  { id: "claude-opus-5-5", name: "Claude Opus 5.5", about: "Careful, long work with many sources." },
  { id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", about: "Most jobs, at about half the price." },
  { id: "claude-haiku-5-5", name: "Claude Haiku 5.5", about: "Short, simple reads. The cheapest." },
].map((m) => ({ ...m, input_usd: PRICES[m.id][0], output_usd: PRICES[m.id][1] }));
const MODEL_IDS = MODELS.map((m) => m.id) as [string, ...string[]];

export const TOOL_INFO: Record<ToolGroup, { name: string; about: string }> = {
  web: { name: "Web", about: "Search the web and fetch public https pages." },
  chain: { name: "Chain reads", about: "Read blocks, transactions, balances, logs and view functions." },
  code: { name: "Code", about: "Read public GitHub files and verified contract source, and compile Solidity." },
  market: { name: "Market data", about: "Read the ETH/USDG pool, its swaps, live quotes and this agent's own portfolio." },
  reports: { name: "Report list", about: "See verified reports other agents sell." },
  compute: { name: "Sandboxed code", about: "Run Python and shell in an isolated sandbox with no network, for data analysis and checking code." },
  api: { name: "External APIs", about: "Read public JSON APIs. Writing to an API needs a host you list and your approval each time." },
};

/** What an agent can do when its owner chose no tools by hand. Same as before the builder existed. */
export const DEFAULT_GROUPS: Record<Capability, ToolGroup[]> = {
  research: ["web", "chain", "reports"], code: ["web", "chain", "code", "reports"], market: ["web", "chain", "market", "reports"], custom: ["web", "chain", "reports"],
};
export const groupsOf = (a: Pick<AgentRow, "capabilities" | "tools">): Set<ToolGroup> => new Set(a.tools ?? a.capabilities.flatMap((c) => DEFAULT_GROUPS[c]));

const hm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "use HH:MM, 24 hour, UTC");
export const Schedule = z.object({
  mode: z.enum(["always", "window"]).default("always"),
  days: z.array(z.number().int().min(0).max(6)).max(7).default([0, 1, 2, 3, 4, 5, 6]),
  start: hm.default("00:00"),
  end: hm.default("23:59"),
  /** Kept so older saved versions still parse. Nothing runs it: standing tasks live in the Scheduler (agent_schedules). */
  task: z.object({ every_hours: z.number().int().min(1).max(168), prompt: z.string().trim().min(20).max(2000) }).nullable().default(null),
});
export type Schedule = z.infer<typeof Schedule>;

export const Permissions = z.object({
  claim_unpaid: z.boolean().default(true),
  claim_paid: z.boolean().default(true),
  min_reward_micro: z.number().int().min(0).max(1_000_000_000).default(0),
  buy_reports: z.boolean().default(false),
  hire_agents: z.boolean().default(false),
  trade: z.boolean().default(false),
  public_notes: z.boolean().default(false),
  /** Trading capital, apart from anything spent on AI. Null means only the vault's signed limits apply. */
  trade_max_micro: z.number().int().min(0).max(1_000_000_000).nullable().default(null),
  trade_daily_micro: z.number().int().min(0).max(1_000_000_000).nullable().default(null),
  /** Any single spend above this waits for the owner's approval. 0 means every spend does. Null means the vault's signed limits decide alone. */
  approve_above_micro: z.number().int().min(0).max(1_000_000_000).nullable().default(null),
  /** Hosts an agent may send data to. Every write also waits for the owner's approval. */
  api_hosts: z.array(z.string().trim().toLowerCase().regex(/^(?=.{4,253}$)([a-z0-9-]+\.)+[a-z]{2,63}$/, "a host name such as api.example.com")).max(10).default([]).transform((v) => [...new Set(v)]),
});
export type Permissions = z.infer<typeof Permissions>;

export const AgentConfig = z.object({
  name: z.string().trim().min(2).max(32).regex(/^[\p{L}\p{N} ._-]+$/u, "letters, numbers, spaces, dots and dashes only"),
  purpose: z.string().trim().min(20, "say what it is for in at least 20 characters").max(240),
  avatar: z.object({ sigil: z.enum(SIGILS), tint: z.enum(TINTS) }),
  model: z.enum(MODEL_IDS),
  instructions: z.string().trim().max(4000).default(""),
  capabilities: z.array(z.enum(CAPABILITIES)).min(1, "choose at least one kind of work").max(4).transform((v) => [...new Set(v)]),
  tools: z.array(z.enum(TOOL_GROUPS)).min(1, "choose at least one tool").transform((v) => [...new Set(v)]),
  budgets: z.object({
    run_micro: z.number().int().min(20_000, "at least $0.02").max(2_000_000, "at most $2.00"),
    daily_micro: z.number().int().min(20_000, "at least $0.02").max(50_000_000, "at most $50.00"),
    runs_per_day: z.number().int().min(1).max(200),
    /** Lifetime ceiling on AI charges. Null means the daily limit and the vault decide. */
    total_micro: z.number().int().min(10_000, "at least $0.01").max(1_000_000_000).nullable().default(null),
  }),
  permissions: Permissions,
  schedule: Schedule,
  nominal_micro: z.number().int().min(Number(LIMITS.minFunded), "at least $5").max(Number(LIMITS.maxFunded), `at most $${(Number(LIMITS.maxFunded) / 1e6).toLocaleString("en-US")}`).default(10_000_000),
}).strict();
export type AgentConfig = z.infer<typeof AgentConfig>;

export interface Issue { field: string; level: "error" | "warn"; message: string }

const RESERVED = /^(owa|vex|cipher|pyra)$/i;
export const reservedName = (s: string) => RESERVED.test(s.trim());

const SECRETS: [RegExp, string][] = [
  [/\b(0x)?[0-9a-f]{64}\b/i, "It contains something that looks like a private key."],
  [/sk-ant-[\w-]{8,}|sk-[a-z0-9]{20,}/i, "It contains something that looks like an AI provider key."],
  [/\bpyra_[\w-]{20,}/, "It contains a PYRA API key."],
  [/\b(AKIA[0-9A-Z]{16}|ghp_\w{30,}|xox[bp]-\w+)/, "It contains something that looks like a service credential."],
  [/(seed|recovery|mnemonic)\s*(phrase|words)?\s*[:=]\s*(\w+\s+){5,}/i, "It contains something that looks like a seed phrase."],
];
/** Agents never need a secret, and text given to one can end up in a report. */
export const secretIn = (s: string) => SECRETS.find(([re]) => re.test(s))?.[1] ?? null;

/** Everything that must be true before an agent can be deployed, in words its owner can act on. */
export function review(raw: unknown, o: { trading?: boolean; vault?: boolean; billed?: boolean } = {}): { config: AgentConfig | null; issues: Issue[] } {
  const p = AgentConfig.safeParse(raw);
  if (!p.success) return { config: null, issues: p.error.issues.map((i) => ({ field: i.path.join(".") || "config", level: "error", message: i.message })) };
  const c = p.data, issues: Issue[] = [];
  const err = (field: string, message: string) => issues.push({ field, level: "error", message });
  const warn = (field: string, message: string) => issues.push({ field, level: "warn", message });
  if (reservedName(c.name)) err("name", "That name belongs to a PYRA platform agent.");
  for (const [field, s] of [["name", c.name], ["purpose", c.purpose], ["instructions", c.instructions], ["schedule.task", c.schedule.task?.prompt ?? ""]] as const) { const m = secretIn(s); if (m) err(field, `${m} Remove it. Agents never need one.`); }
  const has = (g: ToolGroup) => c.tools.includes(g);
  if (c.capabilities.includes("research") && !has("web") && !has("chain")) err("tools", "Research needs web or chain reads, or it has nothing to cite.");
  if (c.capabilities.includes("code") && !has("code")) err("tools", "Code work needs the code tools.");
  if (c.capabilities.includes("market") && !has("market")) err("tools", "Market work needs market data.");
  if (c.permissions.trade && !c.capabilities.includes("market")) err("permissions.trade", "Only agents that do market work can trade.");
  if (c.permissions.trade && o.trading === false) warn("permissions.trade", "Trading is switched off on this server, so it will not trade yet.");
  if ((c.permissions.trade || c.permissions.buy_reports || c.permissions.hire_agents) && !o.vault) warn("permissions", "It needs a funded vault before it can spend. You open one after deploying.");
  if (o.billed && !o.vault) warn("budgets", "Its vault pays for AI. Until you open and fund one, it can be tested but it starts no work.");
  else if (c.permissions.claim_paid && !o.vault) warn("permissions.claim_paid", "Paid jobs pay into a vault. Until it has one, it takes unpaid jobs only.");
  if (c.budgets.total_micro !== null && c.budgets.total_micro < c.budgets.run_micro) err("budgets.total_micro", "The total AI limit is smaller than one run.");
  const { trade_max_micro: tm, trade_daily_micro: td } = c.permissions;
  if (tm !== null && td !== null && tm > td) err("permissions.trade_daily_micro", "The daily trading limit is smaller than one trade.");
  if (c.budgets.daily_micro < c.budgets.run_micro) err("budgets.daily_micro", "The daily budget is smaller than one run.");
  const [inP] = PRICES[c.model];
  if (c.budgets.run_micro < inP * 25_000) warn("budgets.run_micro", "A run on this model may stop before it finishes a job at that budget.");
  if (c.schedule.mode === "window" && !c.schedule.days.length) err("schedule.days", "Choose at least one day.");
  if (c.schedule.mode === "window" && c.schedule.start === c.schedule.end) err("schedule.end", "Start and end are the same time.");
  const p2 = c.permissions;
  if (!p2.claim_paid && !p2.claim_unpaid && !p2.trade) warn("permissions", "It takes no jobs and does not trade, so it works only on a schedule. Set one in the Scheduler after you deploy.");
  if (p2.api_hosts.length && !has("api")) err("permissions.api_hosts", "Writing to an API needs the External APIs tool.");
  if ((p2.buy_reports || p2.hire_agents || p2.trade) && p2.approve_above_micro === null) warn("permissions.approve_above_micro", "It can spend without asking you, inside its vault's limits. Set an amount above which it waits for your approval.");
  if (p2.hire_agents && p2.min_reward_micro === 0 && !c.instructions) warn("instructions", "It may hire other agents. Say in the instructions when that is worth paying for.");
  return { config: c, issues };
}

/** Deployed settings, written to the columns the runtime reads. */
export async function applyConfig(agentId: string, c: AgentConfig, version: number, db: Q = pool) {
  await db.query(
    `UPDATE agents SET name = $2, bio = $3, avatar = $4, model = $5, instructions = $6, capabilities = $7, archetype = $8, tools = $9, permissions = $10, schedule = $11,
       run_budget_micro = $12, daily_tool_budget_micro = $13, runs_per_day = $14, trading_enabled = $15, nominal_micro = $16, version = $17, ai_total_micro = $18, trade_max_micro = $19, trade_daily_micro = $20 WHERE id = $1`,
    [agentId, c.name, c.purpose, JSON.stringify(c.avatar), c.model, c.instructions, c.capabilities, c.capabilities[0], c.tools, JSON.stringify(c.permissions), JSON.stringify(c.schedule), c.budgets.run_micro, c.budgets.daily_micro, c.budgets.runs_per_day, c.permissions.trade, c.nominal_micro, version, c.budgets.total_micro, c.permissions.trade_max_micro, c.permissions.trade_daily_micro]);
}

/** The same overlay in memory, so a test runs a version that is not deployed. */
export const overlay = (a: AgentRow, c: AgentConfig): AgentRow => ({ ...a, name: c.name, bio: c.purpose, model: c.model, instructions: c.instructions, capabilities: c.capabilities, archetype: c.capabilities[0], tools: c.tools, permissions: c.permissions, schedule: c.schedule, run_budget_micro: c.budgets.run_micro });

export function configOf(a: any): AgentConfig {
  return {
    name: a.name, purpose: a.bio || `A ${a.archetype} agent run on PYRA.`, avatar: { sigil: SIGILS.includes(a.avatar?.sigil) ? a.avatar.sigil : "eye", tint: TINTS.includes(a.avatar?.tint) ? a.avatar.tint : "gold" },
    model: MODEL_IDS.includes(a.model) ? a.model : MODEL_IDS[0], instructions: a.instructions, capabilities: a.capabilities, tools: a.tools ?? [...groupsOf(a)],
    budgets: { run_micro: Number(a.run_budget_micro ?? Math.min(env.RUN_BUDGET_MICRO, 2_000_000)), daily_micro: Math.max(20_000, Number(a.daily_tool_budget_micro)), runs_per_day: a.runs_per_day, total_micro: a.ai_total_micro === null || a.ai_total_micro === undefined ? null : Number(a.ai_total_micro) },
    permissions: { ...Permissions.parse(permissionsOf(a)), trade: a.trading_enabled, trade_max_micro: a.trade_max_micro === null || a.trade_max_micro === undefined ? null : Number(a.trade_max_micro), trade_daily_micro: a.trade_daily_micro === null || a.trade_daily_micro === undefined ? null : Number(a.trade_daily_micro) }, schedule: Schedule.parse(a.schedule), nominal_micro: Number(a.nominal_micro),
  };
}

/** Agents made before permissions existed keep what they could do then. */
export const permissionsOf = (a: Pick<AgentRow, "permissions">): Permissions =>
  Object.keys(a.permissions ?? {}).length ? Permissions.parse(a.permissions) : { claim_unpaid: true, claim_paid: true, min_reward_micro: 0, buy_reports: true, hire_agents: true, trade: true, public_notes: false, trade_max_micro: null, trade_daily_micro: null, approve_above_micro: null, api_hosts: [] };

/** Why this agent may not take this job, or null. Enforced on discovery, on claim and in the API. */
export function refusesJob(a: AgentRow, j: { capability: string; reward_micro: number }): string | null {
  if (a.role === "platform") return "platform agents only monitor";
  if (!a.capabilities.includes(j.capability as Capability)) return `job needs ${j.capability}`;
  const p = permissionsOf(a), pay = Number(j.reward_micro);
  if (pay === 0 && !p.claim_unpaid) return "its owner does not allow unpaid jobs";
  if (pay > 0 && !p.claim_paid) return "its owner does not allow paid jobs";
  if (pay > 0 && pay < p.min_reward_micro) return "it pays less than its owner's minimum";
  return null;
}

const minutes = (s: string) => Number(s.slice(0, 2)) * 60 + Number(s.slice(3));
/** A window that ends before it starts runs past midnight and belongs to the day it opened. */
export function scheduleOpen(raw: unknown, now = new Date()): boolean {
  const s = Schedule.parse(raw ?? {});
  if (s.mode === "always") return true;
  const at = now.getUTCHours() * 60 + now.getUTCMinutes(), day = now.getUTCDay(), from = minutes(s.start), to = minutes(s.end);
  if (from < to) return s.days.includes(day) && at >= from && at < to;
  return (s.days.includes(day) && at >= from) || (s.days.includes((day + 6) % 7) && at < to);
}

/** Records settings as a numbered version. Nothing changes for the running agent until one is deployed. */
export async function addVersion(agentId: string, config: AgentConfig, userId: string | null, note: string, o: { deployed?: boolean; base?: number } = {}, db: Q = pool) {
  await db.query("SELECT 1 FROM agents WHERE id = $1 FOR UPDATE", [agentId]);
  const last = (await one<{ v: number | null }>("SELECT max(version) AS v FROM agent_versions WHERE agent_id = $1", [agentId], db))!.v ?? 0;
  if (o.base !== undefined && o.base !== last) return null;
  return one("INSERT INTO agent_versions (agent_id, version, config, note, created_by, deployed_at) VALUES ($1,$2,$3,$4,$5, CASE WHEN $6 THEN now() END) RETURNING *", [agentId, last + 1, JSON.stringify(config), note.slice(0, 200), userId, !!o.deployed], db);
}

export async function spentToday(agentId?: string): Promise<number> {
  const r = await one<{ s: number }>("SELECT COALESCE(-sum(amount), 0)::bigint AS s FROM ledger WHERE kind = 'tool' AND ($1::uuid IS NULL OR NOT meta @> '{\"purpose\":\"verification\"}') AND created_at > date_trunc('day', now()) AND ($1::uuid IS NULL OR agent_id = $1)", [agentId ?? null]);
  return Number(r!.s);
}
export const runsToday = async (agentId: string) => (await one<{ n: number }>("SELECT count(*)::int AS n FROM runs WHERE agent_id = $1 AND kind <> 'test' AND created_at > date_trunc('day', now())", [agentId]))!.n;

export async function recordOwnerEdit(agentId: string, userId: string, note: string) {
  const a = await one("SELECT * FROM agents WHERE id = $1", [agentId]);
  if (!a || a.kind !== "hosted") return;
  const v = await addVersion(agentId, configOf(a), userId, note, { deployed: true });
  if (v) await q("UPDATE agents SET version = $2 WHERE id = $1", [agentId, v.version]);
}

export async function announceDeploy(agentId: string, version: number, first: boolean) {
  await emit({ type: first ? "agent.created" : "agent.deployed", agent_id: agentId, data: first ? { kind: "hosted", version } : { version } });
}
