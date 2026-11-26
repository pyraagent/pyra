import { decodeEventLog, getAddress, type Address, type Hex, type Log } from "viem";
import { erc20Abi, escrowAbi, factoryAbi, prizeAbi, vaultAbi } from "./abi.js";
import { publicClient, reader, type Reader } from "./chain.js";
import { contracts, daily, env, NATIVE, USDG } from "./config.js";
import { dailyTouched, onDailyLog, readDays, resyncDaily, type DayState } from "./daily.js";
import { one, q, tx, type Q } from "./db.js";
import { emit } from "./events.js";
import { unmine } from "./txs.js";

const CONFIRMATIONS = 8n;
const SPAN = 4_000n;

/** uuid <-> bytes32, so a vault names its agent without a lookup table. */
export const agentIdToBytes32 = (uuid: string): Hex => `0x${uuid.replaceAll("-", "").padStart(64, "0")}`;
export const bytes32ToAgentId = (b: Hex): string | null => {
  const h = b.slice(2);
  if (!/^0{32}/.test(h)) return null;
  const x = h.slice(32);
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
};

const lc = (a: string) => a.toLowerCase();
type Agent = { id: string; name: string; vault_address: string };
const isAi = (payee: string) => !!env.AI_BILLING_TREASURY && lc(payee) === lc(env.AI_BILLING_TREASURY);

/** Puts the block's own time on each log, so a record does not depend on when it was read. */
async function stamp(r: Reader | typeof publicClient, logs: Log[]): Promise<void> {
  const times = new Map<bigint, Promise<Date>>();
  const at = (n: bigint) => { if (!times.has(n)) times.set(n, (r as Reader).getBlock({ blockNumber: n }).then((b) => new Date(Number(b.timestamp) * 1000))); return times.get(n)!; };
  await Promise.all(logs.map(async (l) => { (l as any).at = await at(l.blockNumber!); }));
}
export async function ledger(c: Q, agentId: string, kind: string, token: string, amount: bigint, l: Log, meta: object = {}) {
  return (await c.query(
    `INSERT INTO ledger (agent_id, kind, token, amount, tx_hash, log_index, block_number, meta, chain_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT DO NOTHING`,
    [agentId, kind, token, amount.toString(), l.transactionHash, l.logIndex, Number(l.blockNumber), JSON.stringify(meta), (l as any).at ?? null])).rowCount === 1;
}

async function onVaultCreated(c: Q, l: Log) {
  const { args } = decodeEventLog({ abi: factoryAbi, data: l.data, topics: l.topics, eventName: "VaultCreated" });
  const id = bytes32ToAgentId(args.agentId);
  if (!id) return;
  // Anyone can call the factory with any agentId, so the creator must be a wallet Privy links to the agent's owner.
  const a = await one<{ id: string; name: string }>(
    `UPDATE agents SET vault_address = $2 WHERE id = $1 AND vault_address IS NULL AND status <> 'retired'
      AND EXISTS (SELECT 1 FROM user_wallets w WHERE w.user_id = agents.owner_user_id AND w.address = $3) RETURNING id, name`,
    [id, lc(args.vault), lc(args.owner)], c);
  if (a) await emit({ type: "vault.created", agent_id: a.id, tx_hash: l.transactionHash, data: { vault: args.vault } }, c);
}

