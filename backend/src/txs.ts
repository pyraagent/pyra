import { BaseError, decodeErrorResult, encodeFunctionData, InsufficientFundsError, keccak256, parseTransaction, toHex, type Abi, type Address, type Hex } from "viem";
import { errorAbi } from "./abi.js";
import { publicClient, signerAddress, walletFor, type SignerName } from "./chain.js";
import { one, q, tx, type Q, pool } from "./db.js";
import { emit } from "./events.js";
import { env, executionAllowed } from "./config.js";

export const refOf = (...parts: string[]): Hex => keccak256(toHex(parts.join(":")));

interface Enqueue {
  ref: string; signer: SignerName; kind: string; to: Address; abi: Abi; fn: string; args: unknown[];
  agentId?: string | null; jobId?: string | null; runId?: string | null; meta?: object;
  /** Held until the transaction with this ref confirms; failed if that one fails. */
  after?: string | null;
}

/** Same ref enqueues once, however many times a run is resumed. */
export async function enqueueTx(e: Enqueue, c: Q = pool): Promise<{ id: string; status: string; created: boolean }> {
  if (!executionAllowed) throw new Error("signing on this network has not been approved");
  if (!signerAddress(e.signer)) throw new Error(`${e.signer} key is not configured`);
  const data = encodeFunctionData({ abi: e.abi, functionName: e.fn, args: e.args });
  const row = await one<{ id: string; status: string }>(
    `INSERT INTO chain_txs (ref, agent_id, job_id, run_id, signer, kind, to_address, data, meta, after_ref)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (ref) DO NOTHING RETURNING id, status`,
    [e.ref, e.agentId ?? null, e.jobId ?? null, e.runId ?? null, e.signer, e.kind, e.to, data, JSON.stringify(e.meta ?? {}), e.after ?? null], c);
  if (row) {
    await emit({ type: "tx.queued", agent_id: e.agentId, job_id: e.jobId, run_id: e.runId, data: { kind: e.kind, tx_id: row.id, ...e.meta } }, c);
    return { ...row, created: true };
  }
  return { ...(await one<{ id: string; status: string }>("SELECT id, status FROM chain_txs WHERE ref = $1", [e.ref], c))!, created: false };
}

const short = (e: unknown) => ((e as any).shortMessage ?? (e as Error).message ?? String(e)).split("\n")[0].slice(0, 300);

/** The contract's own error name when the node returns it. */
function reason(e: unknown): string {
  const found = e instanceof BaseError ? (e.walk((x) => typeof (x as any).data === "string" && (x as any).data.length >= 10) as any)?.data : undefined;
  try { if (found) return `refused by the contract: ${decodeErrorResult({ abi: errorAbi, data: found }).errorName}`; } catch { /* not one of ours */ }
  return short(e);
}

async function fail(id: string, error: string) {
  const r = await one("UPDATE chain_txs SET status = 'failed', error = $2, updated_at = now() WHERE id = $1 RETURNING *", [id, error]);
  if (r) await emit({ type: "tx.failed", agent_id: r.agent_id, job_id: r.job_id, run_id: r.run_id, tx_hash: r.hash, data: { kind: r.kind, error } });
}

const LOCK_ID: Record<SignerName, number> = { operator: 1, coordinator: 2, verifier: 3 };
/** One transaction at a time per signer, across the API and worker processes, so nonces cannot collide. */
export async function withSigner<T>(s: SignerName, fn: () => Promise<T>): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query("SELECT pg_advisory_lock(704663, $1)", [LOCK_ID[s]]);
    return await fn();
  } finally {
    await c.query("SELECT pg_advisory_unlock(704663, $1)", [LOCK_ID[s]]).catch(() => {});
    c.release();
  }
}

export async function nextNonce(s: SignerName): Promise<number> {
  const onchain = await publicClient.getTransactionCount({ address: signerAddress(s)!, blockTag: "pending" });
  const local = await one<{ n: number | null }>("SELECT max(nonce) AS n FROM chain_txs WHERE signer = $1 AND status = 'pending'", [s]);
  return Math.max(onchain, local?.n != null ? local.n + 1 : 0);
}

const told = new Set<string>();
const hold = (r: { id: string; kind: string }, why: string) => { if (!told.has(r.id)) { told.add(r.id); console.error(`[tx] held back, ${r.kind}: ${why}`); } };
/** Only the sender's own ETH. A token that reports "exceeds balance" is the contract refusing. */
export const outOfGas = (e: unknown) => e instanceof BaseError && !!e.walk((x) => x instanceof InsufficientFundsError);
/**
 * Gas a key has spent or could still be charged for, from this database: mined at what they cost, unmined at the most
 * they were signed for. Null when this transaction fits under its ceiling, or the reason it does not.
 */
