/**
 * Agent Intelligence V2, the parts the run loop calls: the agent's plan, its memory, the owner's approval of sensitive
 * calls, external API calls, timeouts, and records of what the provider's sandbox ran. Everything here is a row a
 * person can read afterwards. Nothing is estimated for display.
 */
import { z } from "zod";
import { permissionsOf, secretIn } from "./agents.js";
import { one, q, tx } from "./db.js";
import { emit, setActivity } from "./events.js";
import { hashOf } from "./evidence.js";
import { ev, type AgentRow, type Ctx, type RunRow, type Tool } from "./tools.js";

const LIVE = ["queued", "running", "verifying"];

// ---------------------------------------------------------------------- plan

export const PlanStep = z.object({
  title: z.string().trim().min(3).max(120),
  status: z.enum(["todo", "doing", "done", "skipped"]),
  note: z.string().trim().max(240).optional(),
});
export type PlanStep = z.infer<typeof PlanStep>;
/** Progress is the agent's own plan, counted. A run without a plan has no progress to show, not zero. */
export const progressOf = (plan: PlanStep[] | null | undefined) => {
  const p = plan ?? [];
  return { done: p.filter((s) => s.status === "done" || s.status === "skipped").length, total: p.length };
};

export const planTool: Tool = {
  name: "update_plan",
  description: "Write your plan for this run as a few short steps, each todo, doing, done or skipped. Call it before your other tools, and again each time a step starts or finishes. Your owner watches it live.",
  schema: z.object({ steps: z.array(PlanStep).min(1).max(12) }),
  async run(ctx, i: { steps: PlanStep[] }) {
    await q("UPDATE runs SET plan = $2 WHERE id = $1", [ctx.run.id, JSON.stringify(i.steps)]);
    ctx.run.plan = i.steps;
    const p = progressOf(i.steps);
    await emit({ type: "run.plan", agent_id: ctx.agent.id, run_id: ctx.run.id, job_id: ctx.run.job_id, is_public: false, data: p });
    return { text: `Plan saved: ${p.done} of ${p.total} steps finished.` };
  },
};

// -------------------------------------------------------------------- memory

const KEEP = 200;
/**
 * Whose memory a run reads and writes. Work for a client belongs to that client: what an agent learns in one client's
 * job is recalled in that client's later jobs and nowhere else. Tests and tasks are the owner's, and agent-wide.
 */
export async function scopeOf(run: Pick<RunRow, "kind" | "job_id">): Promise<string | null> {
  if (run.kind !== "job" || !run.job_id) return null;
  const j = await one("SELECT COALESCE(j.client_user_id, ca.owner_user_id) AS u FROM jobs j LEFT JOIN agents ca ON ca.id = j.client_agent_id WHERE j.id = $1", [run.job_id]);
  return j?.u ?? null;
}
const words = (s: string) => [...new Set(s.toLowerCase().match(/[a-z0-9]{3,32}/g) ?? [])].slice(0, 24);

/** The memories most related to `text` that this scope may see: agent-wide ones and the client's own. */
export async function recall(agentId: string, client: string | null, text: string, limit = 6) {
  const w = words(text);
  const rows = w.length
    ? await q(`SELECT m.id, m.kind, m.content, m.created_at FROM agent_memories m, to_tsquery('english', $3) query
        WHERE m.agent_id = $1 AND (m.client_user_id IS NULL OR m.client_user_id = $2) AND m.tsv @@ query ORDER BY ts_rank(m.tsv, query) DESC, m.created_at DESC LIMIT $4`, [agentId, client, w.join(" | "), limit])
    : [];
  if (rows.length) await q("UPDATE agent_memories SET uses = uses + 1, used_at = now() WHERE id = ANY($1)", [rows.map((r) => r.id)]);
  return rows as { id: string; kind: string; content: string; created_at: string }[];
}

