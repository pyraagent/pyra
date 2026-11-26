/** Daily leaderboard rewards, from scoring to payment. Own fork: it moves the chain from one midnight to the next. */
import { createServer, type Server } from "node:http";
import { importPKCS8, SignJWT } from "jose";
import { createTestClient, createWalletClient, http, keccak256, parseAbi, publicActions, toHex, zeroAddress, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { dailyAbi, erc20Abi, factoryAbi, vaultAbi } from "../src/abi.js";
import { publicClient, signerAddress } from "../src/chain.js";
import { contracts, daily, network, REVIEW_SECONDS, UNIV4, USDG } from "../src/config.js";
import { advanceDaily, closeDay, closing, DAY, dailyProblem, dailyProblems, dayName, dayNo, dayStart, parseDay, placed, recordOf, reviseDay, rollover, shares } from "../src/daily.js";
import { migrate, one, pool, q } from "../src/db.js";
import { agentIdToBytes32, catchUpDaily, indexOnce } from "../src/indexer.js";
import { cappedIncome, computeScore, countJobs, DAILY_RULES_HASH, RULES, RULES_DAILY, standings, topThree, type Standing } from "../src/score.js";
import { createApp } from "../src/server.js";
import { finalizeTxs, sendQueued, watchPending } from "../src/txs.js";

const C = contracts!, D = daily!.address;
const chain = { ...network.chain, rpcUrls: { default: { http: [process.env.RPC_URL!] } } };
const tc = createTestClient({ chain, mode: "anvil", cacheTime: 0, transport: http(undefined, { timeout: 240_000, retryCount: 0 }) }).extend(publicActions);
const wallet = () => createWalletClient({ account: privateKeyToAccount(generatePrivateKey()), chain, transport: http() });
type W = ReturnType<typeof wallet>;
const [gold, silver, bronze, fourth, sponsor, second, outsider] = Array.from({ length: 7 }, wallet);
const ARB = "0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65" as Address;
const NAMES = ["Gold", "Silver", "Bronze", "Fourth"], OWNERS = [gold, silver, bronze, fourth];
const PA = parseAbi(["function createEpoch(uint64,uint64,bytes32) returns (uint256)", "function fund(uint256,uint128)", "struct E { uint64 start; uint64 end; uint64 finalizableAt; uint8 status; bool flagged; uint128 pool; uint128 rolledIn; bytes32 rulesHash; bytes32 scoreRoot; address[3] winners; bool[3] claimed; }", "function epoch(uint256) view returns (E)"]);
const mine = (n = 12) => tc.mine({ blocks: n });
const settle = async () => { for (let i = 0; i < 8; i++) { await sendQueued(); await mine(); await watchPending(); if (!(await one("SELECT 1 FROM chain_txs WHERE status IN ('queued','pending')"))) break; } };
const index = async () => { await mine(); for (let i = 0; i < 40; i++) { const r = await indexOnce(); if (!r || r.to >= r.head - 8n) break; } };
const send = async (w: W, p: any) => { const hash = await w.writeContract({ ...p, account: w.account, chain }); const r = await tc.waitForTransactionReceipt({ hash }); if (r.status !== "success") throw new Error("reverted"); return r; };
const dsend = (w: W, functionName: string, args: unknown[]) => send(w, { address: D, abi: dailyAbi, functionName, args });
const usdg = (a: Address) => tc.readContract({ address: USDG, abi: erc20Abi, functionName: "balanceOf", args: [a] });
const approve = (w: W, to: Address, amount: bigint) => send(w, { address: USDG, abi: parseAbi(["function approve(address,uint256) returns (bool)"]), functionName: "approve", args: [to, amount] });
const on = (n: number) => tc.readContract({ address: D, abi: dailyAbi, functionName: "day", args: [BigInt(n)] });
const row = async (n: number) => (await one("SELECT * FROM daily_days WHERE day = $1", [n]))!;
const txs = async (kind: string, n: number) => q("SELECT * FROM chain_txs WHERE kind = $1 AND (meta->>'day')::int = $2 ORDER BY created_at", [kind, n]);
const arbiter = async (fn: string, args: unknown[]) => { const w = createWalletClient({ account: ARB, chain, transport: http() }); const r = await tc.waitForTransactionReceipt({ hash: await w.writeContract({ address: D, abi: dailyAbi, functionName: fn, args } as any) }); expect(r.status).toBe("success"); };

let server: Server, base = "", signKey: CryptoKey, today = 0;
const vaults: Address[] = [], agentIds: string[] = [];
/** The whole server believes it is this moment. The chain is moved separately, as in life. */
const clock = (t: number) => vi.useFakeTimers({ now: t, toFake: ["Date"] });
/** Chain and server both, to a moment. Then enough blocks that the moment is final. */
async function goTo(t: number) {
  const now = Number((await tc.getBlock()).timestamp) * 1000;
  if (t > now) { await tc.setNextBlockTimestamp({ timestamp: BigInt(Math.floor(t / 1000)) }); await tc.mine({ blocks: 1 }); }
  clock(t);
  await mine(20);
  await index();
}
async function call(path: string, o: { as?: string; body?: object; raw?: boolean } = {}) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (o.as) {
    const mk = (c: object) => new SignJWT(c as any).setProtectedHeader({ alg: "ES256" }).setSubject(o.as!).setIssuer("privy.io").setAudience("test-app").setIssuedAt(Math.floor(Date.now() / 1000)).setExpirationTime(Math.floor(Date.now() / 1000) + 7200).sign(signKey);
    headers.authorization = `Bearer ${await mk({ sid: "s" })}`; headers["privy-id-token"] = await mk({ linked_accounts: "[]" });
  }
  const r = await fetch(base + path, { method: o.body ? "POST" : "GET", headers, body: o.body ? JSON.stringify(o.body) : undefined });
  const text = await r.text();
  return { status: r.status, body: o.raw ? (text as any) : text ? JSON.parse(text) : null };
}
/** Finished work, written to the tables as the indexer and the verifier leave it. `at` is the block's time, `read` when the server saw it. */
let spec = 0;
async function work(agent: string, score: number, client: string, at: Date, o: { micro?: number; read?: Date; spec?: string } = {}) {
  const j = (await one("INSERT INTO jobs (title, spec, acceptance, capability, reward_micro, spec_hash, client_user_id, assigned_agent_id, status, deadline, completed_at, settled_at) VALUES ('Finished work','Finished work for the daily test.','[]','research',$1,$2,$3,$4,'released', $5::timestamptz + interval '1 day', $6, $5) RETURNING id", [o.micro ?? 2_000_000, o.spec ?? `0xspec${++spec}`, client, agent, at, o.read ?? at]))!.id;
  const r = (await one("INSERT INTO runs (agent_id, job_id, kind, status, budget_micro, ended_at) VALUES ($1,$2,'job','passed',0,$3) RETURNING id", [agent, j, at]))!.id;
  await q("INSERT INTO verifications (run_id, job_id, agent_id, passed, score, checks, review, report_hash, created_at) VALUES ($1,$2,$3,true,$4,'[]','{}','0x00',$5)", [r, j, agent, score, at]);
}
let clients: string[] = [];
/** A day's work for the first `n` agents. Each is better than the next. */
async function dayOfWork(day: number, n = 4, base = 97) { for (let i = 0; i < n; i++) for (let k = 0; k < 4; k++) await work(agentIds[i], base - i * 8 - k, clients[k % 2], new Date(+dayStart(day) + 3_600_000 * (k + 2))); }
const fund = async (w: W, first: number, count: number, per: bigint) => { await approve(w, D, per * BigInt(count)); await dsend(w, "fund", [BigInt(first), BigInt(count), per]); };