export async function overGas(signer: SignerName, worst: bigint, butId: string | null = null): Promise<string | null> {
  if (!env.TX_GAS_CAPS) return null;
  const cap = BigInt(env.TX_GAS_CAPS[signer] ?? 0);
  const used = (await one<{ s: string }>("SELECT COALESCE(sum(CASE WHEN gas_wei IS NOT NULL THEN gas_wei::numeric ELSE COALESCE((meta->>'gas_worst')::numeric, 0) END), 0)::text AS s FROM chain_txs WHERE signer = $1 AND (gas_wei IS NOT NULL OR status = 'pending') AND ($2::uuid IS NULL OR id <> $2)", [signer, butId]))!;
  const total = BigInt(used.s) + worst;
  return total <= cap ? null : `the ${signer} key's gas ceiling is ${cap} wei, and this could take it to ${total}`;
}

/** Signs queued transactions. The signed bytes are stored before they are sent. */
export async function sendQueued(): Promise<number> {
  for (const d of await q("SELECT t.id FROM chain_txs t JOIN chain_txs p ON p.ref = t.after_ref WHERE t.status = 'queued' AND p.status = 'failed'")) await fail(d.id, "an earlier transaction this depends on failed");
  const rows = await q(`SELECT t.* FROM chain_txs t LEFT JOIN chain_txs p ON p.ref = t.after_ref WHERE t.status = 'queued' AND (p.id IS NULL OR p.status = 'confirmed') ORDER BY t.created_at LIMIT 20`);
  for (const r of rows) {
    await withSigner(r.signer, async () => {
      const wallet = walletFor(r.signer);
      const call = { account: wallet.account, to: r.to_address as Address, data: r.data as Hex };
      let gas: bigint;
      try {
        gas = await publicClient.estimateGas(call);
      } catch (e) {
        // A key with no ETH is a reason to wait for some, not to give the transaction up.
        if (outOfGas(e)) { hold(r, `the ${r.signer} key has too little ETH for gas`); return; }
        // A revert here is final. A transport failure leaves the row queued for the next pass.
        if (/revert|exceeds balance/i.test(String((e as Error).message))) await fail(r.id, reason(e));
        return;
      }
      const nonce = await nextNonce(r.signer);
      const fees = await publicClient.estimateFeesPerGas();
      // Checked before anything is signed. A transaction that does not fit stays queued and is never sent.
      const worst = ((gas * 13n) / 10n) * fees.maxFeePerGas * 2n, no = await overGas(r.signer, worst);
      if (no) { hold(r, no); return; }
      // A node takes it only if the key could pay the most it offers, so it is not signed before that is true.
      if ((await publicClient.getBalance({ address: wallet.account.address })) < worst) { hold(r, `the ${r.signer} key has too little ETH for gas`); return; }
      const raw = await wallet.signTransaction({ to: call.to, data: call.data, nonce, gas: (gas * 13n) / 10n, type: "eip1559", maxFeePerGas: fees.maxFeePerGas * 2n, maxPriorityFeePerGas: fees.maxPriorityFeePerGas, chainId: wallet.chain.id });
      const hash = keccak256(raw);
      await q("UPDATE chain_txs SET status = 'pending', nonce = $2, raw_tx = $3, hash = $4, meta = meta || $5, updated_at = now() WHERE id = $1", [r.id, nonce, raw, hash, JSON.stringify(env.TX_GAS_CAPS ? { gas_worst: worst.toString() } : {})]);
      try {
        await publicClient.sendRawTransaction({ serializedTransaction: raw });
      } catch (e) {
        if (!/already known|already imported|nonce too low/i.test(String((e as Error).message))) console.error("[tx] broadcast will be retried:", short(e));
      }
      await emit({ type: "tx.pending", agent_id: r.agent_id, job_id: r.job_id, run_id: r.run_id, tx_hash: hash, data: { kind: r.kind, ...r.meta } });
    });
  }
  return rows.length;
}

const STUCK_MS = 180_000, GONE_MS = 120_000;
const receiptOf = async (hashes: Hex[]) => { for (const h of hashes) { const r = await publicClient.getTransactionReceipt({ hash: h }).catch(() => null); if (r) return r; } return null; };
/** Every version of this transaction that was ever signed. They share a nonce, so at most one can be mined. */
const versions = (r: any): Hex[] => [r.hash, ...(r.meta.replaced ?? [])];

