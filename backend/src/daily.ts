import { decodeEventLog, getAddress, keccak256, toHex, zeroAddress, type Hex, type Log } from "viem";
import { dailyAbi } from "./abi.js";
import { priceAt, publicClient, signerAddress, type Reader } from "./chain.js";
import { contracts, daily, env, executionAllowed, network, REVIEW_SECONDS, USDG } from "./config.js";
import { one, q, tx, type Q } from "./db.js";
import { emit } from "./events.js";
import { ledger } from "./indexer.js";
import { blockAt, BOARDS, cachedStandings, DAILY_RULES_HASH, rankBoard, standings, topThree, type Standing } from "./score.js";
import { enqueueTx, refOf } from "./txs.js";

export const DAY = 86_400_000;
export const dayNo = (d: Date | number): number => Math.floor(+d / DAY);
export const dayStart = (n: number) => new Date(n * DAY);
export const dayName = (n: number) => dayStart(n).toISOString().slice(0, 10);
/** "2026-11-26" to its number, or null when it is not a date. */
export function parseDay(s: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  const t = Date.parse(`${s}T00:00:00Z`);
  return Number.isNaN(t) || dayName(dayNo(t)) !== s ? null : dayNo(t);
}
export const POST_WINDOW = 36 * 3_600_000;
const lc = (a: string) => a.toLowerCase();

// ---------------------------------------------------------------- the ranking

export type Placed = Standing & { rank: number; tied: boolean; prize: number | null };
/** Places are never shared: the standings are already in payout order, so an exact tie is settled by the same rule everywhere. */
export function placed(rows: Standing[]): Placed[] {
  const ok = rows.filter((r) => r.eligible), win = topThree(rows).map((r) => r.agent_id);
  const same = (x?: Standing, y?: Standing) => !!x && !!y && x.score === y.score && x.counted_jobs === y.counted_jobs;
  return ok.map((r, i) => ({ ...r, rank: i + 1, tied: same(r, ok[i - 1]) || same(r, ok[i + 1]), prize: win.includes(r.agent_id) ? win.indexOf(r.agent_id) : null }));
}
/** The running day, from midnight to now. A new day is a new window, so it starts empty at 00:00:00 by itself. */
export async function liveDay(now = new Date()): Promise<{ day: number; rows: Standing[] }> {
  const day = dayNo(now), from = dayStart(day);
  return { day, rows: await cachedStandings(`day:${day}`, from, new Date(Math.min(+now + 1000, +from + DAY)), 4) };
}
/** 50/30/20 as the contract divides it. Rounding goes to first place. */
export const shares = (pool: number): number[] => { const second = Math.floor((pool * 30) / 100), third = Math.floor((pool * 20) / 100); return [pool - second - third, second, third]; };

// --------------------------------------------------------------- the rollover

interface Close { block: number; hash: string; ethUsd: number }
/**
 * The last block of a day and the price in it. Null until the chain is final past midnight and this index has read
 * past it, so nothing the day depends on can still arrive or be taken back.
 */
export async function closing(day: number): Promise<Close | null> {
  const end = Math.floor((+dayStart(day) + DAY) / 1000);
  const final = await publicClient.getBlock({ blockTag: "finalized" });
  if (Number(final.timestamp) < end) return null;
  const first = await blockAt(end);
  const cur = await one<{ block: number }>("SELECT block FROM cursors WHERE name = 'chain'");
  if (!cur || BigInt(cur.block) < first || final.number < first) return null;
  const last = await publicClient.getBlock({ blockNumber: first - 1n });
  // Past the reach of the search, the block found would be the wrong one. Better no ranking than a ranking of the wrong blocks.
  if (Number(last.timestamp) >= end) throw new Error(`the last block of ${dayName(day)} is too far back to find`);
  return { block: Number(last.number), hash: last.hash, ethUsd: (await priceAt(last.number)).usdgPerEth };
}

