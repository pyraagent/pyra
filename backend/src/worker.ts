import { escrowAbi } from "./abi.js";
import { checkEndpoints, publicClient, signerAddress, rpcStats } from "./chain.js";
import { contracts, env, executionAllowed, network } from "./config.js";
import { migrate, one, pool, q } from "./db.js";
import { emit, setActivity, why } from "./events.js";
import { backupDue } from "./backup.js";
import { checkBalances, settleDue } from "./billing.js";
import { alerts, gasLeft, tidy, type WorkerInfo } from "./health.js";
import { indexHalt, indexOnce } from "./indexer.js";
import { expireJobs } from "./jobs.js";
import { createLlm, type Llm } from "./llm.js";
import { leaseRun, processRun, schedule } from "./runtime.js";
import { sweep } from "./monitor.js";
import { advanceEpochs, resolveChallenges } from "./score.js";
import { advanceDaily } from "./daily.js";
import { enqueueTx, finalizeTxs, refOf, sendQueued, watchPending } from "./txs.js";
import { deliverWebhooks, queueWebhooks } from "./webhooks.js";
import type { Hex } from "viem";

const CONCURRENCY = 3;
const CONFIRMATIONS = 8n;

/** Moves escrow along where anyone may: auto-release after review, refund after failure. */
export async function escrowUpkeep() {
  if (!contracts || !executionAllowed || !signerAddress("operator")) return;
  const due = await q(`SELECT id, chain_job_id, status, assigned_agent_id FROM jobs WHERE chain_job_id IS NOT NULL AND status IN ('review','failed','claimed','verifying','open') AND (status = 'review' OR deadline < now())`);
  if (!due.length) return;
  const { timestamp } = await publicClient.getBlock();
  for (const j of due) {
    const s = await publicClient.readContract({ address: contracts.escrow, abi: escrowAbi, functionName: "jobs", args: [j.chain_job_id as Hex] });
    const [, , , deadline, submittedAt, review, status, verified] = s;
    const call = (fn: "release" | "refundExpired") =>
      enqueueTx({ ref: refOf(fn, j.chain_job_id, String(submittedAt), String(Math.floor(Date.now() / 3_600_000))), signer: "operator", kind: fn === "release" ? "job_release" : "job_refund", to: contracts!.escrow, abi: escrowAbi, fn, args: [j.chain_job_id], agentId: j.assigned_agent_id, jobId: j.id });
    if (status === 3 && verified && timestamp >= submittedAt + BigInt(review)) await call("release");
    else if ((status === 1 || status === 2) && timestamp >= deadline) await call("refundExpired");
    else if (status === 3 && !verified && timestamp >= deadline + BigInt(review)) await call("refundExpired");
  }
}

/** An assignment the escrow refused means the job cannot pay this agent. */
async function reconcileFailedAssignments() {
  for (const r of await q(`SELECT t.job_id, t.error, j.title, j.assigned_agent_id FROM chain_txs t JOIN jobs j ON j.id = t.job_id WHERE t.kind = 'job_assign' AND t.status = 'failed' AND j.status IN ('claimed','verifying','review')`)) {
    await q("UPDATE jobs SET status = 'failed' WHERE id = $1", [r.job_id]);
    await q("UPDATE runs SET status = 'aborted', error = 'escrow refused the assignment', ended_at = now() WHERE job_id = $1 AND status IN ('queued','running','verifying')", [r.job_id]);
    await emit({ type: "job.assignment_failed", agent_id: r.assigned_agent_id, job_id: r.job_id, data: { title: r.title, error: r.error } });
    if (r.assigned_agent_id) await setActivity(r.assigned_agent_id, { state: "idle" });
  }
}

/** Funding that failed for good will never open the job, so it stops waiting and the client can post again. */
export async function reconcileFailedFunding() {
  for (const j of await q(`UPDATE jobs SET status = 'cancelled' WHERE status = 'awaiting_funding' AND (deadline < now() - interval '1 day' OR id IN (SELECT job_id FROM chain_txs WHERE kind = 'job_fund' AND status = 'failed')) RETURNING id, title, client_agent_id`)) {
    const t = await one("SELECT error FROM chain_txs WHERE job_id = $1 AND kind = 'job_fund' AND status = 'failed'", [j.id]);
    await emit({ type: "job.cancelled", agent_id: j.client_agent_id, job_id: j.id, data: { title: j.title, reason: t ? `escrow funding failed: ${t.error}` : "escrow was never funded" } });
  }
}