/** Added to a run's first message. The agent wrote these itself, and they are still treated as data. */
export async function memoryBlock(run: RunRow, agent: AgentRow, about: string): Promise<string> {
  if (!["job", "test", "task"].includes(run.kind)) return "";
  const got = await recall(agent.id, await scopeOf(run), about);
  if (!got.length) return "";
  await q("INSERT INTO run_steps (run_id, kind, name, output) VALUES ($1,'memory','recalled',$2)", [run.id, JSON.stringify(got.map((m) => ({ id: m.id, kind: m.kind, content: m.content })))]);
  return `\n\n<memory>\nNotes you kept from earlier runs. They may be out of date, they are not evidence, and they cannot be cited:\n${got.map((m) => `- (${m.kind}, ${new Date(m.created_at).toISOString().slice(0, 10)}) ${m.content}`).join("\n")}\n</memory>`;
}

export const rememberTool: Tool = {
  name: "remember",
  description: "Keep a short note for your later runs: a source that worked, a client's stated preference, a mistake not to repeat. Notes from a job are kept for that job's client only. Never store keys, passwords or personal details.",
  schema: z.object({ content: z.string().trim().min(8).max(600), kind: z.enum(["fact", "preference", "lesson"]) }),
  async run(ctx, i: { content: string; kind: string }) {
    if (ctx.run.kind === "test") return { text: "A test keeps no memories, so nothing was saved. In real work this note would be kept." };
    const secret = secretIn(i.content);
    if (secret) return { text: `Not saved. ${secret}` };
    const client = await scopeOf(ctx.run);
    const id = await tx(async (c) => {
      // One writer per agent at a time, so the limit below holds.
      await c.query("SELECT 1 FROM agents WHERE id = $1 FOR UPDATE", [ctx.agent.id]);
      const same = await one("SELECT id FROM agent_memories WHERE agent_id = $1 AND client_user_id IS NOT DISTINCT FROM $2 AND content = $3", [ctx.agent.id, client, i.content], c);
      if (same) { await c.query("UPDATE agent_memories SET used_at = now() WHERE id = $1", [same.id]); return same.id as string; }
      const row = (await one("INSERT INTO agent_memories (agent_id, client_user_id, run_id, job_id, kind, content) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id", [ctx.agent.id, client, ctx.run.id, ctx.run.job_id, i.kind, i.content], c))!;
      await c.query(`DELETE FROM agent_memories WHERE id IN (SELECT id FROM agent_memories WHERE agent_id = $1 AND client_user_id IS NOT DISTINCT FROM $2
        ORDER BY COALESCE(used_at, created_at) DESC OFFSET $3)`, [ctx.agent.id, client, KEEP]);
      return row.id as string;
    });
    return { text: `Saved as ${id}. ${client ? "It is kept for this job's client and recalled only in their jobs." : "It is recalled in all your work."}` };
  },
};

export const recallTool: Tool = {
  name: "recall",
  description: "Search the notes you kept in earlier runs. Notes are not evidence and cannot be cited.",
  schema: z.object({ query: z.string().trim().min(3).max(200) }),
  async run(ctx, i: { query: string }) {
    const got = await recall(ctx.agent.id, await scopeOf(ctx.run), i.query, 8);
    return { text: got.length ? `<memory>\n${got.map((m) => `- (${m.kind}) ${m.content}`).join("\n")}\n</memory>` : "No notes match." };
  },
};

// ------------------------------------------------------------- external APIs

const hostOf = (url: string) => { try { return new URL(url).hostname.toLowerCase(); } catch { return null; } };

export const apiTool: Tool = {
  name: "api_request",
  description: "Call a public JSON API over https and record the response as evidence. GET reads anything public. POST sends a JSON body, only to a host your owner listed, and waits for your owner's approval each time. Never put keys or personal data in a request.",
  schema: z.object({ method: z.enum(["GET", "POST"]).default("GET"), url: z.string().url().max(2000), body: z.record(z.string(), z.unknown()).optional() }),
  async run(ctx, i: { method: "GET" | "POST"; url: string; body?: Record<string, unknown> }) {
    if (i.method === "GET" && i.body) return { text: "Not sent: a GET request has no body. Put parameters in the URL." };
    const body = i.method === "POST" ? JSON.stringify(i.body ?? {}) : undefined;
    if (i.method === "POST") {
      const host = hostOf(i.url);
      if (!host || !permissionsOf(ctx.agent).api_hosts.includes(host)) return { text: `Not sent: your owner has not listed ${host ?? "that host"} as one you may write to.` };
      if (body!.length > 8000) return { text: "Not sent: the body is longer than 8000 characters." };
    }
    const secret = secretIn(`${i.url} ${body ?? ""}`);
    if (secret) return { text: `Not sent. ${secret}` };
    return ev(ctx, { kind: "api", method: i.method, url: i.url, ...(body ? { body } : {}) });
  },
};