async function onVaultLog(c: Q, l: Log, a: Agent) {
  let e;
  try { e = decodeEventLog({ abi: vaultAbi, data: l.data, topics: l.topics }); } catch { return; }
  const h = l.transactionHash!;
  switch (e.eventName) {
    case "Deposited":
      if (await ledger(c, a.id, "deposit", "USDG", e.args.amount, l, { from: e.args.from })) {
        await c.query(
          `UPDATE funding_authorizations SET status = 'confirmed', tx_hash = $3 WHERE id = (SELECT id FROM funding_authorizations WHERE agent_id = $1 AND amount_micro = $2 AND status = 'authorized' AND wallet = $4 ORDER BY created_at LIMIT 1)`,
          [a.id, Number(e.args.amount), h, lc(e.args.from)]);
        await emit({ type: "vault.deposit", agent_id: a.id, tx_hash: h, data: { amount_micro: Number(e.args.amount) } }, c);
      }
      return;
    case "Withdrawn":
      if (await ledger(c, a.id, "withdraw", lc(e.args.token) === lc(USDG) ? "USDG" : e.args.token === NATIVE ? "ETH" : e.args.token, -e.args.amount, l, { to: e.args.to }))
        await emit({ type: "vault.withdraw", agent_id: a.id, tx_hash: h, data: { amount: e.args.amount.toString() } }, c);
      return;
    case "Paid":
      if (await ledger(c, a.id, "pay", "USDG", -e.args.amount, l, { payee: e.args.payee, ref: e.args.ref, ...(isAi(e.args.payee) ? { source: "ai" } : {}) }))
        await emit({ type: "vault.paid", agent_id: a.id, tx_hash: h, data: { amount_micro: Number(e.args.amount), payee: e.args.payee, ...(isAi(e.args.payee) ? { ai: true } : {}) } }, c);
      return;
    case "Swapped": {
      const buy = lc(e.args.tokenIn) === lc(USDG);
      const meta = { side: buy ? "buy" : "sell", usdg: (buy ? e.args.amountIn : e.args.amountOut).toString(), eth: (buy ? e.args.amountOut : e.args.amountIn).toString() };
      await ledger(c, a.id, "swap_in", buy ? "USDG" : "ETH", -e.args.amountIn, l, meta);
      if (await ledger(c, a.id, "swap_out", buy ? "ETH" : "USDG", e.args.amountOut, l, meta)) await emit({ type: "vault.swapped", agent_id: a.id, tx_hash: h, data: meta }, c);
      return;
    }
    case "JobFunded":
      await ledger(c, a.id, "job_funding", "USDG", -e.args.amount, l, { chain_job_id: e.args.jobId });
      return;
    case "PermissionGranted":
      await emit({ type: "vault.permission", agent_id: a.id, tx_hash: h, data: { operator: e.args.operator, expires_at: Number(e.args.expiresAt), live: true } }, c);
      return;
    case "PermissionRevoked":
      await emit({ type: "vault.permission", agent_id: a.id, tx_hash: h, data: { live: false } }, c);
      return;
    case "Retired":
      await c.query("UPDATE agents SET status = 'retired' WHERE id = $1", [a.id]);
      await emit({ type: "agent.retired", agent_id: a.id, tx_hash: h }, c);
  }
}