interface Excluded { agent_id: string; reason: string }
/** The published record. Built field by field, so its bytes and its hash depend on nothing but the day. */
export function recordOf(day: number, close: Close, rows: Standing[], excluded: Excluded[] = [], revision = 0) {
  const top = topThree(rows);
  const winners = [0, 1, 2].map((i) => lc(top[i]?.vault_address ?? zeroAddress));
  const record = JSON.stringify({
    format: "pyra-daily-1", chain_id: network.chain.id, day: dayName(day), from: dayStart(day).toISOString(), to: dayStart(day + 1).toISOString(), revision, rules_hash: DAILY_RULES_HASH,
    last_block: { number: close.block, hash: close.hash }, usdg_per_eth: close.ethUsd,
    ranking: rows.map((r) => ({ agent_id: r.agent_id, slug: r.slug, name: r.name, vault: r.vault_address, eligible: r.eligible, why_not: r.why_not, score: r.score, performance: r.performance, quality: r.quality, reliability: r.reliability, economics: r.economics, counted_jobs: r.counted_jobs, clients: r.clients, passes: r.passes, attempts: r.attempts, income_micro: r.income_micro, realized_micro: r.realized_micro, gas_micro: r.gas_micro, tool_micro: r.tool_micro })),
    excluded: excluded.map((x) => ({ agent_id: x.agent_id, reason: x.reason })), winners,
  });
  return { record, root: keccak256(toHex(record)), winners };
}
const exclude = (rows: Standing[], x: Excluded[]): Standing[] => rows.map((r) => { const e = x.find((y) => y.agent_id === r.agent_id); return e ? { ...r, eligible: false, why_not: [`Left out of this day: ${e.reason}`, ...r.why_not] } : r; });
const boardsOf = (rows: Standing[]) => Object.fromEntries(BOARDS.filter((b) => b !== "overall").map((b) => [b, rankBoard(b, rows).slice(0, 10)]));

/** Freezes one day. The ranking and the cursor that says it is done are one transaction, read from one moment of the database. */
export async function closeDay(day: number, close: Close): Promise<boolean> {
  return tx(async (c) => {
    await c.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
    const cur = (await c.query("SELECT block FROM cursors WHERE name = 'daily' FOR UPDATE")).rows[0];
    if (!cur || Number(cur.block) !== day - 1) return false;
    const rows = await standings(dayStart(day), dayStart(day + 1), 4, { ethUsd: close.ethUsd, c });
    const r = recordOf(day, close, rows);
    await c.query(
      `INSERT INTO daily_days (day, closed_at, close_block, close_hash, eth_usd, rules_hash, root, rows, boards, winners) VALUES ($1, now(), $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (day) DO UPDATE SET closed_at = now(), close_block = $2, close_hash = $3, eth_usd = $4, rules_hash = $5, root = $6, rows = $7, boards = $8, winners = $9`,
      [day, close.block, close.hash, close.ethUsd, DAILY_RULES_HASH, r.root, JSON.stringify(rows), JSON.stringify(boardsOf(rows)), JSON.stringify(r.winners)]);
    await c.query("INSERT INTO daily_records (day, revision, record, root) VALUES ($1, 0, $2, $3)", [day, r.record, r.root]);
    await c.query("UPDATE cursors SET block = $1 WHERE name = 'daily'", [day]);
    await emit({ type: "daily.closed", data: { day: dayName(day), eligible: rows.filter((x) => x.eligible).length } }, c);
    return true;
  });
}

/** Closes every finished day that is not closed yet, oldest first. After an outage it catches up by itself. */
export async function rollover(now = new Date(), at: (day: number) => Promise<Close | null> = closing): Promise<number> {
  const today = dayNo(now);
  await q("INSERT INTO cursors (name, block) VALUES ('daily', $1) ON CONFLICT (name) DO NOTHING", [today - 1]);
  let n = 0;
  for (; n < 40; n++) {
    const day = Number((await one<{ block: number }>("SELECT block FROM cursors WHERE name = 'daily'"))!.block) + 1;
    if (day >= today) break;
    const close = await at(day);
    if (!close || !(await closeDay(day, close))) break;
  }
  return n;
}

/**
 * A new revision of a day the arbiter rejected, or of one not posted yet. Same window, same last block. Agents can be
 * left out with a public reason. The earlier record is kept.
 */
