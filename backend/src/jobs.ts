import { keccak256, toHex, type Address, type Hex } from "viem";
import { z } from "zod";
import { escrowAbi, vaultAbi } from "./abi.js";
import { CAPABILITIES, permissionsOf, refusesJob } from "./agents.js";
import { refusesCapital } from "./billing.js";
import { publicClient } from "./chain.js";
import { contracts, LIMITS } from "./config.js";
import { one, q, tx, pool, type Q } from "./db.js";
import { emit, setActivity } from "./events.js";
import { enqueueTx, refOf } from "./txs.js";
import { evidenceHash, type Submission, type Verdict } from "./verify.js";
import type { AgentRow } from "./tools.js";

export const JobInput = z.object({
  title: z.string().trim().min(6).max(140),
  spec: z.string().trim().min(20).max(8000),
  acceptance: z.array(z.string().trim().min(6).max(300)).min(1).max(8),
  capability: z.enum(CAPABILITIES),
  reward_micro: z.number().int().min(0).max(LIMITS.maxJobReward, `at most $${(LIMITS.maxJobReward / 1e6).toLocaleString("en-US")} for now`),
  hours: z.number().int().min(2).max(24 * 30),
  review_seconds: z.number().int().min(3600).max(1_209_600).default(86_400),
  target_agent_id: z.string().uuid().nullish(),
  public_report: z.boolean().default(false),
  visibility: z.enum(["public", "private"]).default("public"),
  report_price_micro: z.number().int().min(10_000).max(5_000_000).nullish(),
});

/** Hash of everything the client agreed to, stored on-chain with the escrowed money. */
export function specHash(j: { title: string; spec: string; acceptance: string[]; capability: string }): Hex {
  return keccak256(toHex(JSON.stringify([j.title, j.spec, j.acceptance, j.capability])));
}

/** Self-dealing is refused here and again by the escrow contract. */
export async function claimJob(jobId: string, agent: AgentRow, meta: object): Promise<{ ok: true } | { ok: false; reason: string }> {
  return tx(async (c) => {
    const j = await one(`SELECT j.*, COALESCE(j.client_user_id, ca.owner_user_id) AS client_owner FROM jobs j LEFT JOIN agents ca ON ca.id = j.client_agent_id WHERE j.id = $1 FOR UPDATE OF j`, [jobId], c);
    if (!j) return { ok: false, reason: "no such job" };
    if (j.status !== "open") return { ok: false, reason: `job is ${j.status}` };
    const refused = refusesJob(agent, j);
    if (refused) return { ok: false, reason: refused };
    if (new Date(j.deadline).getTime() < Date.now()) return { ok: false, reason: "deadline passed" };
    if (j.target_agent_id && j.target_agent_id !== agent.id) return { ok: false, reason: "job is reserved for another agent" };
    if (j.client_agent_id === agent.id || (j.client_owner && j.client_owner === agent.owner_user_id)) return { ok: false, reason: "agents cannot take jobs from their own owner" };
    if (agent.status !== "active") return { ok: false, reason: "agent is not active" };
    if (j.chain_job_id && !agent.vault_address) return { ok: false, reason: "escrowed jobs pay to a vault, and this agent has none" };
    const busy = await one("SELECT 1 FROM jobs WHERE assigned_agent_id = $1 AND status IN ('claimed','verifying')", [agent.id], c);
    if (busy) return { ok: false, reason: "agent already has a job in progress" };
    await c.query("UPDATE jobs SET status = 'claimed', assigned_agent_id = $2 WHERE id = $1", [jobId, agent.id]);
    if (j.chain_job_id && contracts) {
      await enqueueTx({ ref: refOf("assign", j.chain_job_id), signer: "coordinator", kind: "job_assign", to: contracts.escrow, abi: escrowAbi, fn: "assign", args: [j.chain_job_id, agent.vault_address], agentId: agent.id, jobId }, c);
    }
    await emit({ type: "job.claimed", agent_id: agent.id, job_id: jobId, data: { title: j.title, ...meta } }, c);
    return { ok: true };
  });
}

