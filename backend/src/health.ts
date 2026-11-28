import { formatEther } from "viem";
import { publicClient, signerAddress, type SignerName } from "./chain.js";
import { contracts, env, executionAllowed, network } from "./config.js";
import { one, q } from "./db.js";
import { dailyProblems } from "./daily.js";
import { why } from "./events.js";

/** What the worker writes about itself every ten seconds. */
export interface WorkerInfo { llm: boolean; model: string | null; loops?: Record<string, { ok: number; every: number; err?: string }>; index?: { block: number; head: number; at: number }; rpc?: { at: number; ms: number; chain: number; finalizedLag: number; limited: number; failed: number }; halt?: string | null; gas?: Record<string, string> }
export interface Problem { name: string; detail: string; severity: "P0" | "P1" | "P2" }

/** Everything that somebody should be woken for, from facts already written down. No model and no chain call, so it can be asked often. */
export async function problems(): Promise<Problem[]> {
  const out: Problem[] = [], add = (name: string, severity: Problem["severity"], detail: string) => out.push({ name, severity, detail });
  const hb = await one<{ at: string; info: WorkerInfo }>("SELECT at, info FROM heartbeats WHERE name = 'worker'");
  const age = hb ? Date.now() - new Date(hb.at).getTime() : null;
  if (age === null || age > 60_000) { add("worker", "P0", age === null ? "It has never run." : `Silent for ${Math.round(age / 1000)} seconds.`); return [...out, ...(await records())]; }
  const w = hb!.info;
  if (w.halt) add("index_halted", "P0", w.halt);
  for (const [name, l] of Object.entries(w.loops ?? {})) {
    const late = Date.now() - l.ok;
    if (late > Math.max(l.every * 6, 180_000)) add(`loop_${name}`, name === "index" || name === "send" || name === "watch" ? "P1" : "P2", `Has not finished for ${Math.round(late / 60_000)} minutes${l.err ? `: ${l.err}` : ""}.`);
  }
  if (contracts && w.index && Date.now() - w.index.at > 300_000) add("index_stale", "P1", "No block has been read for five minutes.");
  if (w.index && w.index.head - w.index.block > 20_000) add("index_behind", "P1", `${w.index.head - w.index.block} blocks behind.`);
  // The RPC, from the worker's once-a-minute probe. The loop_rpc problem above covers a probe that keeps failing.
  if (w.rpc) {
    if (w.rpc.chain !== network.chain.id) add("rpc_chain", "P0", `The RPC answers as chain ${w.rpc.chain}, not ${network.chain.id}.`);
    if (w.rpc.ms > 8_000) add("rpc_slow", "P2", `The RPC took ${(w.rpc.ms / 1000).toFixed(1)} seconds to answer.`);
    if (w.rpc.finalizedLag > 30_000) add("rpc_finality", "P1", `Finality is ${w.rpc.finalizedLag} blocks behind the head, so payouts wait.`);
    if (w.rpc.limited > 30) add("rpc_rate_limited", "P2", `The RPC refused ${w.rpc.limited} requests as too many in the last minute. They were retried.`);
  }
  for (const [name, wei] of Object.entries(w.gas ?? {})) if (BigInt(wei) < env.LOW_GAS_WEI) add(`gas_${name}`, "P1", `The ${name} key has ${formatEther(BigInt(wei))} ETH left for gas.`);
  return [...out, ...(await records())];
}
async function records(): Promise<Problem[]> {
  const out: Problem[] = [];
  const t = (await one<{ pending: number; queued: number; unmined: number }>(`SELECT count(*) FILTER (WHERE status = 'pending' AND COALESCE((meta->>'sent_at')::bigint / 1000.0, extract(epoch FROM updated_at)) < extract(epoch FROM now()) - 600)::int AS pending,
      count(*) FILTER (WHERE status = 'queued' AND created_at < now() - interval '15 minutes' AND NOT EXISTS (SELECT 1 FROM chain_txs p WHERE p.ref = chain_txs.after_ref AND p.status <> 'confirmed'))::int AS queued,
      count(*) FILTER (WHERE meta ? 'unmined' AND updated_at > now() - interval '1 day')::int AS unmined FROM chain_txs WHERE status IN ('pending','queued') OR meta ? 'unmined'`))!;
  if (t.pending) out.push({ name: "tx_stuck", severity: "P1", detail: `${t.pending} sent ${t.pending === 1 ? "transaction has" : "transactions have"} not been mined for ten minutes.` });
  if (t.queued && executionAllowed && !env.TX_GAS_CAPS) out.push({ name: "tx_waiting", severity: "P1", detail: `${t.queued} ${t.queued === 1 ? "transaction has" : "transactions have"} waited fifteen minutes to be sent.` });
  if (t.unmined) out.push({ name: "reorg", severity: "P1", detail: `${t.unmined} mined ${t.unmined === 1 ? "transaction was" : "transactions were"} dropped by the chain in the last day.` });
  const e = await one("SELECT chain_epoch_id FROM epochs WHERE (status = 'open' AND ends_at < now() - interval '1 hour') OR (status = 'proposed' AND finalizable_at < now() - interval '1 hour') LIMIT 1");
  if (e && env.SCORE_EPOCHS === "all" && contracts) out.push({ name: "epoch_late", severity: "P1", detail: `Prize epoch ${e.chain_epoch_id} is an hour past its time.` });
  out.push(...(await dailyProblems()));
  const b = await one<{ at: string; info: { ok?: boolean; error?: string } }>("SELECT at, info FROM heartbeats WHERE name = 'backup'");
  if (b && (b.info.ok === false || Date.now() - new Date(b.at).getTime() > 26 * 3_600_000)) out.push({ name: "backup", severity: "P1", detail: b.info.ok === false ? `The last backup failed: ${b.info.error ?? "unknown"}.` : "There has been no backup for 26 hours." });
  return out;
}