beforeAll(async () => {
  await migrate();
  signKey = await importPKCS8(process.env.TEST_PRIVY_SIGNING_KEY!, "ES256") as CryptoKey;
  server = createServer(createApp()); await new Promise<void>((r) => server.listen(0, r)); base = `http://127.0.0.1:${(server.address() as any).port}`;
  for (const a of [UNIV4.poolManager, ARB]) { await tc.impersonateAccount({ address: a }); await tc.setBalance({ address: a, value: 10n ** 18n }); }
  for (const w of [gold, silver, bronze, fourth, sponsor, second, outsider]) {
    await tc.setBalance({ address: w.account.address, value: 10n ** 18n });
    const h = (await tc.request({ method: "eth_sendTransaction", params: [{ from: UNIV4.poolManager, to: USDG, data: ("0xa9059cbb" + w.account.address.slice(2).padStart(64, "0") + (60_000_000).toString(16).padStart(64, "0")) as Hex }] } as any)) as Hex;
    await tc.waitForTransactionReceipt({ hash: h });
  }
  // Half past ten in the morning of the next day, so no test depends on when it is run.
  today = dayNo(Number((await tc.getBlock()).timestamp) * 1000) + 1;
  await goTo(+dayStart(today) + 10.5 * 3_600_000);
  await rollover(new Date());
  // A prize epoch on the existing pool, standing in for epoch 1. Nothing here may touch it.
  const coord = createWalletClient({ account: privateKeyToAccount(process.env.COORDINATOR_PRIVATE_KEY as Hex), chain, transport: http() }), now = (await tc.getBlock()).timestamp;
  await send(coord as any, { address: C.prizePool, abi: PA, functionName: "createEpoch", args: [now, now + 400n * 86_400n, `0x${"ab".repeat(32)}`] });
  await approve(sponsor, C.prizePool, 1_000_000n);
  await send(sponsor, { address: C.prizePool, abi: PA, functionName: "fund", args: [1n, 1_000_000n] });
  clients = (await q("INSERT INTO users (privy_did) VALUES ('did:privy:d-c1'),('did:privy:d-c2') RETURNING id")).map((x) => x.id);
  for (const [i, w] of OWNERS.entries()) {
    const u = (await one("INSERT INTO users (privy_did) VALUES ($1) RETURNING id", [`did:privy:d-${NAMES[i]}`]))!.id;
    await q("INSERT INTO user_wallets (address, user_id, kind) VALUES ($1,$2,'external')", [w.account.address.toLowerCase(), u]);
    const a = (await one("INSERT INTO agents (slug, name, archetype, kind, owner_user_id, capabilities, created_at) VALUES ($1,$2,'research','hosted',$3,'{research}', now() - interval '1 hour' * $4) RETURNING id", [`d-${NAMES[i].toLowerCase()}`, NAMES[i], u, 10 - i]))!.id;
    agentIds.push(a);
    await send(w, { address: C.factory, abi: factoryAbi, functionName: "createVault", args: [agentIdToBytes32(a), { permission: { operator: signerAddress("operator")!, expiresAt: (await tc.getBlock()).timestamp + 86_400n, maxImpactBps: 100, perTxLimit: 1_000_000n, dailyLimit: 1_000_000n, totalLimit: 2_000_000n }, payees: [], adapters: [], escrows: [], tokens: [] }] });
    await index();
    const v = (await one("SELECT vault_address AS v FROM agents WHERE id = $1", [a]))!.v as Address;
    await approve(w, v, 5_000_000n); await send(w, { address: v, abi: vaultAbi, functionName: "deposit", args: [5_000_000n] });
    vaults.push(v);
  }
  await index();
}, 300_000);
afterAll(async () => { vi.useRealTimers(); server.close(); await pool.end(); });
afterEach(() => { vi.restoreAllMocks(); });