async function onEscrowLog(c: Q, l: Log, byVault: Map<string, Agent>) {
  let e;
  try { e = decodeEventLog({ abi: escrowAbi, data: l.data, topics: l.topics }); } catch { return; }
  const h = l.transactionHash!;
  if (e.eventName === "JobCreated") {
    const a = e.args;
    // A job opens only if the escrowed terms are exactly the ones published.
    const j = await one(
      `UPDATE jobs SET chain_job_id = $1, status = 'open', deadline = to_timestamp($5), review_seconds = $6
        WHERE status = 'awaiting_funding' AND chain_job_id = $1 AND reward_micro = $2 AND spec_hash = $3 AND lower(client_address) = $4 RETURNING id, title`,
      [a.jobId, Number(a.amount), a.specHash, lc(a.client), Number(a.deadline), a.reviewPeriod], c);
    if (j) await emit({ type: "job.funded", job_id: j.id, tx_hash: h, data: { title: j.title, amount_micro: Number(a.amount) } }, c);
    return;
  }
  const id = "jobId" in e.args ? e.args.jobId : undefined;
  if (!id) return;
  const j = await one("SELECT * FROM jobs WHERE chain_job_id = $1 FOR UPDATE", [id], c);
  if (!j) return;
  const worker = j.assigned_agent_id as string | null;
  const set = (status: string, done = false) => c.query("UPDATE jobs SET status = $2, completed_at = CASE WHEN $3 THEN now() ELSE completed_at END WHERE id = $1", [j.id, status, done]);
  switch (e.eventName) {
    case "JobReleased": {
      await set("released", true);
      await c.query("UPDATE jobs SET settled_at = $2 WHERE id = $1", [j.id, (l as any).at ?? null]);
      const w = byVault.get(lc(e.args.worker));
      if (w) await ledger(c, w.id, "income", "USDG", e.args.amount, l, { source: "job", job_id: j.id, client_user_id: j.client_user_id, client_agent_id: j.client_agent_id });
      await emit({ type: "job.released", agent_id: worker, job_id: j.id, tx_hash: h, data: { title: j.title, amount_micro: Number(e.args.amount) } }, c);
      return;
    }
    case "JobRefunded": {
      await set("refunded");
      const v = byVault.get(lc(e.args.client));
      if (v) await ledger(c, v.id, "job_refund", "USDG", e.args.amount, l, { job_id: j.id });
      await emit({ type: "job.refunded", agent_id: worker, job_id: j.id, tx_hash: h, data: { title: j.title, amount_micro: Number(e.args.amount) } }, c);
      return;
    }
    case "JobDisputed":
      await set("disputed");
      await emit({ type: "job.disputed", agent_id: worker, job_id: j.id, tx_hash: h, data: { title: j.title } }, c);
      return;
    case "JobResolved": {
      await set("resolved", true);
      if (worker && e.args.workerAmount > 0n) await ledger(c, worker, "income", "USDG", e.args.workerAmount, l, { source: "job", job_id: j.id, disputed: true });
      const v = byVault.get(lc(j.client_address ?? ""));
      if (v && e.args.clientAmount > 0n) await ledger(c, v.id, "job_refund", "USDG", e.args.clientAmount, l, { job_id: j.id });
      await emit({ type: "job.resolved", agent_id: worker, job_id: j.id, tx_hash: h, data: { title: j.title, worker_micro: Number(e.args.workerAmount) } }, c);
      return;
    }
    default:
      await emit({ type: `escrow.${e.eventName.replace("Job", "").toLowerCase()}`, agent_id: worker, job_id: j.id, tx_hash: h, data: { title: j.title } }, c);
  }
}

/** Reads what the daily contract did before this server was told about it. Once, and before anything new of it is read. */
export async function catchUpDaily(): Promise<void> {
  if (!daily) return;
  const name = `daily:${lc(daily.address)}`;
  if (await one("SELECT 1 FROM cursors WHERE name = $1", [name])) return;
  const cur = await one<{ block: number }>("SELECT block FROM cursors WHERE name = 'chain'"), end = cur ? BigInt(cur.block) : 0n, logs: Log[] = [];
  for (let s = daily.startBlock; s <= end; s += SPAN) logs.push(...(await publicClient.getLogs({ address: daily.address, fromBlock: s, toBlock: s + SPAN - 1n > end ? end : s + SPAN - 1n })));
  await stamp(publicClient, logs);
  const states = await readDays(publicClient, dailyTouched(logs));
  await tx(async (c) => {
    const now = (await c.query("SELECT block FROM cursors WHERE name = 'chain' FOR UPDATE")).rows[0];
    if (BigInt(now?.block ?? 0) !== end) throw new Error("the index moved while daily history was read, reading again");
    const byVault = await loadVaults(c);
    for (const l of logs) await onDailyLog(c, l, byVault);
    await resyncDaily(c, states);
    await c.query("INSERT INTO cursors (name, block) VALUES ($1, $2) ON CONFLICT DO NOTHING", [name, Number(end)]);
  });
}