export async function gasLeft(): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  if (executionAllowed) for (const s of ["operator", "coordinator", "verifier"] as SignerName[]) { const a = signerAddress(s); if (a) out[s] = (await publicClient.getBalance({ address: a })).toString(); }
  return out;
}

const open = new Map<string, number>();
/** Says when a problem starts, again every six hours while it lasts, and when it is over. The worker cannot report its own death, so an outside monitor should also ask /api/health/deep. */
export async function alerts(post: (text: string) => Promise<void> = send): Promise<number> {
  const now = await problems();
  let n = 0;
  for (const p of now) if (Date.now() - (open.get(p.name) ?? 0) > 6 * 3_600_000) { open.set(p.name, Date.now()); n++; await post(`${p.severity} ${p.name}: ${p.detail}`); }
  for (const name of [...open.keys()]) if (!now.some((p) => p.name === name)) { open.delete(name); n++; await post(`over: ${name}`); }
  return n;
}
async function send(text: string) {
  console.error(`[alert] ${text}`);
  if (!env.ALERT_WEBHOOK_URL) return;
  const line = `PYRA ${network.chain.name}: ${text}`;
  await fetch(env.ALERT_WEBHOOK_URL, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: line, content: line }), signal: AbortSignal.timeout(8000) }).catch((e) => console.error("[alert] could not be posted:", why(e)));
}
/** Old rows that nothing reads any more. Money, work and verdicts are kept for ever. */
export async function tidy(): Promise<void> {
  await q("DELETE FROM webhook_deliveries WHERE status <> 'queued' AND created_at < now() - interval '30 days'");
  await q("DELETE FROM events WHERE id IN (SELECT id FROM events WHERE type IN ('agent.activity','run.step','tx.queued','tx.pending') AND created_at < now() - interval '60 days' ORDER BY id LIMIT 20000)");
  // Expired and removed guest profiles. Claimed ones stay: they point at a real agent now.
  await q("DELETE FROM guest_agents WHERE status <> 'claimed' AND (expires_at < now() OR status = 'removed')");
}