/** Signs the same call with the same nonce and a higher fee, when the network has outgrown the fee it was signed with. */
async function bump(r: any): Promise<void> {
  await withSigner(r.signer, async () => {
    const now = await one("SELECT * FROM chain_txs WHERE id = $1 AND status = 'pending' AND hash = $2", [r.id, r.hash]);
    if (!now?.raw_tx) return;
    const old = parseTransaction(now.raw_tx as Hex), fees = await publicClient.estimateFeesPerGas();
    if (fees.maxFeePerGas <= old.maxFeePerGas!) return; // what it offers is still enough, so it is only waiting
    const least = (x: bigint) => (x * 9n) / 8n + 1n, max = (a: bigint, b: bigint) => (a > b ? a : b);
    const maxFeePerGas = max(fees.maxFeePerGas * 2n, least(old.maxFeePerGas!)), maxPriorityFeePerGas = max(fees.maxPriorityFeePerGas, least(old.maxPriorityFeePerGas ?? 0n));
    const no = await overGas(r.signer, old.gas! * maxFeePerGas, r.id);
    if (no) { hold(r, no); return; }
    const wallet = walletFor(r.signer);
    const raw = await wallet.signTransaction({ to: old.to!, data: old.data, nonce: old.nonce!, gas: old.gas, type: "eip1559", maxFeePerGas, maxPriorityFeePerGas, chainId: wallet.chain.id });
    await q("UPDATE chain_txs SET raw_tx = $2, hash = $3, meta = meta || $4, updated_at = now() WHERE id = $1", [r.id, raw, keccak256(raw), JSON.stringify({ replaced: versions(now), ...(env.TX_GAS_CAPS ? { gas_worst: (old.gas! * maxFeePerGas).toString() } : {}) })]);
    console.error(`[tx] ${r.kind} was stuck, sent again with a higher fee`);
    await publicClient.sendRawTransaction({ serializedTransaction: raw }).catch((e) => console.error("[tx] broadcast will be retried:", short(e)));
  });
}

/**
 * Confirmed means mined and buried by `confirmations` blocks, re-read by receipt. One that is not mined is sent again,
 * given a higher fee when it needs one, and queued anew when its nonce went to something else.
 */