async function onPrizeLog(c: Q, l: Log, byVault: Map<string, Agent>, pools: Map<number, bigint>) {
  let e;
  try { e = decodeEventLog({ abi: prizeAbi, data: l.data, topics: l.topics }); } catch { return; }
  const h = l.transactionHash!;
  const id = Number(e.args.epochId);
  switch (e.eventName) {
    case "EpochCreated":
      await c.query(
        `INSERT INTO epochs (chain_epoch_id, starts_at, ends_at, rules_hash, pool_micro) VALUES ($1, to_timestamp($2), to_timestamp($3), $4, $5) ON CONFLICT (chain_epoch_id) DO NOTHING`,
        [id, Number(e.args.start), Number(e.args.end), e.args.rulesHash, Number(e.args.rolledIn)]);
      break;
    case "EpochFunded": {
      // Read from the pool rather than added up, so a block that is read twice cannot count a sponsor twice.
      const held = pools.get(id);
      await c.query("UPDATE epochs SET pool_micro = COALESCE($2, pool_micro + $3) WHERE chain_epoch_id = $1", [id, held === undefined ? null : Number(held), Number(e.args.amount)]);
      break;
    }
    case "ResultProposed": await c.query("UPDATE epochs SET status = 'proposed', score_root = $2, finalizable_at = to_timestamp($3), winners = $4 WHERE chain_epoch_id = $1", [id, e.args.scoreRoot, Number(e.args.finalizableAt), JSON.stringify(e.args.winners.map(lc))]); break;
    case "ResultFlagged": await c.query("UPDATE epochs SET flagged = true, finalizable_at = to_timestamp($2) WHERE chain_epoch_id = $1", [id, Number(e.args.finalizableAt)]); break;
    case "ResultRejected": await c.query("UPDATE epochs SET status = 'open', flagged = false, standings = NULL, winners = NULL WHERE chain_epoch_id = $1", [id]); break;
    case "EpochFinalized": await c.query("UPDATE epochs SET status = 'finalized' WHERE chain_epoch_id = $1", [id]); break;
    case "EpochCancelled": await c.query("UPDATE epochs SET status = 'cancelled' WHERE chain_epoch_id = $1", [id]); break;
    case "PrizeClaimed": {
      await c.query("UPDATE epochs SET claims = claims || $2 WHERE chain_epoch_id = $1", [id, JSON.stringify({ [e.args.rank]: { vault: lc(e.args.vault), amount_micro: Number(e.args.amount), tx: h } })]);
      const v = byVault.get(lc(e.args.vault));
      if (v) await ledger(c, v.id, "prize", "USDG", e.args.amount, l, { epoch: id, rank: e.args.rank + 1 });
      await emit({ type: "epoch.prizeclaimed", agent_id: v?.id, tx_hash: h, data: { epoch: id, rank: e.args.rank + 1, amount_micro: Number(e.args.amount) } }, c);
      return;
    }
  }
  await emit({ type: `epoch.${e.eventName.toLowerCase()}`, tx_hash: h, data: { epoch: id } }, c);
}

const loadVaults = async (c?: Q) => new Map((await q<Agent>("SELECT id, name, vault_address FROM agents WHERE vault_address IS NOT NULL", [], c)).map((a) => [a.vault_address, a]));

/** Blocks of one vault's own history, read again for a vault that was passed over. Ledger rows are unique per log, so nothing can be counted twice. */
async function backfill(c: Q, a: Agent, from: bigint, to: bigint) {
  const vault = getAddress(a.vault_address), byVault = await loadVaults(c);
  for (let s = from; s <= to; s += SPAN) {
    const range = { fromBlock: s, toBlock: s + SPAN - 1n > to ? to : s + SPAN - 1n } as const;
    const logs = await publicClient.getLogs({ address: vault, ...range });
    await stamp(publicClient, logs);
    for (const l of logs) await onVaultLog(c, l, a);
    const inbound = (await publicClient.getLogs({ address: USDG, event: erc20Abi.find((x) => x.type === "event")!, args: { to: vault }, ...range })) as any[];
    await stamp(publicClient, inbound);
    for (const l of inbound) {
      const from = lc(l.args.from);
      if (logs.some((x) => x.transactionHash === l.transactionHash) || from === lc(contracts!.escrow) || from === lc(contracts!.prizePool) || (daily && from === lc(daily.address))) continue;
      const payer = byVault.get(from);
      const meta = payer ? { source: "agent", from_agent: payer.id } : { source: "transfer", from: l.args.from };
      await ledger(c, a.id, payer ? "income" : "deposit", "USDG", l.args.value, l, meta);
    }
  }
}

/**
 * Takes in a vault the factory already made for this agent from one of its owner's wallets.
 * The wallets come from Privy and the vault from the factory, so nobody can attach somebody else's.
 */