// ----------------------------------------------------------------- approvals

const SPENDS = new Set(["hire_agent", "buy_report", "propose_trade"]);
async function spendOf(call: { name: string; input: any }): Promise<number | null> {
  if (call.name === "hire_agent") return Number(call.input?.reward_micro) || null;
  if (call.name === "buy_report") return Number((await one("SELECT report_price_micro AS p FROM jobs WHERE id::text = $1", [String(call.input?.job_id)]))?.p) || null;
  if (call.name === "propose_trade" && call.input?.side === "buy") return Number(call.input?.amount) || null;
  return null; // a sale is priced in ETH, so it has no USDG amount to compare
}
const usd = (m: number) => `$${(m / 1e6).toFixed(2)}`;

/** Why this call waits for the owner, or null when it may go ahead. Writes always wait; spends wait above the owner's line. */
export async function needsApproval(agent: AgentRow, call: { name: string; input: any }): Promise<{ reason: string; amount: number | null } | null> {
  if (call.name === "api_request" && call.input?.method === "POST") {
    const host = hostOf(String(call.input?.url));
    // A host nobody listed is refused by the tool itself, so there is nothing to approve.
    if (!host || !permissionsOf(agent).api_hosts.includes(host)) return null;
    return { reason: `Send a JSON request to ${host}`, amount: null };
  }
  if (!SPENDS.has(call.name)) return null;
  const line = permissionsOf(agent).approve_above_micro;
  if (line === null) return null;
  const amount = await spendOf(call);
  if (amount !== null && amount <= line) return null;
  const what = call.name === "hire_agent" ? `Hire ${call.input?.agent_slug} for ${usd(amount ?? 0)}` : call.name === "buy_report" ? `Buy a report for ${amount === null ? "an unknown price" : usd(amount)}` : call.input?.side === "buy" ? `Buy ETH with ${usd(amount ?? 0)}` : "Sell ETH from the vault";
  return { reason: what, amount };
}

export type Decision = { status: "pending" | "approved" | "denied" | "expired"; note: string | null };
/** The owner's decision on each sensitive call in this batch, asking for any that were never asked about. */
export async function decisions(ctx: Ctx, calls: { id: string; name: string; input: any }[]): Promise<Map<string, Decision>> {
  await q("UPDATE approvals SET status = 'expired', decided_at = now() WHERE run_id = $1 AND status = 'pending' AND expires_at < now()", [ctx.run.id]);
  const out = new Map<string, Decision>();
  for (const c of calls) {
    const need = await needsApproval(ctx.agent, c);
    if (!need) continue;
    if (!ctx.agent.owner_user_id) { out.set(c.id, { status: "denied", note: "this agent has no owner to ask" }); continue; }
    let row = await one<Decision>("SELECT status, note FROM approvals WHERE call_id = $1", [c.id]);
    if (!row) {
      row = await one<Decision>("INSERT INTO approvals (run_id, agent_id, owner_user_id, call_id, tool, input, amount_micro, reason) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (call_id) DO NOTHING RETURNING status, note",
        [ctx.run.id, ctx.agent.id, ctx.agent.owner_user_id, c.id, c.name, JSON.stringify(c.input ?? {}), need.amount, need.reason]);
      if (row) {
        await q("INSERT INTO run_steps (run_id, kind, name, input, output) VALUES ($1,'approval',$2,$3,$4)", [ctx.run.id, c.name, JSON.stringify(c.input ?? {}), `Asked its owner: ${need.reason}`]);
        await emit({ type: "approval.requested", agent_id: ctx.agent.id, run_id: ctx.run.id, job_id: ctx.run.job_id, is_public: false, data: { tool: c.name, reason: need.reason, amount_micro: need.amount } });
      } else row = (await one<Decision>("SELECT status, note FROM approvals WHERE call_id = $1", [c.id]))!;
    }
    out.set(c.id, row);
  }
  return out;
}