describe("the rules of a day", () => {
  it("knows its days to the millisecond", () => {
    const m = Date.UTC(2026, 10, 27);
    expect([dayName(dayNo(m - 1)), dayName(dayNo(m)), dayName(dayNo(m + DAY - 1))]).toEqual(["2026-11-26", "2026-11-27", "2026-11-27"]);
    expect([parseDay("2026-11-27"), parseDay("2026-02-30"), parseDay("27-11-2026"), parseDay("2026-11-27T00:00")]).toEqual([dayNo(m), null, null, null]);
    expect(parseDay("2028-02-29")).not.toBe(null);
  });
  it("splits 50, 30 and 20 exactly as the contract does, and loses nothing", () => {
    for (const p of [0, 1, 3, 9, 10, 99, 1_000_000, 1_000_001, 99_999_999]) {
      const s = shares(p);
      expect(s.reduce((x, y) => x + y), String(p)).toBe(p);
      expect([s[1], s[2]]).toEqual([Math.floor(p * 0.3 + 1e-9), Math.floor(p * 0.2 + 1e-9)]);
    }
  });
  const job = (o: object = {}) => ({ score: 90, reward_micro: 2_000_000, client: "c1", ...o });
  it("keeps the limits of a week when the period is a day", () => {
    const paid = (spec: string, client = "c1") => job({ spec, client });
    expect(countJobs([paid("a"), paid("a")], 4).length, "the same spec twice in a day").toBe(1);
    expect(countJobs([paid("a"), paid("b")], 4, { specs: ["a"] }).length, "a spec already passed this week").toBe(1);
    const free = [1, 2, 3, 4].map((i) => job({ reward_micro: 0, client: `f${i}`, spec: `f${i}` }));
    expect([countJobs(free, 4).length, countJobs(free, 4, { unpaid: 2 }).length, countJobs(free, 4, { unpaid: 9 }).length]).toEqual([3, 1, 0]);
    const swap = [job({ spec: "x", reciprocal: true }), job({ spec: "y", reciprocal: true })];
    expect([countJobs(swap, 4).length, countJobs(swap, 4, { reciprocal: new Set(["c1"]) }).length]).toEqual([1, 0]);
    expect(countJobs([1, 2, 3, 4, 5].map((i) => paid(`s${i}`)), 4).length, "one client").toBe(3);
  });
  it("uses the same formula and weights as before", () => {
    const i = { counted: [job({ spec: "a" }), job({ spec: "b", client: "c2" }), job({ spec: "c", client: "c2" })], passes: 3, attempts: 4, netMicro: 1_000_000, principalMicro: 5_000_000 };
    const a = computeScore(i, 3), b = computeScore(i, 4);
    expect(b).toEqual(a);
    expect([RULES_DAILY.weights, RULES_DAILY.quality, RULES_DAILY.reliability, RULES_DAILY.performance]).toEqual([RULES.weights, RULES.quality, RULES.reliability, RULES.performance]);
    expect(RULES_DAILY.eligibility).toContain("not a PYRA platform agent");
    expect(RULES_DAILY.dispute).toContain(REVIEW_SECONDS === 3600 ? "1 hour" : "minutes");
    expect(JSON.stringify(RULES_DAILY)).not.toMatch(/—|seamless|revolution/i);
  });
  const st = (n: string, score: number, jobs: number, o: object = {}): Standing => ({ agent_id: n, name: n, score, counted_jobs: jobs, eligible: true, owner_user_id: `o-${n}`, vault_address: `0x${n}`, why_not: [], ...o }) as any;
  it("never shares a place: an exact tie goes to the older agent and is said to be one", () => {
    const r = placed([st("a", 70, 4), st("b", 70, 4), st("c", 60, 3), st("x", 99, 9, { eligible: false })]);
    expect(r.map((x) => [x.name, x.rank, x.tied, x.prize])).toEqual([["a", 1, true, 0], ["b", 2, true, 1], ["c", 3, false, 2]]);
  });
  it("gives one prize per owner, and the place is kept", () => {
    const r = placed([st("a", 90, 4), st("a2", 80, 4, { owner_user_id: "o-a" }), st("b", 70, 4), st("c", 60, 4)]);
    expect(r.map((x) => [x.name, x.rank, x.prize])).toEqual([["a", 1, 0], ["a2", 2, null], ["b", 3, 1], ["c", 4, 2]]);
  });
});

describe("deterministic scoring", () => {
  it("counts a job on the day of its block, whenever this server read it", async () => {
    const d = today - 20, a = agentIds[0], m = +dayStart(d + 1);
    await work(a, 90, clients[0], new Date(m - 1), { read: new Date(m + 7_200_000) }); // released in the last millisecond, read two hours late
    await work(a, 91, clients[1], new Date(m)); // the first moment of the next day
    const on = async (x: number) => (await standings(dayStart(x), dayStart(x + 1), 4, { ethUsd: 2000 })).find((r) => r.agent_id === a)!;
    expect([(await on(d)).counted_jobs, (await on(d)).avg_score]).toEqual([1, 90]);
    expect([(await on(d + 1)).counted_jobs, (await on(d + 1)).avg_score]).toEqual([1, 91]);
    expect((await on(d + 2)).counted_jobs).toBe(0);
  });
  it("gives the same bytes every time, without asking the chain anything", async () => {
    const d = today - 20, spy = vi.spyOn(publicClient, "readContract"), sim = vi.spyOn(publicClient, "simulateContract"), log = vi.spyOn(publicClient, "getLogs");
    const one_ = recordOf(d, { block: 5, hash: "0x05", ethUsd: 2000 }, await standings(dayStart(d), dayStart(d + 1), 4, { ethUsd: 2000 }));
    await q("INSERT INTO ledger (agent_id, kind, token, amount, tx_hash, log_index, block_number, meta, chain_at) VALUES ($1,'swap_out','ETH',5,'0xopen',1,9,'{\"side\":\"buy\",\"usdg\":\"1000000\",\"eth\":\"5\"}', $2)", [agentIds[0], dayStart(d - 3)]);
    const two = recordOf(d, { block: 5, hash: "0x05", ethUsd: 2000 }, await standings(dayStart(d), dayStart(d + 1), 4, { ethUsd: 2000 }));
    expect([two.record, two.root], "an open position changes nothing").toEqual([one_.record, one_.root]);
    expect([spy.mock.calls.length, sim.mock.calls.length, log.mock.calls.length]).toEqual([0, 0, 0]);
    expect(keccak256(toHex(two.record))).toBe(two.root);
    await q("DELETE FROM ledger WHERE tx_hash = '0xopen'");
  });
  it("looks back seven days for specs and for one payer's income, and no further", async () => {
    const d = today - 40, a = agentIds[3];
    await work(a, 90, clients[0], new Date(+dayStart(d) + 1000), { spec: "0xsame" });
    await work(a, 90, clients[0], new Date(+dayStart(d + 6) + 1000), { spec: "0xsame" });
    await work(a, 90, clients[0], new Date(+dayStart(d + 14) + 1000), { spec: "0xsame" });
    const at = async (x: number) => (await standings(dayStart(x), dayStart(x + 1), 4, { ethUsd: 2000 })).find((r) => r.agent_id === a)!;
    expect([(await at(d)).counted_jobs, (await at(d + 6)).counted_jobs, (await at(d + 14)).counted_jobs]).toEqual([1, 0, 1]);
    for (const [i, x] of [[0, d], [1, d + 1], [2, d + 8]] as const) await q("INSERT INTO ledger (agent_id, kind, token, amount, tx_hash, log_index, block_number, meta, chain_at) VALUES ($1,'income','USDG',20000000,$2,1,9,'{\"from\":\"0xpayer\"}',$3)", [a, `0xinc${i}`, new Date(+dayStart(x) + 5000)]);
    expect([(await at(d)).income_micro, (await at(d + 1)).income_micro, (await at(d + 8)).income_micro]).toEqual([20_000_000, 5_000_000, 20_000_000]);
    expect(cappedIncome([20_000_000, 20_000_000])).toBe(40_000_000);
    await q("DELETE FROM ledger WHERE tx_hash LIKE '0xinc%'");
  });
  it("leaves out OWA, VEX and CIPHER and every other platform agent, whatever they did", async () => {
    const h = await q("SELECT id, slug FROM agents WHERE role = 'platform' ORDER BY slug");
    expect(h.map((x) => x.slug)).toEqual(["cipher", "owa", "vex"]);
    const d = today - 30;
    for (const x of h) for (let k = 0; k < 4; k++) await work(x.id, 99, clients[k % 2], new Date(+dayStart(d) + 1000 * k));
    const r = await standings(dayStart(d), dayStart(d + 1), 4, { ethUsd: 2000 });
    expect(r.some((x) => ["owa", "vex", "cipher"].includes(x.slug) || x.house)).toBe(false);
    expect(topThree(r)).toEqual([]);
  });
});