export function startWorker(llm: Llm | null) {
  let stopped = false;
  const active = new Set<Promise<void>>();
  const timers: NodeJS.Timeout[] = [];
  const loops: NonNullable<WorkerInfo["loops"]> = {};
  let index: WorkerInfo["index"], gas: WorkerInfo["gas"], rpc: WorkerInfo["rpc"];
  let seen = { limited: 0, failed: 0 };
  const loop = (name: string, ms: number, fn: () => Promise<unknown>) => {
    let fails = 0;
    const state = (loops[name] = { ok: Date.now(), every: ms } as NonNullable<WorkerInfo["loops"]>[string]);
    let said = "";
    const tick = async () => {
      if (stopped) return;
      try { await fn(); state.ok = Date.now(); delete state.err; said = ""; }
      // The same failure is written once, then every hundredth time, so an outage does not fill the log.
      catch (e) { const w = why(e).slice(0, 200); state.err = w; fails = w === said ? fails + 1 : 0; if (fails % 100 === 0) console.error(`[${name}] ${w}`); said = w; }
      if (!stopped) timers.push(setTimeout(tick, ms));
      if (timers.length > 200) timers.splice(0, 150);
    };
    void tick();
  };
  loop("heartbeat", 10_000, () => q(`INSERT INTO heartbeats (name, at, info) VALUES ('worker', now(), $1) ON CONFLICT (name) DO UPDATE SET at = now(), info = $1`, [JSON.stringify({ llm: !!llm, model: llm ? env.PYRA_MODEL : null, loops, index, gas, rpc, halt: indexHalt } satisfies WorkerInfo)]));
  // The RPC itself: does it answer as this chain, how fast, how far behind is finality, and how often it said "too many requests".
  loop("rpc", 60_000, async () => {
    const t0 = Date.now();
    const [id, head, fin] = await Promise.all([publicClient.getChainId(), publicClient.getBlockNumber(), publicClient.getBlock({ blockTag: "finalized" })]);
    const now = { ...rpcStats };
    rpc = { at: Date.now(), ms: Date.now() - t0, chain: id, finalizedLag: Number(head - fin.number), limited: now.limited - seen.limited, failed: now.failed - seen.failed };
    seen = now;
  });
  loop("schedule", 5_000, () => schedule(!!llm));
  loop("runs", 1_000, async () => {
    while (llm && active.size < CONCURRENCY && !stopped) {
      const run = await leaseRun();
      if (!run) break;
      const p = processRun(run, llm).finally(() => active.delete(p));
      active.add(p);
    }
  });
  loop("jobs", 15_000, async () => { await expireJobs(); await reconcileFailedAssignments(); await reconcileFailedFunding(); });
  loop("send", 2_000, async () => { if (executionAllowed) await sendQueued(); });
  loop("watch", 3_000, () => watchPending(CONFIRMATIONS));
  loop("index", 3_000, async () => { for (let i = 0; i < 25; i++) { const r = await indexOnce(); if (r) index = { block: Number(r.to), head: Number(r.head), at: Date.now() }; if (!r || r.to >= r.head - CONFIRMATIONS) break; } });
  loop("final", 60_000, finalizeTxs);
  loop("gas", 300_000, async () => { gas = await gasLeft(); });
  loop("alerts", 60_000, () => alerts());
  loop("tidy", 3_600_000, tidy);
  if (env.BACKUP_DIR) loop("backup", 3_600_000, async () => { const m = await backupDue(env.BACKUP_DIR!, { key: env.BACKUP_KEY, keep: env.BACKUP_KEEP }); if (m) console.log(`[backup] ${m.file}, ${m.bytes} bytes`); });
  loop("escrow", 30_000, escrowUpkeep);
  loop("challenges", 30_000, resolveChallenges);
  loop("epochs", 60_000, () => advanceEpochs());
  loop("daily", 30_000, () => advanceDaily());
  loop("monitors", 60_000, () => sweep());
  loop("billing", 5_000, settleDue);
  loop("balances", 60_000, checkBalances);
  loop("webhooks", 2_000, async () => { await queueWebhooks(); await deliverWebhooks(); });
  return async () => { stopped = true; timers.forEach(clearTimeout); await Promise.race([Promise.allSettled(active), new Promise((r) => setTimeout(r, 8_000))]); };
}

if (process.argv[1]?.replace(/\\/g, "/").endsWith("src/worker.ts")) {
  const { lifecycle } = await import("./lifecycle.js");
  const life = lifecycle("worker");
  await migrate();
  await checkEndpoints();
  // One worker only. A second instance waits here instead of double-running agents.
  const guard = await pool.connect();
  // It asks again rather than queueing in the database, where the session of a killed waiter would stay in line.
  for (let told = false; !(await guard.query("SELECT pg_try_advisory_lock(704664) AS got")).rows[0].got; told = true) {
    if (!told) { console.log("another worker holds the lock, waiting for it"); life.waiting(); }
    await new Promise((r) => setTimeout(r, 2_000));
  }
  let llm = createLlm();
  if (llm && env.AI_TOTAL_CAP_MICRO !== undefined) {
    if (!env.AI_CAP_FILE) throw new Error("AI_TOTAL_CAP_MICRO needs AI_CAP_FILE, or a restart would forget what was spent");
    const { AiCap, capped } = await import("./aicap.js"), cap = new AiCap(env.AI_CAP_FILE, env.AI_TOTAL_CAP_MICRO);
    llm = capped(llm, cap, { turn: env.PYRA_MODEL, review: env.PYRA_REVIEW_MODEL });
    console.log(`AI ceiling $${(cap.cap / 1e6).toFixed(2)}, $${(cap.total() / 1e6).toFixed(4)} counted so far`);
  }
  if (env.TX_GAS_CAPS) console.log(`gas ceilings ${JSON.stringify(env.TX_GAS_CAPS)}`);
  console.log(`PYRA worker, ${network.chain.name}, runtime ${llm ? env.PYRA_MODEL : "offline: no ANTHROPIC_API_KEY"}, contracts ${contracts ? "configured" : "not deployed"}`);
  const stop = startWorker(llm);
  life.onStop(async () => { await stop(); guard.release(true); await pool.end(); });
  // The lock lives in this connection. Without it another worker may start, so this one must not go on.
  guard.on("end", () => void life.stop("lost the worker lock", 1));
  guard.on("error", () => void life.stop("lost the worker lock", 1));
  life.ready();
}