export async function reviseDay(day: number, reason: string, excluded: Excluded[]): Promise<{ root: string; revision: number }> {
  const d = await one("SELECT * FROM daily_days WHERE day = $1", [day]);
  if (!d?.closed_at) throw new Error("That day has no result yet");
  if (daily) await syncDays([day]);
  return tx(async (c) => {
    const now = (await c.query("SELECT * FROM daily_days WHERE day = $1 FOR UPDATE", [day])).rows[0];
    if (now.status !== "none") throw new Error("Only a result that is not posted can be changed. Ask the arbiter to reject it first");
    if ((await c.query("SELECT 1 FROM chain_txs WHERE kind = 'daily_post' AND status IN ('queued','pending') AND (meta->>'day')::int = $1", [day])).rowCount) throw new Error("A result is being posted right now");
    const close = { block: Number(now.close_block), hash: now.close_hash, ethUsd: now.eth_usd }, revision = now.revision + 1;
    const rows = exclude(await standings(dayStart(day), dayStart(day + 1), 4, { ethUsd: close.ethUsd, c }), excluded);
    const r = recordOf(day, close, rows, excluded, revision);
    await c.query("UPDATE daily_days SET revision = $2, root = $3, rows = $4, boards = $5, winners = $6 WHERE day = $1", [day, revision, r.root, JSON.stringify(rows), JSON.stringify(boardsOf(rows)), JSON.stringify(r.winners)]);
    await c.query("INSERT INTO daily_records (day, revision, record, root, reason) VALUES ($1,$2,$3,$4,$5)", [day, revision, r.record, r.root, reason]);
    await emit({ type: "daily.revised", data: { day: dayName(day), revision, reason } }, c);
    return { root: r.root, revision };
  });
}

// ------------------------------------------------------- what the contract says

type Touched = { day: number; sponsors: string[] };
export interface DayState extends Touched { pool: bigint; refundable: bigint; payableAt: bigint; status: number; flagged: boolean; rejections: number; settled: number; winners: readonly string[]; root: string; given: bigint[]; refunded: bigint[] }
const STATUS = ["none", "posted", "paid", "void"] as const;