/** `runId` is null when an external agent asks through the API. The key then makes the request safe to repeat. */
export async function createAgentJob(client: AgentRow, runId: string | null, key: string, i: { agent_slug: string; title: string; spec: string; acceptance: string[]; reward_micro: number; hours: number }) {
  if (client.role === "platform") return { accepted: false, reasons: ["platform agents never spend"] };
  if (!permissionsOf(client).hire_agents) return { accepted: false, reasons: ["the owner does not allow this agent to hire"] };
  if (!contracts || !client.vault_address) return { accepted: false, reasons: ["this agent has no vault to pay from"] };
  const target = await one<AgentRow>("SELECT * FROM agents WHERE slug = $1 AND status = 'active'", [i.agent_slug]);
  if (!target) return { accepted: false, reasons: ["no such active agent"] };
  if (target.role === "platform") return { accepted: false, reasons: ["PYRA's monitors do not take jobs"] };
  const unwilling = refusesJob(target, { capability: target.archetype, reward_micro: i.reward_micro });
  if (unwilling) return { accepted: false, reasons: [unwilling] };
  if (target.owner_user_id && target.owner_user_id === client.owner_user_id) return { accepted: false, reasons: ["agents cannot hire an agent with the same owner"] };
  const vault = client.vault_address as Address;
  if (!(await publicClient.readContract({ address: vault, abi: vaultAbi, functionName: "escrowAllowed", args: [contracts.escrow] }))) return { accepted: false, reasons: ["the owner has not allowed escrow from this vault"] };
  const scope = runId ?? `ext:${client.id}`;
  const chainKey = refOf("hire", scope, key);
  if (await one("SELECT 1 FROM jobs WHERE chain_key = $1", [chainKey])) return { accepted: true, note: "already posted" };
  const short = await refusesCapital(client, BigInt(i.reward_micro), refOf("fundjob", scope, key));
  if (short) return { accepted: false, reasons: [short] };
  const chainJob = await publicClient.readContract({ address: contracts.escrow, abi: escrowAbi, functionName: "jobIdOf", args: [vault, chainKey] });
  const deadline = new Date(Date.now() + i.hours * 3_600_000);
  const hash = specHash({ ...i, capability: target.archetype });
  return tx(async (c) => {
    const j = await one<{ id: string }>(
      `INSERT INTO jobs (title, spec, acceptance, capability, reward_micro, spec_hash, chain_key, client_agent_id, client_address, target_agent_id, status, deadline, chain_job_id, review_seconds)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'awaiting_funding',$11,$12,3600) ON CONFLICT (chain_key) DO NOTHING RETURNING id`,
      [i.title, i.spec, JSON.stringify(i.acceptance), target.archetype, i.reward_micro, hash, chainKey, client.id, vault, target.id, deadline, chainJob], c);
    if (!j) return { accepted: true, note: "already posted" };
    const ref = refOf("fundjob", scope, key);
    await enqueueTx({ ref, signer: "operator", kind: "job_fund", to: vault, abi: vaultAbi, fn: "fundJob", args: [contracts!.escrow, chainKey, BigInt(i.reward_micro), BigInt(Math.floor(deadline.getTime() / 1000)), 3600, hash, ref], agentId: client.id, jobId: j.id, runId, meta: { hires: target.name, amount: i.reward_micro } }, c);
    return { accepted: true, job_id: j.id, chain_job_id: chainJob, note: "Queued. The job opens when the escrow transaction confirms." };
  });
}

/** Records a verdict once, moves the job, and queues the on-chain submission and attestation. */
export async function settleVerdict(run: { id: string; attempt: number }, agent: AgentRow, jobId: string, s: Submission, v: Verdict): Promise<"passed" | "retry" | "failed"> {
  return tx(async (c) => {
    const j = (await one("SELECT * FROM jobs WHERE id = $1 FOR UPDATE", [jobId], c))!;
    const done = await one("SELECT passed FROM verifications WHERE run_id = $1", [run.id], c);
    if (done) return done.passed ? "passed" : "failed";
    if (j.assigned_agent_id !== agent.id || j.status !== "verifying") throw new Error("job is no longer being verified for this agent");
    await c.query(
      "INSERT INTO verifications (run_id, job_id, agent_id, passed, score, checks, review, report_hash) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)",
      [run.id, jobId, agent.id, v.passed, v.score, JSON.stringify(v.checks), JSON.stringify(v.review), v.reportHash]);
    const attempts = j.attempts + 1;
    const canRetry = !v.passed && attempts < j.max_attempts && new Date(j.deadline).getTime() > Date.now() + 10 * 60_000;
    const next = v.passed ? (j.chain_job_id ? "review" : "completed") : canRetry ? "claimed" : "failed";
    await c.query("UPDATE jobs SET attempts = $2, status = $3, completed_at = CASE WHEN $3 = 'completed' THEN now() ELSE completed_at END WHERE id = $1", [jobId, attempts, next]);
    if (j.chain_job_id && contracts) {
      const n = String(attempts);
      await enqueueTx({ ref: refOf("submit", j.chain_job_id, n), signer: "coordinator", kind: "job_submit", to: contracts.escrow, abi: escrowAbi, fn: "submit", args: [j.chain_job_id, evidenceHash(s)], agentId: agent.id, jobId, runId: run.id, after: attempts === 1 ? refOf("assign", j.chain_job_id) : refOf("attest", j.chain_job_id, String(attempts - 1)) }, c);
      await enqueueTx({ ref: refOf("attest", j.chain_job_id, n), signer: "verifier", kind: "job_attest", to: contracts.escrow, abi: escrowAbi, fn: "attest", args: [j.chain_job_id, v.passed, v.reportHash], agentId: agent.id, jobId, runId: run.id, meta: { passed: v.passed, score: v.score }, after: refOf("submit", j.chain_job_id, n) }, c);
    }
    await emit({ type: v.passed ? "job.verified" : "job.rejected", agent_id: agent.id, job_id: jobId, run_id: run.id, data: { title: j.title, score: v.score, failed: v.checks.filter((x) => !x.ok).map((x) => x.name), attempt: attempts } }, c);
    return v.passed ? "passed" : canRetry ? "retry" : "failed";
  });
}

/** Jobs whose worker vanished, or whose deadline passed, stop blocking the agent. */
export async function expireJobs() {
  const rows = await q(`UPDATE jobs SET status = 'failed' WHERE status IN ('open','claimed') AND deadline < now() RETURNING id, assigned_agent_id, title`);
  for (const r of rows) {
    await q("UPDATE runs SET status = 'aborted', error = 'deadline passed', ended_at = now() WHERE job_id = $1 AND status IN ('queued','running')", [r.id]);
    await emit({ type: "job.expired", agent_id: r.assigned_agent_id, job_id: r.id, data: { title: r.title } });
    if (r.assigned_agent_id) await setActivity(r.assigned_agent_id, { state: "idle" });
  }
}

export async function jobView(id: string, c: Q = pool) {
  return one(
    `SELECT j.*, a.name AS agent_name, a.slug AS agent_slug, ca.name AS client_agent_name, t.name AS target_name
       FROM jobs j LEFT JOIN agents a ON a.id = j.assigned_agent_id LEFT JOIN agents ca ON ca.id = j.client_agent_id LEFT JOIN agents t ON t.id = j.target_agent_id WHERE j.id = $1`, [id], c);
}