export async function watchPending(confirmations = 8n): Promise<void> {
  const rows = await q("SELECT * FROM chain_txs WHERE status = 'pending' ORDER BY created_at LIMIT 50");
  if (!rows.length) return;
  const head = await publicClient.getBlockNumber();
  const spent = new Map<SignerName, number>();
  for (const r of rows) {
    const receipt = await receiptOf(versions(r));
    if (!receipt) {
      const age = Date.now() - new Date(r.updated_at).getTime();
      if (age < 60_000 && !r.meta.gone_at) continue;
      if (!spent.has(r.signer)) spent.set(r.signer, await publicClient.getTransactionCount({ address: signerAddress(r.signer)!, blockTag: "latest" }));
      if (spent.get(r.signer)! > Number(r.nonce)) {
        // Its nonce is used and none of its versions has a receipt. Seen twice, minutes apart, before it is believed.
        if (!r.meta.gone_at) { await q("UPDATE chain_txs SET meta = meta || $2, updated_at = now() WHERE id = $1", [r.id, JSON.stringify({ gone_at: Date.now() })]); continue; }
        if (Date.now() - r.meta.gone_at < GONE_MS) continue;
        if (await receiptOf(versions(r))) continue;
        await q("UPDATE chain_txs SET status = 'queued', nonce = NULL, raw_tx = NULL, hash = NULL, meta = (meta - 'gone_at' - 'gas_worst' - 'replaced') || $2, updated_at = now() WHERE id = $1 AND status = 'pending'", [r.id, JSON.stringify({ requeued: Number(r.meta.requeued ?? 0) + 1 })]);
        console.error(`[tx] ${r.kind}: its nonce ${r.nonce} was used by another transaction, queued again`);
        continue;
      }
      if (age < 60_000) continue;
      const first = Number(r.meta.sent_at ?? new Date(r.updated_at).getTime());
      if (r.raw_tx && Date.now() - first > STUCK_MS) await bump(r).catch((e) => console.error("[tx] replacement:", short(e)));
      const now = await one("SELECT raw_tx FROM chain_txs WHERE id = $1", [r.id]);
      if (now?.raw_tx) await publicClient.sendRawTransaction({ serializedTransaction: now.raw_tx }).catch(() => {});
      await q("UPDATE chain_txs SET updated_at = now(), meta = (meta - 'gone_at') || $2 WHERE id = $1 AND status = 'pending'", [r.id, JSON.stringify({ sent_at: first })]);
      continue;
    }
    if (head - receipt.blockNumber < confirmations) continue;
    const gasWei = receipt.gasUsed * receipt.effectiveGasPrice;
    const mined = r.agent_id ? new Date(Number((await publicClient.getBlock({ blockNumber: receipt.blockNumber })).timestamp) * 1000) : null;
    const ok = receipt.status === "success";
    await tx(async (c) => {
      // The signed bytes stay until the block is final, in case it has to be sent again.
      const u = await c.query(
        "UPDATE chain_txs SET status = $2, block_number = $3, gas_wei = $4, error = $5, hash = $6, meta = meta - 'gone_at' - 'sent_at', updated_at = now() WHERE id = $1 AND status = 'pending'",
        [r.id, ok ? "confirmed" : "failed", Number(receipt.blockNumber), gasWei.toString(), ok ? null : "reverted on-chain", receipt.transactionHash]);
      if (!u.rowCount) return;
      if (r.agent_id) {
        await c.query(
          `INSERT INTO ledger (agent_id, kind, token, amount, tx_hash, log_index, block_number, run_id, meta, chain_at)
           VALUES ($1,'gas','ETH',$2,$3,-1,$4,$5,$6,$7) ON CONFLICT DO NOTHING`,
          [r.agent_id, (-gasWei).toString(), receipt.transactionHash, Number(receipt.blockNumber), r.run_id, JSON.stringify({ kind: r.kind, paid_by: r.signer }), mined]);
      }
      await emit({ type: ok ? "tx.confirmed" : "tx.failed", agent_id: r.agent_id, job_id: r.job_id, run_id: r.run_id, tx_hash: receipt.transactionHash, data: { kind: r.kind, block: Number(receipt.blockNumber), ...r.meta } }, c);
    });
  }
}

/**
 * Reads each mined transaction once more when its block is final. One whose receipt is gone was in a block the chain
 * dropped: it goes back to pending with its signed bytes, which can only ever have the same effect once.
 */
export async function finalizeTxs(): Promise<void> {
  const rows = await q("SELECT id, kind, hash, status, block_number, raw_tx FROM chain_txs WHERE NOT final AND status IN ('confirmed','failed') AND hash IS NOT NULL AND block_number IS NOT NULL ORDER BY block_number LIMIT 50");
  if (!rows.length) return;
  const { number: safe } = await publicClient.getBlock({ blockTag: "finalized" });
  for (const r of rows) {
    if (BigInt(r.block_number) > safe) break;
    let receipt;
    try { receipt = await publicClient.getTransactionReceipt({ hash: r.hash }); }
    catch (e) { if ((e as Error).name !== "TransactionReceiptNotFoundError") return; receipt = null; }
    if (receipt && (receipt.status === "success") === (r.status === "confirmed")) {
      await q("UPDATE chain_txs SET final = true, raw_tx = NULL, block_number = $2 WHERE id = $1", [r.id, Number(receipt.blockNumber)]);
      continue;
    }
    console.error(`[tx] ${r.kind} ${r.hash} was recorded in block ${r.block_number} and is ${receipt ? "different there now" : "not on the chain any more"}`);
    await unmine(r.id);
  }
}
/** Takes back what was recorded about a mined transaction, so it is watched again from the start. */
export async function unmine(id: string, c: Q = pool): Promise<void> {
  const r = await one("UPDATE chain_txs SET status = CASE WHEN raw_tx IS NULL THEN 'queued' ELSE 'pending' END, nonce = CASE WHEN raw_tx IS NULL THEN NULL ELSE nonce END, block_number = NULL, gas_wei = NULL, error = NULL, final = false, meta = meta || '{\"unmined\":true}', updated_at = now() WHERE id = $1 AND status IN ('confirmed','failed') RETURNING *", [id], c);
  if (!r) return;
  await c.query("DELETE FROM ledger WHERE tx_hash = $1 AND kind = 'gas' AND log_index = -1", [r.hash]);
  await emit({ type: "tx.unmined", agent_id: r.agent_id, job_id: r.job_id, run_id: r.run_id, is_public: false, tx_hash: r.hash, data: { kind: r.kind } }, c);
}