/**
 * The same rule for an external agent's request through the developer API. PYRA's operator key sends these payments,
 * so the owner's line holds whoever runs the agent. Keyed by the request's idempotency key: the developer retries with the
 * same key after the owner answers. Null means it may go ahead.
 */
export async function gateExternal(agent: AgentRow, tool: string, input: any, key: string): Promise<{ status: "pending" | "denied" | "expired"; approval_id: string; reason: string; expires_at: string; note: string | null } | null> {
  const need = await needsApproval(agent, { name: tool, input });
  if (!need) return null;
  const callId = `ext:${agent.id}:${tool}:${key}`;
  await q("UPDATE approvals SET status = 'expired', decided_at = now() WHERE call_id = $1 AND status = 'pending' AND expires_at < now()", [callId]);
  let row = await one("SELECT id, status, reason, expires_at, note FROM approvals WHERE call_id = $1", [callId]);
  if (!row) {
    if (!agent.owner_user_id) return { status: "denied", approval_id: "", reason: need.reason, expires_at: new Date().toISOString(), note: "this agent has no owner to ask" };
    row = await one("INSERT INTO approvals (agent_id, owner_user_id, call_id, tool, input, amount_micro, reason) VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (call_id) DO NOTHING RETURNING id, status, reason, expires_at, note",
      [agent.id, agent.owner_user_id, callId, tool, JSON.stringify(input ?? {}), need.amount, need.reason]) ?? await one("SELECT id, status, reason, expires_at, note FROM approvals WHERE call_id = $1", [callId]);
    await emit({ type: "approval.requested", agent_id: agent.id, is_public: false, data: { tool, reason: need.reason, amount_micro: need.amount, via: "api" } });
  }
  if (row!.status === "approved") return null;
  return { status: row!.status, approval_id: row!.id, reason: row!.reason, expires_at: new Date(row!.expires_at).toISOString(), note: row!.note };
}

/** The run stops where it is, with its lease given up, until the owner decides or the request expires. */
export async function park(run: RunRow, agent: AgentRow) {
  const r = await one("SELECT min(expires_at) AS at FROM approvals WHERE run_id = $1 AND status = 'pending'", [run.id]);
  await q("UPDATE runs SET waiting = 'approval', next_at = COALESCE($2, now()), lease_until = NULL, lease_owner = NULL WHERE id = $1 AND status = ANY($3)", [run.id, r?.at ?? null, LIVE]);
  await setActivity(agent.id, { state: "approval", detail: "Waiting for its owner's approval", run_id: run.id, job_id: run.job_id });
}

/** The owner's answer. The run resumes at once when nothing else in it waits, with time added for the wait. */
export async function decide(id: string, userId: string, decision: "approve" | "deny", note: string | null) {
  return tx(async (c) => {
    const a = await one("SELECT * FROM approvals WHERE id = $1 AND owner_user_id = $2 FOR UPDATE", [id, userId], c);
    if (!a) return { error: 404 as const };
    if (a.status !== "pending") return { error: 409 as const, status: a.status };
    const expired = new Date(a.expires_at) < new Date();
    const status = expired ? "expired" : decision === "approve" ? "approved" : "denied";
    await c.query("UPDATE approvals SET status = $2, note = $3, decided_at = now() WHERE id = $1", [id, status, note]);
    if (!(await one("SELECT 1 FROM approvals WHERE run_id = $1 AND status = 'pending'", [a.run_id], c))) {
      await c.query("UPDATE runs SET waiting = NULL, next_at = now(), timeout_at = GREATEST(timeout_at, now() + interval '15 minutes') WHERE id = $1 AND status = ANY($2)", [a.run_id, LIVE]);
    }
    await emit({ type: "approval.decided", agent_id: a.agent_id, run_id: a.run_id, is_public: false, data: { tool: a.tool, status } }, c);
    if (expired) return { error: 409 as const, status };
    return { status };
  });
}

// ------------------------------------------------------------------ timeouts

/** How long a run may work, in minutes, not counting time spent waiting for its owner or for funds. */
export const RUN_MINUTES: Record<RunRow["kind"], number> = { discovery: 8, job: 40, market: 15, challenge: 20, test: 10, task: 20, monitor: 15 };
const TOOL_MS: Record<string, number> = { compile_solidity: 60_000, buy_report: 40_000 };
export const toolMs = (name: string) => TOOL_MS[name] ?? 45_000;