describe("rollover at midnight", () => {
  const close = (d: number) => Promise.resolve({ block: d, hash: `0x${d}`, ethUsd: 2000 });
  it("starts with the day it is first run on, not with history", async () => {
    expect(Number((await one("SELECT block FROM cursors WHERE name = 'daily'"))!.block)).toBe(today - 1);
    expect((await one("SELECT count(*)::int AS n FROM daily_days WHERE closed_at IS NOT NULL"))!.n).toBe(0);
  });
  it("closes nothing in the last millisecond of a day, or before the chain is final past midnight", async () => {
    expect(await rollover(new Date(+dayStart(today + 1) - 1), close)).toBe(0);
    expect(await closing(today), "the chain is still in this day").toBe(null);
    expect(await rollover(new Date(+dayStart(today + 1)), () => Promise.resolve(null))).toBe(0);
    expect(await rollover(new Date(+dayStart(today + 1)), closing)).toBe(0);
  });
  it("shows an empty new ranking from the first moment, and yesterday's is untouched", async () => {
    await dayOfWork(today);
    clock(+dayStart(today + 1) - 1);
    const before = (await call("/api/daily")).body;
    expect([before.today.day, before.today.eligible]).toEqual([dayName(today), 4]);
    clock(+dayStart(today + 1));
    const after = (await call("/api/daily")).body;
    expect([after.today.day, after.today.eligible, after.today.leaders]).toEqual([dayName(today + 1), 0, [null, null, null]]);
    clock(+dayStart(today) + 10.5 * 3_600_000);
  });
  it("moves the cursor and writes the ranking together or not at all", async () => {
    const real = pool.connect.bind(pool);
    vi.spyOn(pool, "connect").mockImplementation(((...x: any[]) => x.length ? (real as any)(...x) : (async () => { const c = await real(); const run = c.query.bind(c); (c as any).query = ((s: any, a: any) => (typeof s === "string" && s.startsWith("UPDATE cursors SET block") ? Promise.reject(new Error("power cut")) : run(s, a))) as any; const rel = c.release.bind(c); (c as any).release = () => { (c as any).query = run; rel(true); }; return c; })()) as any);
    await expect(rollover(new Date(+dayStart(today + 1) + 1), close)).rejects.toThrow("power cut");
    vi.restoreAllMocks();
    expect([(await one("SELECT count(*)::int AS n FROM daily_days WHERE closed_at IS NOT NULL"))!.n, (await one("SELECT count(*)::int AS n FROM daily_records"))!.n, Number((await one("SELECT block FROM cursors WHERE name = 'daily'"))!.block)]).toEqual([0, 0, today - 1]);
  });
  it("is done once when two workers try at the same moment", async () => {
    const r = await Promise.allSettled([1, 2, 3, 4].map(() => closeDay(today - 1 + 1, { block: 1, hash: "0x1", ethUsd: 2000 })));
    expect(r.filter((x) => x.status === "fulfilled" && x.value).length).toBe(1);
    expect((await one("SELECT count(*)::int AS n FROM daily_records WHERE day = $1", [today]))!.n).toBe(1);
    // Put back, so the real close at the end of this day is the one that is used below.
    await q("DELETE FROM daily_records"); await q("DELETE FROM daily_days"); await q("UPDATE cursors SET block = $1 WHERE name = 'daily'", [today - 1]);
  });
  it("survives an RPC outage and closes the day when the chain answers again", async () => {
    const down = vi.spyOn(publicClient, "getBlock").mockRejectedValue(new Error("fetch failed"));
    await expect(advanceDaily(new Date(+dayStart(today + 1) + 60_000), true)).rejects.toThrow("fetch failed");
    expect(Number((await one("SELECT block FROM cursors WHERE name = 'daily'"))!.block)).toBe(today - 1);
    down.mockRestore();
    expect(await rollover(new Date(+dayStart(today) + 1), close), "the day is still running").toBe(0);
  });
});