export async function adoptVault(agentId: string, wallets: string[]): Promise<string | null> {
  if (!contracts) return null;
  const id = agentIdToBytes32(agentId);
  for (const w of wallets) {
    const vault = await publicClient.readContract({ address: contracts.factory, abi: factoryAbi, functionName: "predict", args: [getAddress(w), id] });
    if (!(await publicClient.readContract({ address: contracts.factory, abi: factoryAbi, functionName: "isVault", args: [vault] }))) continue;
    const [made] = await publicClient.getLogs({ address: contracts.factory, event: factoryAbi.find((x) => x.type === "event")!, args: { owner: getAddress(w), agentId: id } as any, fromBlock: contracts.startBlock });
    if (!made) continue;
    return tx(async (c) => {
      // Held, so the indexer cannot move past these blocks while they are read again.
      const cur = (await c.query("SELECT block FROM cursors WHERE name = 'chain' FOR UPDATE")).rows[0];
      if (!cur || BigInt(cur.block) < made.blockNumber!) return null; // the indexer will meet it by itself
      await onVaultCreated(c, made as Log);
      const a = (await c.query("SELECT id, name, vault_address FROM agents WHERE id = $1 AND vault_address = $2", [agentId, lc(vault)])).rows[0] as Agent | undefined;
      if (!a) return null;
      await backfill(c, a, made.blockNumber!, BigInt(cur.block));
      return a.vault_address;
    });
  }
  return null;
}

/** Set when the index cannot go on by itself. Shown by the health check and posted as an alert. */
export let indexHalt: string | null = null;
const KEEP = 400;

const EPOCH_STATUS = ["none", "open", "proposed", "finalized", "cancelled"] as const;
/** Job states that only a mined transaction can have caused, by the escrow's own status number. Others follow from pending transactions, which are sent again. */
const JOB_STATUS: Record<number, string> = { 0: "awaiting_funding", 1: "open", 2: "claimed", 3: "review", 4: "disputed", 5: "released", 6: "refunded", 7: "resolved" };
const FROM_CHAIN = ["open", "disputed", "released", "refunded", "resolved"];

/**
 * The chain dropped blocks that were already read. Everything that came only from them is taken back, and what the
 * contracts hold now is copied over what was recorded, then the blocks are read again.
 */
async function rewind(c: Reader): Promise<void> {
  const marks = await q<{ number: number; hash: string }>("SELECT number, hash FROM chain_blocks ORDER BY number DESC");
  let good: number | null = null;
  for (const m of marks) {
    const b = await c.getBlock({ blockNumber: BigInt(m.number) }).catch(() => null);
    if (b?.hash === m.hash) { good = m.number; break; }
  }
  if (good === null) { indexHalt = "the chain was reorganized further back than the kept history, so the index stopped. Restore a backup or index again from the start block."; throw new Error(indexHalt); }
  const to = good;
  const jobs = await q("SELECT id, chain_job_id, status FROM jobs WHERE chain_job_id IS NOT NULL AND id IN (SELECT job_id FROM events WHERE job_id IS NOT NULL AND created_at > now() - interval '2 days')");
  const epochs = await q("SELECT id, chain_epoch_id FROM epochs WHERE chain_epoch_id IS NOT NULL ORDER BY id DESC LIMIT 5");
  const days = daily ? (await q<{ day: number }>("SELECT day FROM daily_days WHERE pool_micro > 0 ORDER BY day DESC LIMIT 12")).map((x) => x.day) : [], dayNow = await readDays(c, days);
  const jobNow = await Promise.all(jobs.map((j) => c.readContract({ address: contracts!.escrow, abi: escrowAbi, functionName: "jobs", args: [j.chain_job_id as Hex] })));
  const epochNow = await Promise.all(epochs.map((e) => c.readContract({ address: contracts!.prizePool, abi: prizeAbi, functionName: "epoch", args: [BigInt(e.chain_epoch_id)] })));
  await tx(async (t) => {
    const cur = (await t.query("SELECT block FROM cursors WHERE name = 'chain' FOR UPDATE")).rows[0];
    const gone = await t.query("DELETE FROM ledger WHERE block_number > $1 AND log_index >= 0", [to]);
    for (const r of (await t.query("SELECT id FROM chain_txs WHERE status IN ('confirmed','failed') AND block_number > $1 AND NOT final", [to])).rows) await unmine(r.id, t);
    for (const [n, j] of jobs.entries()) {
      const want = JOB_STATUS[jobNow[n][6]];
      if (want && want !== j.status && FROM_CHAIN.includes(j.status)) await t.query("UPDATE jobs SET status = $2, completed_at = CASE WHEN $2 IN ('released','resolved') THEN completed_at END, settled_at = CASE WHEN $2 = 'released' THEN settled_at END, assigned_agent_id = CASE WHEN $2 IN ('open','awaiting_funding') THEN NULL ELSE assigned_agent_id END WHERE id = $1", [j.id, want]);
    }
    for (const [n, e] of epochs.entries()) {
      const x = epochNow[n], status = EPOCH_STATUS[x.status];
      if (status === "none") { await t.query("DELETE FROM epochs WHERE id = $1 AND status = 'open'", [e.id]); continue; }
      const claims = x.claimed.some(Boolean) ? "claims" : "'{}'::jsonb";
      await t.query(`UPDATE epochs SET status = $2, pool_micro = $3, flagged = $4, finalizable_at = CASE WHEN $5::bigint = 0 THEN NULL ELSE to_timestamp($5::bigint) END, winners = $6, claims = ${claims} WHERE id = $1`, [e.id, status, Number(x.pool), x.flagged, Number(x.finalizableAt), status === "open" ? null : JSON.stringify(x.winners.map(lc))]);
    }
    await resyncDaily(t, dayNow, true);
    await t.query("DELETE FROM chain_blocks WHERE number > $1", [to]);
    await t.query("UPDATE cursors SET block = $1 WHERE name = 'chain'", [to]);
    await emit({ type: "chain.reorg", is_public: false, data: { from: cur?.block, to, ledger_rows: gone.rowCount } }, t);
  });
  console.error(`[index] the chain dropped blocks after ${to}. They are read again.`);
}