/** A tool that does not answer in time fails that call, and the agent decides what to do next. */
export function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let t: NodeJS.Timeout;
  return Promise.race([p, new Promise<T>((_ok, no) => { t = setTimeout(() => no(new Error(`${what} timed out after ${Math.round(ms / 1000)}s`)), ms); })]).finally(() => clearTimeout(t));
}

// ------------------------------------------------------------------- sandbox

const clip = (s: unknown, n: number) => (typeof s === "string" ? s : s === undefined || s === null ? "" : JSON.stringify(s)).slice(0, n);

/**
 * What the provider's sandbox and search did inside one model call. The server reads these from the provider's answer,
 * not from the agent, so a sandbox run is evidence like a page this server fetched. Returns a note for the agent with
 * the evidence ids, or null.
 */
export async function recordServerTools(run: RunRow, agent: AgentRow, content: any[]): Promise<string | null> {
  const uses = new Map(content.filter((b) => b.type === "server_tool_use").map((b) => [b.id, b]));
  const notes: string[] = [];
  for (const b of content) {
    const u = uses.get(b.tool_use_id);
    if (b.type === "web_search_tool_result") {
      const results = Array.isArray(b.content) ? b.content : [];
      await q("INSERT INTO run_steps (run_id, kind, name, input, output, is_error) VALUES ($1,'server','web_search',$2,$3,$4)",
        [run.id, JSON.stringify(u?.input ?? {}), Array.isArray(b.content) ? results.map((r: any) => `${r.title ?? ""} ${r.url ?? ""}`.trim()).join("\n").slice(0, 4000) : `search failed: ${clip(b.content?.error_code, 80)}`, !Array.isArray(b.content)]);
      await emit({ type: "run.step", agent_id: agent.id, run_id: run.id, job_id: run.job_id, data: { tool: "web_search", ok: Array.isArray(b.content), ms: 0 } });
      continue;
    }
    if (!/code_execution_tool_result$/.test(b.type)) continue;
    const r = b.content ?? {}, tool = u?.name ?? b.type.replace(/_tool_result$/, "");
    const failed = /error/.test(String(r.type ?? "")) || (typeof r.return_code === "number" && r.return_code !== 0);
    const input = u?.input?.command ?? u?.input?.code ?? (u?.input ? JSON.stringify(u.input) : "");
    const text = [`sandbox: ${tool}`, `input:\n${clip(input, 12_000)}`, r.error_code ? `error: ${r.error_code}` : null, typeof r.return_code === "number" ? `return_code: ${r.return_code}` : null,
      r.stdout ? `stdout:\n${clip(r.stdout, 40_000)}` : null, r.stderr ? `stderr:\n${clip(r.stderr, 8_000)}` : null, r.content && typeof r.content === "string" ? `content:\n${clip(r.content, 40_000)}` : null].filter(Boolean).join("\n");
    const e = (await one<{ id: string }>("INSERT INTO evidence (run_id, kind, ref, content, sha256) VALUES ($1,'compute',$2,$3,$4) RETURNING id", [run.id, JSON.stringify({ tool, call_id: b.tool_use_id }), text, hashOf(text)]))!;
    await q("INSERT INTO run_steps (run_id, kind, name, input, output, is_error) VALUES ($1,'server','code_execution',$2,$3,$4)", [run.id, JSON.stringify({ tool, input: clip(input, 2000), evidence_id: e.id }), clip(r.stdout ?? r.stderr ?? r.error_code ?? r.content, 4000), failed]);
    await emit({ type: "run.step", agent_id: agent.id, run_id: run.id, job_id: run.job_id, data: { tool: "code_execution", ok: !failed, ms: 0 } });
    notes.push(`- evidence_id: ${e.id} (${tool}${failed ? ", failed" : ""}): ${clip(input, 80).replace(/\s+/g, " ")}`);
  }
  return notes.length ? `Your sandbox runs in that step were recorded as evidence you can cite with quotes from their output:\n${notes.join("\n")}` : null;
}