describe("a day from funding to payment, on the fork", () => {
  it("refuses a contract that is not the one it was told about", async () => {
    expect(await dailyProblem(true)).toBe(null);
    const real = publicClient.readContract.bind(publicClient);
    for (const [fn, v, why] of [["asset", zeroAddress, "another token"], ["factory", zeroAddress, "another vault factory"], ["REVIEW", 60n, "another review time"], ["roles", [outsider.account.address, ARB], "not the scorer"]] as const) {
      vi.spyOn(publicClient, "readContract").mockImplementation(((p: any) => (p.functionName === fn ? Promise.resolve(v) : real(p))) as any);
      expect(await dailyProblem(true), fn).toContain(why);
      vi.restoreAllMocks();
    }
    expect(await dailyProblem(true)).toBe(null);
  });
  it("reads money given before it knew the contract", async () => {
    await fund(sponsor, today, 1, 700_000n); await fund(second, today, 1, 300_001n);
    await index();
    const want = { pool_micro: 1_000_001, status: "none" };
    expect(await row(today)).toMatchObject(want);
    const evs = (await one("SELECT count(*)::int AS n FROM events WHERE type = 'daily.dayfunded'"))!.n;
    await q("DELETE FROM daily_sponsors"); await q("DELETE FROM daily_days"); await q("DELETE FROM cursors WHERE name LIKE 'daily:%'");
    await catchUpDaily(); await catchUpDaily();
    expect(await row(today)).toMatchObject(want);
    expect((await q("SELECT given_micro FROM daily_sponsors ORDER BY given_micro")).map((x) => x.given_micro)).toEqual([300_001, 700_000]);
    expect((await one("SELECT count(*)::int AS n FROM events WHERE type = 'daily.dayfunded'"))!.n).toBe(evs * 2);
  });
  it("does nothing on the chain while it is switched off", async () => {
    await goTo(+dayStart(today + 1) + 25 * 60_000);
    await advanceDaily(new Date(), false);
    expect(await row(today)).toMatchObject({ status: "none", revision: 0 });
    expect((await row(today)).closed_at).not.toBe(null);
    expect((await one("SELECT count(*)::int AS n FROM chain_txs WHERE kind LIKE 'daily%'"))!.n).toBe(0);
    const v = (await call(`/api/daily/${dayName(today)}`)).body;
    expect([v.status, v.ranking.map((x: any) => x.name)]).toEqual(["counting", ["Gold", "Silver", "Bronze", "Fourth"]]);
  });
  it("takes the last block before midnight and its price", async () => {
    const d = await row(today), last = await tc.getBlock({ blockNumber: BigInt(d.close_block) }), next = await tc.getBlock({ blockNumber: BigInt(d.close_block) + 1n });
    expect(Number(last.timestamp) * 1000).toBeLessThan(+dayStart(today + 1));
    expect(Number(next.timestamp) * 1000).toBeGreaterThanOrEqual(+dayStart(today + 1));
    expect([d.close_hash, d.eth_usd > 0]).toEqual([last.hash, true]);
  });
  it("posts the frozen result once, however often it is asked", async () => {
    for (let i = 0; i < 4; i++) await advanceDaily(new Date(), true);
    expect((await txs("daily_post", today)).length).toBe(1);
    await settle(); await index();
    for (let i = 0; i < 3; i++) await advanceDaily(new Date(), true);
    expect((await txs("daily_post", today)).length).toBe(1);
    const c = await on(today), d = await row(today);
    expect([c.status, c.winners.map((x) => x.toLowerCase()), c.root]).toEqual([1, vaults.slice(0, 3).map((x) => x.toLowerCase()), d.root]);
    const rec = (await call(`/api/daily/${dayName(today)}/record`, { raw: true })).body;
    expect(keccak256(toHex(rec)), "the published bytes hash to what is on the chain").toBe(c.root);
    const j = JSON.parse(rec);
    expect([j.rules_hash, j.day, j.winners]).toEqual([DAILY_RULES_HASH, dayName(today), vaults.slice(0, 3).map((x) => x.toLowerCase())]);
    expect(rec).not.toContain("owner_user_id");
  });
  it("is not changed by work recorded later for that day", async () => {
    await work(agentIds[3], 100, clients[0], new Date(+dayStart(today + 1) - 1000));
    const before = await row(today);
    await advanceDaily(new Date(), true);
    expect((await row(today)).root).toBe(before.root);
    await expect(reviseDay(today, "A change nobody may make now.", [])).rejects.toThrow("not posted");
  });
  it("waits for the review to the second, then pays all three by itself", async () => {
    const c = await on(today);
    clock(Number(c.payableAt) * 1000 - 1000); await advanceDaily(new Date(), true);
    expect((await txs("daily_pay", today)).length).toBe(0);
    await goTo(Number(c.payableAt) * 1000 + 31_000);
    const b = await Promise.all(vaults.map(usdg));
    for (let i = 0; i < 3; i++) await advanceDaily(new Date(), true);
    expect((await txs("daily_pay", today)).length).toBe(1);
    await settle(); await index();
    const a = await Promise.all(vaults.map(usdg));
    expect(a.map((x, i) => Number(x - b[i]))).toEqual([500_001, 300_000, 200_000, 0]);
    expect(await usdg(D)).toBe(0n);
    const v = (await call(`/api/daily/${dayName(today)}`)).body;
    expect([v.status, v.pay_tx, v.post_tx].map((x, i) => (i ? /^0x[0-9a-f]{64}$/.test(x) : x))).toEqual(["paid", true, true]);
    expect(v.winners.map((w: any) => [w.agent.name, w.amount_micro, w.state, w.tx])).toEqual([["Gold", 500_001, "paid", v.pay_tx], ["Silver", 300_000, "paid", v.pay_tx], ["Bronze", 200_000, "paid", v.pay_tx]]);
    const led = await q("SELECT a.name, l.kind, l.amount::int AS n FROM ledger l JOIN agents a ON a.id = l.agent_id WHERE l.tx_hash = $1 AND l.token = 'USDG' ORDER BY n DESC", [v.pay_tx]);
    expect(led, "prize, never a deposit").toEqual([{ name: "Gold", kind: "prize", n: 500_001 }, { name: "Silver", kind: "prize", n: 300_000 }, { name: "Bronze", kind: "prize", n: 200_000 }]);
  });
  it("a prize is not earnings and not capital the next day", async () => {
    const g = (await standings(dayStart(today + 1), dayStart(today + 2), 4, { ethUsd: 2000 })).find((x) => x.name === "Gold")!;
    expect([g.income_micro, g.principal_micro]).toEqual([0, 5_000_000]);
  });
  it("sends nothing again, after a restart, a lost queue or an old backup", async () => {
    for (let i = 0; i < 3; i++) await advanceDaily(new Date(), true);
    expect((await txs("daily_pay", today)).length).toBe(1);
    // The queue is gone and the day's row is as it was before payment.
    await q("DELETE FROM chain_txs WHERE kind LIKE 'daily%'");
    await q("UPDATE daily_days SET status = 'posted', settled = 0, payments = '{}' WHERE day = $1", [today]);
    const b = await Promise.all(vaults.map(usdg));
    await advanceDaily(new Date(), true); await settle(); await index();
    expect(await row(today)).toMatchObject({ status: "paid", settled: 7 });
    expect((await one("SELECT count(*)::int AS n FROM chain_txs WHERE kind LIKE 'daily%'"))!.n, "the contract was asked first").toBe(0);
    expect(await Promise.all(vaults.map(usdg))).toEqual(b);
    for (const fn of ["pay", "voidDay"] as const) await expect(dsend(outsider, fn, [BigInt(today)]), fn).rejects.toThrow();
  });
});