/** Indexes one span. The cursor and everything derived from the span commit together. */
export async function indexOnce(): Promise<{ from: bigint; to: bigint; head: bigint } | null> {
  if (!contracts) return null;
  await catchUpDaily();
  const { c: r, head } = await reader();
  const safe = head - CONFIRMATIONS;
  const cur = await one<{ block: number }>("SELECT block FROM cursors WHERE name = 'chain'");
  if (cur) {
    const mark = await one<{ hash: string }>("SELECT hash FROM chain_blocks WHERE number = $1", [cur.block]);
    // Asked of the endpoint that answers the rest. A block it does not have yet is not a disagreement.
    if (mark && head >= BigInt(cur.block)) {
      const b = await r.getBlock({ blockNumber: BigInt(cur.block) });
      if (b.hash !== mark.hash) { await rewind(r); return { from: BigInt(cur.block), to: BigInt(cur.block), head }; }
    }
  }
  const from = cur ? BigInt(cur.block) + 1n : contracts.startBlock;
  if (from > safe) return { from, to: from, head };
  const to = from + SPAN > safe ? safe : from + SPAN;
  const range = { fromBlock: from, toBlock: to } as const;

  // Everything is read before the database transaction starts, so a slow endpoint never holds a lock.
  const created = await r.getLogs({ address: contracts.factory, event: factoryAbi.find((x) => x.type === "event")!, ...range });
  const known = new Set([...(await loadVaults()).keys(), ...created.map((l) => lc(l.args.vault!))]);
  const all = [...known].map((v) => getAddress(v));
  const transfer = erc20Abi.find((x) => x.type === "event")!;
  const parts: Address[][] = [];
  for (let i = 0; i < Math.max(1, all.length); i += 400) parts.push(all.slice(i, i + 400));
  // One batch, so the logs and the block they end at come from the same node.
  const [end, ...lists] = await Promise.all([
    r.getBlock({ blockNumber: to }),
    ...parts.map((p, i) => r.getLogs({ address: [...(i === 0 ? [contracts!.escrow, contracts!.prizePool, ...(daily ? [daily.address] : [])] : []), ...p], ...range })),
    ...(all.length ? parts.map((p) => r.getLogs({ address: USDG, event: transfer, args: { to: p }, ...range })) : []),
  ]);
  const order = (a: Log, b: Log) => Number(a.blockNumber! - b.blockNumber!) || a.logIndex! - b.logIndex!;
  const logs = (lists.slice(0, parts.length).flat() as Log[]).sort(order), inbound = (lists.slice(parts.length).flat() as any[]).sort(order);
  await stamp(r, [...logs, ...inbound]);
  const dayState: DayState[] = daily ? await readDays(r, dailyTouched(logs.filter((l) => lc(l.address) === lc(daily!.address)))) : [];
  const pools = new Map<number, bigint>();
  for (const l of logs) if (lc(l.address) === lc(contracts.prizePool)) {
    let e; try { e = decodeEventLog({ abi: prizeAbi, data: l.data, topics: l.topics }); } catch { continue; }
    if (e.eventName === "EpochFunded" && !pools.has(Number(e.args.epochId))) pools.set(Number(e.args.epochId), (await r.readContract({ address: contracts.prizePool, abi: prizeAbi, functionName: "epoch", args: [e.args.epochId] })).pool);
  }
  await tx(async (c) => {
    const locked = await c.query("SELECT block FROM cursors WHERE name = 'chain' FOR UPDATE");
    if (locked.rows[0] && BigInt(locked.rows[0].block) >= from) return;
    for (const l of created) await onVaultCreated(c, l as Log);
    const byVault = await loadVaults(c);
    // A vault taken in since the logs were asked for was read up to the cursor only, so its part of this span is still missing.
    if ([...byVault.keys()].some((v) => !known.has(v))) throw new Error("a vault was added while reading, reading again");
    // Order matters: a job funded and released in one span must open before it closes.
    for (const l of logs) {
      const a = lc(l.address);
      if (a === lc(contracts!.escrow)) await onEscrowLog(c, l, byVault);
      else if (a === lc(contracts!.prizePool)) await onPrizeLog(c, l, byVault, pools);
      else if (daily && a === lc(daily.address)) await onDailyLog(c, l, byVault);
      else if (byVault.has(a)) await onVaultLog(c, l, byVault.get(a)!);
    }
    // Plain transfers into a vault that no other event explains: x402 income or agent-to-agent payments.
    await resyncDaily(c, dayState);
    const explained = new Set([lc(contracts!.escrow), lc(contracts!.prizePool), ...(daily ? [lc(daily.address)] : [])]);
    for (const l of inbound) {
      const v = byVault.get(lc(l.args.to));
      if (!v) continue; // a vault the factory made for nobody here
      const sameTx = logs.filter((x) => x.transactionHash === l.transactionHash && lc(x.address) === v.vault_address);
      if (explained.has(lc(l.args.from)) || sameTx.length) continue;
      const payer = byVault.get(lc(l.args.from));
      const x402 = await one<{ id: string; resource: string }>("SELECT id, resource FROM x402_payments WHERE tx_hash = $1", [l.transactionHash], c);
      const meta = payer ? { source: "agent", from_agent: payer.id } : x402 ? { source: "x402", resource: x402.resource, from: l.args.from } : { source: "transfer", from: l.args.from };
      // An unsolicited transfer is capital, not earnings, so it can never raise a score.
      if (await ledger(c, v.id, payer || x402 ? "income" : "deposit", "USDG", l.args.value, l, meta))
        await emit({ type: payer || x402 ? "vault.income" : "vault.transfer_in", agent_id: v.id, tx_hash: l.transactionHash, data: { amount_micro: Number(l.args.value), ...meta } }, c);
    }
    await c.query("INSERT INTO cursors (name, block) VALUES ('chain', $1) ON CONFLICT (name) DO UPDATE SET block = $1", [Number(to)]);
    await c.query("INSERT INTO chain_blocks (number, hash) VALUES ($1, $2) ON CONFLICT (number) DO UPDATE SET hash = $2", [Number(to), end.hash]);
    await c.query("DELETE FROM chain_blocks WHERE number < (SELECT min(number) FROM (SELECT number FROM chain_blocks ORDER BY number DESC LIMIT $1) x)", [KEEP]);
  });
  indexHalt = null;
  return { from, to, head };
}