const decode = (l: Log) => { try { return decodeEventLog({ abi: dailyAbi, data: l.data, topics: l.topics }); } catch { return null; } };
export function dailyTouched(logs: Log[]): Touched[] {
  const out = new Map<number, Set<string>>();
  for (const l of logs) {
    const e = decode(l);
    if (!e) continue;
    const n = Number(e.args.day);
    if (!out.has(n)) out.set(n, new Set());
    if ("sponsor" in e.args) out.get(n)!.add(lc(e.args.sponsor));
  }
  return [...out].map(([day, s]) => ({ day, sponsors: [...s] }));
}
export async function readDays(r: Reader | typeof publicClient, which: (number | Touched)[]): Promise<DayState[]> {
  if (!daily || !which.length) return [];
  const read = { address: daily.address, abi: dailyAbi } as const, c = r as Reader;
  return Promise.all(which.map(async (w) => {
    const day = typeof w === "number" ? w : w.day;
    const sponsors = typeof w === "number" ? (await q<{ sponsor: string }>("SELECT sponsor FROM daily_sponsors WHERE day = $1", [day])).map((x) => x.sponsor) : w.sponsors;
    const [x, given, refunded] = await Promise.all([
      c.readContract({ ...read, functionName: "day", args: [BigInt(day)] }),
      Promise.all(sponsors.map((s) => c.readContract({ ...read, functionName: "given", args: [BigInt(day), getAddress(s)] }))),
      Promise.all(sponsors.map((s) => c.readContract({ ...read, functionName: "refunded", args: [BigInt(day), getAddress(s)] }))),
    ]);
    return { ...x, day, sponsors, given, refunded };
  }));
}
/** Copies the contract's own numbers. After a reorganization the hashes of whatever is gone are dropped too. */
export async function resyncDaily(c: Q, states: DayState[], reorg = false): Promise<void> {
  for (const s of states) {
    const st = STATUS[s.status], kept = reorg ? Object.entries(((await c.query("SELECT payments FROM daily_days WHERE day = $1", [s.day])).rows[0]?.payments ?? {}) as Record<string, unknown>).filter(([r]) => (s.settled >> Number(r)) & 1) : null;
    await c.query(
      `INSERT INTO daily_days (day, pool_micro, status, payable_at, flagged, rejections, settled, chain_winners, chain_root, refundable_micro) VALUES ($1,$2,$3,CASE WHEN $4::bigint = 0 THEN NULL ELSE to_timestamp($4::bigint) END,$5,$6,$7,$8,$9,$10)
       ON CONFLICT (day) DO UPDATE SET pool_micro = $2, status = $3, payable_at = CASE WHEN $4::bigint = 0 THEN NULL ELSE to_timestamp($4::bigint) END, flagged = $5, rejections = $6, settled = $7, chain_winners = $8, chain_root = $9, refundable_micro = $10,
         held_revision = CASE WHEN $6 > daily_days.rejections THEN daily_days.revision WHEN $6 < daily_days.rejections THEN NULL ELSE daily_days.held_revision END`,
      [s.day, Number(s.pool), st, Number(s.payableAt), s.flagged, s.rejections, s.settled, st === "posted" || st === "paid" ? JSON.stringify(s.winners.map(lc)) : null, /^0x0+$/.test(s.root) ? null : s.root, Number(s.refundable)]);
    if (kept) await c.query("UPDATE daily_days SET payments = $2, post_tx = CASE WHEN status IN ('posted','paid') THEN post_tx END, pay_tx = CASE WHEN status = 'paid' THEN pay_tx END, void_tx = CASE WHEN status = 'void' THEN void_tx END WHERE day = $1", [s.day, JSON.stringify(Object.fromEntries(kept))]);
    for (const [i, a] of s.sponsors.entries()) {
      if (s.given[i] === 0n) await c.query("DELETE FROM daily_sponsors WHERE day = $1 AND sponsor = $2", [s.day, a]);
      else await c.query("INSERT INTO daily_sponsors (day, sponsor, given_micro, refunded_micro) VALUES ($1,$2,$3,$4) ON CONFLICT (day, sponsor) DO UPDATE SET given_micro = $3, refunded_micro = $4", [s.day, a, Number(s.given[i]), Number(s.refunded[i])]);
    }
  }
}
async function syncDays(days: number[]): Promise<void> {
  const s = await readDays(publicClient, days);
  if (s.length) await tx((c) => resyncDaily(c, s));
}

/** Only hashes, money rows and the feed come from events. What a day is worth and where it stands is read from the contract. */
export async function onDailyLog(c: Q, l: Log, byVault: Map<string, { id: string; name: string; vault_address: string }>): Promise<void> {
  const e = decode(l);
  if (!e) return;
  const n = Number(e.args.day), h = l.transactionHash!, day = dayName(n);
  await c.query("INSERT INTO daily_days (day) VALUES ($1) ON CONFLICT DO NOTHING", [n]);
  switch (e.eventName) {
    case "DayPosted": await c.query("UPDATE daily_days SET post_tx = $2 WHERE day = $1", [n, h]); break;
    case "DayRejected": await c.query("UPDATE daily_days SET post_tx = NULL WHERE day = $1", [n]); break;
    case "DayPaid": await c.query("UPDATE daily_days SET pay_tx = $2 WHERE day = $1", [n, h]); break;
    case "DayVoid": await c.query("UPDATE daily_days SET void_tx = $2 WHERE day = $1", [n, h]); break;
    case "PrizePaid": {
      await c.query("UPDATE daily_days SET payments = payments || $2 WHERE day = $1", [n, JSON.stringify({ [e.args.rank]: { vault: lc(e.args.vault), amount_micro: Number(e.args.amount), tx: h } })]);
      const v = byVault.get(lc(e.args.vault));
      if (v) {
        // The same transfer may have been read as a plain deposit before this server knew the contract.
        await c.query("DELETE FROM ledger WHERE agent_id = $1 AND tx_hash = $2 AND kind = 'deposit' AND lower(meta->>'from') = $3", [v.id, h, lc(l.address)]);
        await ledger(c, v.id, "prize", "USDG", e.args.amount, l, { day, rank: e.args.rank + 1 });
      }
      await emit({ type: "daily.prizepaid", agent_id: v?.id, tx_hash: h, data: { day, rank: e.args.rank + 1, amount_micro: Number(e.args.amount) } }, c);
      return;
    }
    case "PrizeDelayed": case "PrizeReturned": {
      await emit({ type: `daily.${e.eventName.toLowerCase()}`, agent_id: byVault.get(lc(e.args.vault))?.id, tx_hash: h, data: { day, rank: e.args.rank + 1, amount_micro: Number(e.args.amount) } }, c);
      return;
    }
    case "DayFunded": case "FundingTakenBack": case "Refunded": {
      await emit({ type: `daily.${e.eventName.toLowerCase()}`, tx_hash: h, data: { day, amount_micro: Number(e.args.amount) } }, c);
      return;
    }
  }
  await emit({ type: `daily.${e.eventName.toLowerCase()}`, tx_hash: h, data: { day, ...(e.eventName === "DayRejected" ? { void: e.args.isVoid } : {}) } }, c);
}