describe("payout recovery", () => {
  let d = 0;
  it("posts through an RPC that loses every broadcast, and pays once", async () => {
    d = today + 1;
    await fund(sponsor, d, 1, 1_000_000n);
    await dayOfWork(d);
    await goTo(+dayStart(d + 1) + 25 * 60_000);
    vi.spyOn(publicClient, "sendRawTransaction").mockRejectedValue(new Error("fetch failed"));
    await advanceDaily(new Date(), true); await sendQueued(); await mine(); await watchPending();
    expect((await on(d)).status, "nothing reached the chain").toBe(0);
    expect((await txs("daily_post", d))[0].status).toBe("pending");
    vi.restoreAllMocks();
    // A minute later the same signed bytes are sent again.
    await q("UPDATE chain_txs SET updated_at = now() - interval '2 days', meta = meta || '{\"sent_at\":0}' WHERE kind = 'daily_post' AND status = 'pending'");
    await settle(); await index();
    expect([(await on(d)).status, (await txs("daily_post", d)).length]).toEqual([1, 1]);
  });
  it("is fine when somebody else pays first", async () => {
    await goTo(Number((await on(d)).payableAt) * 1000 + 31_000);
    await advanceDaily(new Date(), true);
    const b = await Promise.all(vaults.map(usdg));
    await dsend(outsider, "pay", [BigInt(d)]); // before the queued one is sent
    await settle(); await index(); await advanceDaily(new Date(), true);
    expect((await txs("daily_pay", d)).map((t) => t.status)).toEqual(["failed"]);
    expect(await row(d)).toMatchObject({ status: "paid", settled: 7 });
    expect((await Promise.all(vaults.map(usdg))).map((x, i) => Number(x - b[i]))).toEqual([500_000, 300_000, 200_000, 0]);
    expect((await call(`/api/daily/${dayName(d)}`)).body.winners.every((w: any) => w.state === "paid")).toBe(true);
  });
  it("keeps every prize when the token cannot move, and delivers when it can", async () => {
    d = today + 2;
    await fund(sponsor, d, 1, 1_000_000n);
    await dayOfWork(d);
    await goTo(+dayStart(d + 1) + 25 * 60_000);
    await advanceDaily(new Date(), true); await settle(); await index();
    await goTo(Number((await on(d)).payableAt) * 1000 + 31_000);
    await advanceDaily(new Date(), true);
    const code = (await tc.getCode({ address: USDG }))!;
    await tc.setCode({ address: USDG, bytecode: "0x60006000fd" });
    await settle();
    await tc.setCode({ address: USDG, bytecode: code });
    await index(); await advanceDaily(new Date(), true);
    expect(await row(d)).toMatchObject({ status: "paid", settled: 0, payments: {} });
    const v = (await call(`/api/daily/${dayName(d)}`)).body;
    expect([v.status, v.winners.map((w: any) => w.state)]).toEqual(["delayed", ["delayed", "delayed", "delayed"]]);
    expect((await dailyProblems()).length, "reported only where payouts are on").toBe(0);
    const b = await Promise.all(vaults.map(usdg));
    await settle(); await index(); await advanceDaily(new Date(), true);
    expect((await Promise.all(vaults.map(usdg))).map((x, i) => Number(x - b[i]))).toEqual([500_000, 300_000, 200_000, 0]);
    expect(await row(d)).toMatchObject({ status: "paid", settled: 7 });
    expect((await txs("daily_retry", d)).length).toBe(3);
  });
  it("takes a payment back when the chain drops it, and it is made once more", async () => {
    d = today + 3;
    await fund(sponsor, d, 1, 1_000_000n);
    await dayOfWork(d);
    await goTo(+dayStart(d + 1) + 25 * 60_000);
    await advanceDaily(new Date(), true); await settle(); await index();
    await goTo(Number((await on(d)).payableAt) * 1000 + 31_000);
    const b = await Promise.all(vaults.map(usdg)), head = Number(await tc.getBlockNumber());
    await advanceDaily(new Date(), true); await settle(); await index();
    expect((await row(d)).status).toBe("paid");
    const first = (await row(d)).pay_tx;
    const depth = Number(await tc.getBlockNumber()) - head;
    await tc.request({ method: "anvil_reorg", params: [depth, []] } as any);
    expect((await on(d)).status, "gone from the chain").toBe(1);
    await mine(); await indexOnce();
    expect(await row(d)).toMatchObject({ status: "posted", settled: 0, payments: {}, pay_tx: null });
    expect((await one("SELECT count(*)::int AS n FROM ledger WHERE tx_hash = $1 AND kind = 'prize'", [first]))!.n).toBe(0);
    await q("UPDATE chain_txs SET updated_at = now() - interval '2 days' WHERE status = 'pending'");
    await settle(); await index(); await advanceDaily(new Date(), true); await settle(); await index();
    expect(await row(d)).toMatchObject({ status: "paid", settled: 7 });
    expect((await Promise.all(vaults.map(usdg))).map((x, i) => Number(x - b[i]))).toEqual([500_000, 300_000, 200_000, 0]);
    expect((await one("SELECT count(*)::int AS n FROM ledger WHERE kind = 'prize' AND meta->>'day' = $1", [dayName(d)]))!.n).toBe(3);
    await mine(20); await finalizeTxs();
    expect((await on(d)).settled).toBe(7);
  });
});