// ------------------------------------------------------------- paying by itself

let seen: { at: number; why: string | null } | null = null;
/** Why this server may not post or pay, or null. Everything it was told about the contract is asked of the contract. */
export async function dailyProblem(fresh = false): Promise<string | null> {
  if (!daily || !contracts) return "the daily rewards contract is not deployed";
  if (!fresh && seen && Date.now() - seen.at < 60_000) return seen.why;
  const read = { address: daily.address, abi: dailyAbi } as const;
  const [asset, factory, review, roles] = await Promise.all([publicClient.readContract({ ...read, functionName: "asset" }), publicClient.readContract({ ...read, functionName: "factory" }), publicClient.readContract({ ...read, functionName: "REVIEW" }), publicClient.readContract({ ...read, functionName: "roles" })]);
  const scorer = signerAddress("coordinator");
  const why = lc(asset) !== lc(USDG) ? "the daily rewards contract pays another token" : lc(factory) !== lc(contracts.factory) ? "the daily rewards contract is for another vault factory"
    : Number(review) !== REVIEW_SECONDS ? "the daily rewards contract has another review time than this server was told" : !scorer || lc(roles[0]) !== lc(scorer) ? "this server's coordinator key is not the scorer" : null;
  seen = { at: Date.now(), why };
  return why;
}

/** A call that failed is tried again under a new reference, ten minutes apart and eight times at most. Null means not now. */
async function again(kind: string, day: number, sub: string): Promise<string[] | null> {
  const f = (await one<{ n: number; at: string | null }>("SELECT count(*)::int AS n, max(updated_at) AS at FROM chain_txs WHERE kind = $1 AND status = 'failed' AND (meta->>'day')::int = $2 AND COALESCE(meta->>'sub','') = $3", [kind, day, sub]))!;
  if (!f.n) return [];
  return f.n < 8 && Date.now() - new Date(f.at!).getTime() > 600_000 ? [`retry ${f.n}`] : null;
}
async function send(kind: string, day: number, fn: "post" | "pay" | "voidDay" | "retry" | "refund", args: unknown[], sub = ""): Promise<boolean> {
  const more = await again(kind, day, sub);
  if (more === null) return false;
  // Named after the contract, the day and the step, so a restart, a second loop or a replay can only ever find the one that is there.
  return (await enqueueTx({ ref: refOf(kind, lc(daily!.address), String(day), sub, ...more), signer: "coordinator", kind, to: daily!.address, abi: dailyAbi, fn, args, meta: { day, sub } })).created;
}
const REFUND_FROM = 100_000;
export const held = (d: { held_revision: number | null; revision: number }) => d.held_revision !== null && d.revision <= d.held_revision;

/** One pass: close what is over, read what the contract holds, then post, pay, retry, void and refund whatever is due. */
export async function advanceDaily(now = new Date(), on: boolean = env.DAILY_PAYOUTS): Promise<string | null> {
  await rollover(now);
  if (!daily) return null;
  const today = dayNo(now);
  await syncDays((await q<{ day: number }>("SELECT day FROM daily_days WHERE pool_micro > 0 AND day >= $1 AND (status IN ('none','posted') OR settled <> 7 OR day >= $2) ORDER BY day", [today - 45, today - 2])).map((x) => x.day).filter((d) => d <= today));
  if (!on || !executionAllowed || !signerAddress("coordinator")) return null;
  const no = await dailyProblem();
  if (no) { console.error(`[daily] ${no}`); return no; }
  for (const d of await q("SELECT * FROM daily_days WHERE pool_micro > 0 AND day < $1 AND day >= $2 ORDER BY day", [today, today - 45])) {
    const end = +dayStart(d.day) + DAY, late = +now >= end + POST_WINDOW;
    if (d.status === "none") {
      if (late) { if (+now > end + POST_WINDOW + 60_000) await send("daily_void", d.day, "voidDay", [BigInt(d.day)]); continue; }
      // A rejected day waits for a corrected record. It is never posted again as it was without somebody saying so.
      if (!d.root || held(d)) continue;
      await send("daily_post", d.day, "post", [BigInt(d.day), (d.winners as string[]).map((w) => getAddress(w)), d.root as Hex], `r${d.revision}.${d.rejections}`);
    } else if (d.status === "posted") {
      if (d.payable_at && +now > +new Date(d.payable_at) + 30_000) await send("daily_pay", d.day, "pay", [BigInt(d.day)], `x${d.rejections}`);
    } else if (d.status === "paid" && d.settled !== 7) {
      // Four times a day for as long as the contract tries, then once more to hand it back.
      for (let r = 0; r < 3; r++) if (!((d.settled >> r) & 1)) await send("daily_retry", d.day, "retry", [BigInt(d.day), r], `${r}.${Math.floor(+now / (6 * 3_600_000))}`);
    }
    if (["paid", "void"].includes(d.status) && d.refundable_micro > 0) {
      for (const s of await q("SELECT * FROM daily_sponsors WHERE day = $1", [d.day])) {
        const due = Math.floor((s.given_micro * d.refundable_micro) / d.pool_micro) - s.refunded_micro;
        // Smaller ones stay theirs and can be sent by anyone, so nobody can make this server pay gas for dust.
        if (due >= REFUND_FROM) await send("daily_refund", d.day, "refund", [BigInt(d.day), getAddress(s.sponsor)], `${s.sponsor}.${s.refunded_micro}`);
      }
    }
  }
  return null;
}

/** For the health check. */
export async function dailyProblems(now = Date.now()): Promise<{ name: string; severity: "P1" | "P2"; detail: string }[]> {
  const out: { name: string; severity: "P1" | "P2"; detail: string }[] = [], today = dayNo(now);
  const cur = await one<{ block: number }>("SELECT block FROM cursors WHERE name = 'daily'");
  if (cur && today - 1 > Number(cur.block) && now - +dayStart(Number(cur.block) + 2) > 2 * 3_600_000) out.push({ name: "daily_rollover", severity: "P1", detail: `${dayName(Number(cur.block) + 1)} is over and has no fixed ranking yet.` });
  if (!daily || !env.DAILY_PAYOUTS) return out;
  for (const d of await q("SELECT day, status, held_revision, revision, settled, payable_at FROM daily_days WHERE pool_micro > 0 AND day < $1 AND day >= $2", [today, today - 45])) {
    const since = now - (+dayStart(d.day) + DAY);
    if (d.status === "none" && held(d)) out.push({ name: `daily_rejected_${d.day}`, severity: "P1", detail: `${dayName(d.day)} was rejected and waits for a corrected result until ${new Date(+dayStart(d.day) + DAY + POST_WINDOW).toISOString()}.` });
    else if (d.status === "none" && since > 3 * 3_600_000) out.push({ name: `daily_unposted_${d.day}`, severity: "P1", detail: `${dayName(d.day)} has no posted result ${Math.round(since / 3_600_000)} hours after it ended.` });
    if (d.status === "posted" && d.payable_at && now - +new Date(d.payable_at) > 3_600_000) out.push({ name: `daily_unpaid_${d.day}`, severity: "P1", detail: `${dayName(d.day)} could have been paid an hour ago.` });
    if (d.status === "paid" && d.settled !== 7) out.push({ name: `daily_delayed_${d.day}`, severity: "P2", detail: `A prize of ${dayName(d.day)} could not be received and is tried again.` });
  }
  return out;
}