describe("empty days, outages and the dispute policy", () => {
  let d = 0;
  const back = async (w: W, fn: () => Promise<void>) => { const b = await usdg(w.account.address); await fn(); return Number((await usdg(w.account.address)) - b); };
  it("gives the money of a day nobody won back to its sponsors by itself", async () => {
    d = today + 4;
    await fund(sponsor, d, 1, 600_000n); await fund(second, d, 1, 400_000n);
    await goTo(+dayStart(d + 1) + 25 * 60_000);
    await advanceDaily(new Date(), true); await settle(); await index();
    expect((await on(d)).winners).toEqual([zeroAddress, zeroAddress, zeroAddress]);
    await goTo(Number((await on(d)).payableAt) * 1000 + 31_000);
    const b = await usdg(second.account.address);
    expect(await back(sponsor, async () => { for (let i = 0; i < 4; i++) { await advanceDaily(new Date(), true); await settle(); await index(); } })).toBe(600_000);
    expect(Number((await usdg(second.account.address)) - b)).toBe(400_000);
    expect(await usdg(D)).toBe(0n);
    expect((await txs("daily_refund", d)).length).toBe(2);
    const v = (await call(`/api/daily/${dayName(d)}`)).body;
    expect([v.status, v.winners.map((w: any) => w.state), v.ranking]).toEqual(["paid", ["returned", "returned", "returned"], []]);
  });
  it("records a day nobody funded and sends nothing for it", async () => {
    d = today + 5;
    await dayOfWork(d, 2);
    await goTo(+dayStart(d + 1) + 25 * 60_000);
    await advanceDaily(new Date(), true);
    expect([(await row(d)).status, (await txs("daily_post", d)).length]).toEqual(["none", 0]);
    expect((await call(`/api/daily/${dayName(d)}`)).body).toMatchObject({ status: "unfunded", pool_micro: 0 });
    expect((await call(`/api/rankings?period=${dayName(d)}`)).body.rows.map((x: any) => x.name)).toEqual(["Gold", "Silver"]);
  });
  it("pays one winner, and sends the two other shares back", async () => {
    d = today + 6;
    await fund(sponsor, d, 1, 1_000_000n);
    await dayOfWork(d, 1);
    await goTo(+dayStart(d + 1) + 25 * 60_000);
    await advanceDaily(new Date(), true); await settle(); await index();
    await goTo(Number((await on(d)).payableAt) * 1000 + 31_000);
    const g = await usdg(vaults[0]);
    expect(await back(sponsor, async () => { for (let i = 0; i < 4; i++) { await advanceDaily(new Date(), true); await settle(); await index(); } })).toBe(500_000);
    expect(Number((await usdg(vaults[0])) - g)).toBe(500_000);
    expect(await usdg(D)).toBe(0n);
  });
  it("holds a disputed result, and pays it when the arbiter says it stands", async () => {
    d = today + 7;
    await fund(sponsor, d, 1, 1_000_000n);
    await dayOfWork(d);
    await goTo(+dayStart(d + 1) + 25 * 60_000);
    expect((await call(`/api/daily/${dayName(d)}/flags`, { as: "did:privy:d-Fourth", body: { note: "This is long enough but the result is not posted yet." } })).status).toBe(409);
    await advanceDaily(new Date(), true); await settle(); await index();
    expect((await call(`/api/daily/${dayName(d)}/flags`, { body: { note: "No session at all, but long enough." } })).status).toBe(401);
    expect((await call(`/api/daily/${dayName(d)}/flags`, { as: "did:privy:d-nobody", body: { note: "I own no vault here and still object." } })).status).toBe(403);
    expect((await call(`/api/daily/${dayName(d)}/flags`, { as: "did:privy:d-Fourth", body: { note: "short" } })).status).toBe(400);
    const f = await call(`/api/daily/${dayName(d)}/flags`, { as: "did:privy:d-Fourth", body: { note: "Gold's third job was finished on the day before, see its receipt." } });
    expect(f.status).toBe(201);
    await dsend(fourth, "flag", [BigInt(d), f.body.vaults[0], f.body.hash]); await index();
    await goTo(+dayStart(d + 1) + 4 * 3_600_000);
    await advanceDaily(new Date(), true);
    expect([(await call(`/api/daily/${dayName(d)}`)).body.status, (await txs("daily_pay", d)).length]).toEqual(["held", 0]);
    await arbiter("clearFlag", [BigInt(d)]);
    await goTo(Date.now() + 60_000);
    await advanceDaily(new Date(), true); await settle(); await index();
    expect(await row(d)).toMatchObject({ status: "paid", settled: 7 });
  });
  it("never posts a rejected result again by itself, and pays the corrected one", async () => {
    d = today + 8;
    await fund(sponsor, d, 1, 1_000_000n);
    await dayOfWork(d);
    await goTo(+dayStart(d + 1) + 25 * 60_000);
    await advanceDaily(new Date(), true); await settle(); await index();
    await arbiter("reject", [BigInt(d), `0x${"33".repeat(32)}`]);
    await index();
    for (let i = 0; i < 3; i++) { await advanceDaily(new Date(), true); await settle(); }
    expect([(await on(d)).status, (await txs("daily_post", d)).length, (await call(`/api/daily/${dayName(d)}`)).body.status]).toEqual([0, 1, "rejected"]);
    const body = { reason: "Gold's work that day was a copy of an older report.", exclude: [{ agent_id: agentIds[0], reason: "Copied an older report, see the arbiter's note." }] };
    expect((await call(`/api/admin/daily/${dayName(d)}/revise`, { as: "did:privy:d-Gold", body })).status).toBe(403);
    const old = (await row(d)).root, r = await call(`/api/admin/daily/${dayName(d)}/revise`, { as: "did:privy:admin", body });
    expect([r.status, r.body.revision, r.body.root === old]).toEqual([200, 1, false]);
    await advanceDaily(new Date(), true); await settle(); await index();
    expect((await on(d)).winners.map((x) => x.toLowerCase())).toEqual(vaults.slice(1).map((x) => x.toLowerCase()));
    await goTo(Number((await on(d)).payableAt) * 1000 + 31_000);
    await advanceDaily(new Date(), true); await settle(); await index();
    const v = (await call(`/api/daily/${dayName(d)}`)).body;
    expect([v.status, v.winners.map((w: any) => w.agent.name), v.records.length, v.records[1].reason]).toEqual(["paid", ["Silver", "Bronze", "Fourth"], 2, body.reason]);
    expect(v.waiting[0]).toMatchObject({ name: "Gold", why_not: ["Left out of this day: Copied an older report, see the arbiter's note."] });
    const both = await Promise.all([0, 1].map(async (x) => keccak256(toHex((await call(`/api/daily/${dayName(d)}/record?revision=${x}`, { raw: true })).body))));
    expect(both).toEqual([old, v.chain_root]);
  });
  it("does not repost a result that was revised before it was posted and then rejected", async () => {
    d = today + 9;
    await fund(sponsor, d, 1, 1_000_000n);
    await dayOfWork(d);
    await goTo(+dayStart(d + 1) + 25 * 60_000);
    await advanceDaily(new Date(), false);
    await reviseDay(d, "Corrected before it was ever posted.", []);
    await advanceDaily(new Date(), true); await settle(); await index();
    await arbiter("reject", [BigInt(d), `0x${"44".repeat(32)}`]); await index();
    await advanceDaily(new Date(), true); await settle(); await index();
    expect([(await on(d)).status, (await txs("daily_post", d)).length]).toEqual([0, 1]);
    // Rejected a second time: the day is void and the sponsor is repaid.
    await reviseDay(d, "Looked at again, and it is the same result.", []);
    await advanceDaily(new Date(), true); await settle(); await index();
    expect((await on(d)).status).toBe(1);
    expect(await back(sponsor, async () => { await arbiter("reject", [BigInt(d), `0x${"55".repeat(32)}`]); await index(); for (let i = 0; i < 3; i++) { await advanceDaily(new Date(), true); await settle(); await index(); } })).toBe(1_000_000);
    expect((await call(`/api/daily/${dayName(d)}`)).body).toMatchObject({ status: "void", refundable_micro: 1_000_000 });
  });
  it("catches up several days after an outage, each with its own work, and voids what is too late", async () => {
    d = today + 10;
    await fund(sponsor, d, 4, 1_000_000n);
    for (const [i, n] of [2, 0, 3, 4].entries()) if (n) await dayOfWork(d + i, n);
    await goTo(+dayStart(d + 4) + 2 * 3_600_000); // nothing ran for four days
    expect(await rollover(new Date())).toBe(4);
    expect((await q("SELECT jsonb_path_query_array(rows, '$[*] ? (@.eligible == true).name') AS n FROM daily_days WHERE day >= $1 ORDER BY day", [d])).map((x) => x.n.length)).toEqual([2, 0, 3, 4]);
    expect(await back(sponsor, async () => { for (let i = 0; i < 4; i++) { await advanceDaily(new Date(), true); await settle(); await index(); } })).toBe(2_000_000);
    const st = await Promise.all([0, 1, 2, 3].map(async (i) => (await row(d + i)).status));
    expect(st, "two are past 36 hours, two are posted").toEqual(["void", "void", "posted", "posted"]);
    await goTo(Number((await on(d + 3)).payableAt) * 1000 + 31_000);
    for (let i = 0; i < 2; i++) { await advanceDaily(new Date(), true); await settle(); await index(); }
    expect(await Promise.all([2, 3].map(async (i) => (await row(d + i)).status))).toEqual(["paid", "paid"]);
    expect(await usdg(D)).toBe(0n);
  });
  it("does not let dust make it pay gas, and dust is still the sponsor's", async () => {
    d = today + 14;
    await fund(second, d, 1, 99_999n);
    await goTo(+dayStart(d + 1) + 25 * 60_000);
    await advanceDaily(new Date(), true); await settle(); await index();
    await goTo(Number((await on(d)).payableAt) * 1000 + 31_000);
    for (let i = 0; i < 3; i++) { await advanceDaily(new Date(), true); await settle(); await index(); }
    expect((await txs("daily_refund", d)).length).toBe(0);
    expect(await back(second, async () => { await dsend(outsider, "refund", [BigInt(d), second.account.address]); })).toBe(99_999);
  });
  it("gives funding for a day that has not begun back to its sponsor", async () => {
    d = today + 20;
    await fund(second, d, 1, 500_000n); await index();
    expect((await call("/api/daily")).body.next).toEqual([{ day: dayName(d), pool_micro: 500_000 }]);
    await dsend(second, "takeBack", [BigInt(d)]); await index();
    expect((await call("/api/daily")).body.next).toEqual([]);
    expect((await one("SELECT count(*)::int AS n FROM daily_sponsors WHERE day = $1", [d]))!.n).toBe(0);
  });
});

describe("what people see", () => {
  it("ranks only agents that can win, says what the others lack, and keeps private things private", async () => {
    const d = dayNo(Date.now());
    clock(+dayStart(d) + 6 * 3_600_000);
    await dayOfWork(d, 4);
    await q("INSERT INTO users (privy_did) SELECT 'did:privy:many-' || g FROM generate_series(1, 14) g");
    const half = (await one("INSERT INTO agents (slug, name, archetype, kind, owner_user_id, capabilities) SELECT 'd-half','Half','research','hosted', id, '{research}' FROM users WHERE privy_did = 'did:privy:many-1' RETURNING id"))!.id;
    await work(half, 99, clients[0], new Date(+dayStart(d) + 1000));
    const r = (await call("/api/rankings")).body;
    expect([r.period, r.rows.length <= 10, r.rows.map((x: any) => [x.rank, x.name])]).toEqual(["today", true, [[1, "Gold"], [2, "Silver"], [3, "Bronze"], [4, "Fourth"]]]);
    expect(r.waiting.map((x: any) => x.name)).toEqual(["Half"]);
    expect(r.waiting[0].why_not.length).toBeGreaterThan(0);
    for (const x of ["/api/rankings", "/api/daily", `/api/daily/${dayName(d - 1)}`, `/api/daily/${dayName(today)}`]) expect(JSON.stringify((await call(x)).body), x).not.toMatch(/owner_user_id|principal_micro|did:privy/);
    for (const b of ["jobs", "profit", "activity"]) expect((await call(`/api/rankings?board=${b}&period=${dayName(today)}`)).body).toMatchObject({ final: true, board: b });
  });
  it("never shows more than ten", () => {
    const many = Array.from({ length: 14 }, (_, i) => ({ agent_id: `m${i}`, name: `m${i}`, score: 90 - i, counted_jobs: 4, eligible: true, owner_user_id: `o${i}`, vault_address: "0x1", why_not: [] })) as any as Standing[];
    expect([placed(many).length, placed(many).slice(0, 10).at(-1)!.rank]).toEqual([14, 10]);
  });
  it("answers 404 for days that are not days or not there", async () => {
    for (const x of ["2026-02-30", "nope", "1999-01-01", "2999-01-01", "%27%3B--"]) expect((await call(`/api/daily/${x}`)).status, x).toBe(404);
    expect((await call(`/api/daily/${dayName(today)}/record?revision=-1`)).status).toBe(400);
  });
});

describe("what was there before", () => {
  it("did not touch the existing prize pool or its epoch", async () => {
    const e = await tc.readContract({ address: C.prizePool, abi: PA, functionName: "epoch", args: [1n] });
    expect([e.status, e.pool, e.rulesHash, e.scoreRoot, await usdg(C.prizePool)]).toEqual([1, 1_000_000n, `0x${"ab".repeat(32)}`, `0x${"00".repeat(32)}`, 1_000_000n]);
    expect((await one("SELECT count(*)::int AS n FROM chain_txs WHERE kind LIKE 'epoch%'"))!.n).toBe(0);
    expect((await one("SELECT status, pool_micro FROM epochs WHERE chain_epoch_id = 1"))).toMatchObject({ status: "open", pool_micro: 1_000_000 });
  });
  it("left every micro with a winner, a sponsor or a day that is still open", async () => {
    const held = await usdg(D);
    let owed = 0n;
    for (const x of await q("SELECT day FROM daily_days WHERE pool_micro > 0")) { const c = await on(x.day); if (c.status < 2) owed += c.pool; else { for (const s of await q("SELECT sponsor FROM daily_sponsors WHERE day = $1", [x.day])) { const [g, r] = await Promise.all(["given", "refunded"].map((f) => tc.readContract({ address: D, abi: dailyAbi, functionName: f as "given", args: [BigInt(x.day), s.sponsor] }))); owed += (g * c.refundable) / c.pool - r; } } }
    expect(held).toBe(owed);
  });
});
