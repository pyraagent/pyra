/** The whole reward lifecycle on a separate pool with a 15-minute window, deployed by its own script beside the normal one. Own fork. */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createTestClient, createWalletClient, http, parseAbi, publicActions, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.hoisted(() => { process.env.ACCELERATED_DISPUTE_SECONDS = "900"; });

import { erc20Abi, factoryAbi, vaultAbi } from "../src/abi.js";
import { contracts, DISPUTE_SECONDS, network, UNIV4, USDG } from "../src/config.js";
import { migrate, one, pool, q } from "../src/db.js";
import { agentIdToBytes32, indexOnce } from "../src/indexer.js";
import { advanceEpochs, EPOCH_RULES_HASH, openEpoch, RULES, RULES_HASH, rulesText, rulesVersion, windowProblem, windowWords } from "../src/score.js";
import { sendQueued, watchPending } from "../src/txs.js";

const C = contracts!, NORMAL = C.prizePool;
const chain = { ...network.chain, rpcUrls: { default: { http: [process.env.RPC_URL!] } } };
const tc = createTestClient({ chain, mode: "anvil", cacheTime: 0, transport: http() }).extend(publicActions);
const wallet = () => createWalletClient({ account: privateKeyToAccount(generatePrivateKey()), chain, transport: http() });
type W = ReturnType<typeof wallet>;
const [gold, silver, bronze, sponsor, outsider] = Array.from({ length: 5 }, wallet);
const PA = parseAbi(["struct E { uint64 start; uint64 end; uint64 finalizableAt; uint8 status; bool flagged; uint128 pool; uint128 rolledIn; bytes32 rulesHash; bytes32 scoreRoot; address[3] winners; bool[3] claimed; }", "function epoch(uint256) view returns (E)", "function fund(uint256,uint128)", "function finalize(uint256)", "function claim(uint256,uint8)", "function flag(uint256,address,bytes32)", "function reject(uint256,bytes32)", "function createEpoch(uint64,uint64,bytes32)", "function factory() view returns (address)", "function roles() view returns (address scorer, address arbiter)", "function owner() view returns (address)"]);
const mine = () => tc.mine({ blocks: 12 });
const settle = async () => { for (let i = 0; i < 8; i++) { await sendQueued(); await mine(); await watchPending(); if (!(await one("SELECT 1 FROM chain_txs WHERE status IN ('queued','pending')"))) break; } };
const index = async () => { await mine(); for (let i = 0; i < 20; i++) { const r = await indexOnce(); if (!r || r.to >= r.head - 8n) break; } };
const send = async (w: W, p: any) => { const hash = await w.writeContract({ ...p, account: w.account, chain }); const r = await tc.waitForTransactionReceipt({ hash }); if (r.status !== "success") throw new Error("reverted"); return r; };
const usdg = (a: Address) => tc.readContract({ address: USDG, abi: erc20Abi, functionName: "balanceOf", args: [a] });
const approve = (w: W, to: Address, amount: bigint) => send(w, { address: USDG, abi: parseAbi(["function approve(address,uint256) returns (bool)"]), functionName: "approve", args: [to, amount] });
const on = (id: number, p: Address) => tc.readContract({ address: p, abi: PA, functionName: "epoch", args: [BigInt(id)] });
const row = async () => (await one("SELECT * FROM epochs ORDER BY id DESC LIMIT 1"))!;
const refused = async (w: W, fn: string, args: unknown[]) => expect(send(w, { address: C.prizePool, abi: PA, functionName: fn, args }), fn).rejects.toThrow();
const vaults: Address[] = [];
let fast: Address, normalId = 0;

beforeAll(async () => {
  await migrate();
  await tc.impersonateAccount({ address: UNIV4.poolManager });
  await tc.setBalance({ address: UNIV4.poolManager, value: 10n ** 18n });
  for (const w of [gold, silver, bronze, sponsor, outsider]) {
    await tc.setBalance({ address: w.account.address, value: 10n ** 18n });
    const h = (await tc.request({ method: "eth_sendTransaction", params: [{ from: UNIV4.poolManager, to: USDG, data: ("0xa9059cbb" + w.account.address.slice(2).padStart(64, "0") + (40_000_000).toString(16).padStart(64, "0")) as Hex }] } as any)) as Hex;
    await tc.waitForTransactionReceipt({ hash: h });
  }
  // An epoch already funded on the normal pool, which nothing here may touch.
  const coord = createWalletClient({ account: privateKeyToAccount(process.env.COORDINATOR_PRIVATE_KEY as Hex), chain, transport: http() }), now = (await tc.getBlock()).timestamp;
  await send(coord as any, { address: NORMAL, abi: PA, functionName: "createEpoch", args: [now, now + 86_400n, RULES_HASH] });
  normalId = 1;
  await approve(sponsor, NORMAL, 1_000_000n);
  await send(sponsor, { address: NORMAL, abi: PA, functionName: "fund", args: [1n, 1_000_000n] });
  // The real deployment script, beside the existing contracts.
  const exe = join(homedir(), ".foundry", "bin", process.platform === "win32" ? "forge.exe" : "forge"), dir = fileURLToPath(new URL("../../contracts", import.meta.url));
  const roles = { admin: "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266", coordinator: "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC", arbiter: "0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65" };
  execFileSync(existsSync(exe) ? exe : "forge", ["script", "script/DeployAccelerated.s.sol:DeployAccelerated", "--rpc-url", process.env.RPC_URL!, "--broadcast", "--slow"], { cwd: dir, stdio: "pipe", env: { ...process.env, DEPLOYER_PRIVATE_KEY: "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80", START_BLOCK: String(await tc.getBlockNumber()), PYRA_BASE: "fork-test", PYRA_DEPLOYMENT: "fork-accelerated", PYRA_ADMIN: roles.admin, PYRA_COORDINATOR: roles.coordinator, PYRA_ARBITER: roles.arbiter, DISPUTE_SECONDS: "900" } });
  fast = JSON.parse(readFileSync(join(dir, "deployments", "fork-accelerated.json"), "utf8")).prizePool;
}, 300_000);
afterAll(async () => { (C as any).prizePool = NORMAL; await pool.end(); });

/** A real vault and deposit. Finished work is written to the tables, because scoring has its own tests and is not what differs here. */
async function contender(w: W, name: string, scores: number[]) {
  const u = (await one("INSERT INTO users (privy_did) VALUES ($1) RETURNING id", [`did:privy:acc-${name}`]))!.id;
  await q("INSERT INTO user_wallets (address, user_id, kind) VALUES ($1,$2,'external')", [w.account.address.toLowerCase(), u]);
  const a = (await one("INSERT INTO agents (slug, name, archetype, kind, owner_user_id, capabilities) VALUES ($1,$2,'research','hosted',$3,'{research}') RETURNING id", [`acc-${name.toLowerCase()}`, name, u]))!.id;
  await send(w, { address: C.factory, abi: factoryAbi, functionName: "createVault", args: [agentIdToBytes32(a), { permission: { operator: privateKeyToAccount(process.env.OPERATOR_PRIVATE_KEY as Hex).address, expiresAt: (await tc.getBlock()).timestamp + 86_400n, maxImpactBps: 100, perTxLimit: 1_000_000n, dailyLimit: 1_000_000n, totalLimit: 1_000_000n }, payees: [], adapters: [], escrows: [C.escrow], tokens: [] }] });
  await index();
  const v = (await one("SELECT vault_address AS v FROM agents WHERE id = $1", [a]))!.v as Address;
  await approve(w, v, 5_000_000n); await send(w, { address: v, abi: vaultAbi, functionName: "deposit", args: [5_000_000n] }); await index();
  const clients = await q("INSERT INTO users (privy_did) VALUES ($1),($2) RETURNING id", [`did:privy:acc-${name}-c1`, `did:privy:acc-${name}-c2`]);
  for (const [i, s] of scores.entries()) {
    const j = (await one("INSERT INTO jobs (title, spec, acceptance, capability, reward_micro, spec_hash, client_user_id, assigned_agent_id, status, deadline, completed_at) VALUES ('Finished work','Finished work for the accelerated test.','[]','research',2000000,$1,$2,$3,'released', now() + interval '1 day', now()) RETURNING id", [`0x${name}${i}`, clients[i % 2].id, a]))!.id;
    const r = (await one("INSERT INTO runs (agent_id, job_id, kind, status, budget_micro, ended_at) VALUES ($1,$2,'job','passed',0, now()) RETURNING id", [a, j]))!.id;
    await q("INSERT INTO verifications (run_id, job_id, agent_id, passed, score, checks, review, report_hash) VALUES ($1,$2,$3,true,$4,'[]','{}','0x00')", [r, j, a, s]);
  }
  vaults.push(v);
}

describe("accelerated rewards on testnet", () => {
  it("is a separate contract on the same factory and roles, and leaves the normal one alone", async () => {
    expect(fast.toLowerCase()).not.toBe(NORMAL.toLowerCase());
    const read = (f: any) => Promise.all([NORMAL, fast].map((address) => tc.readContract({ address, abi: PA, functionName: f })));
    for (const f of ["factory", "owner", "roles"]) { const [a, b] = await read(f); expect(b, f).toEqual(a); }
    const dir = fileURLToPath(new URL("../../contracts/deployments", import.meta.url));
    expect(JSON.parse(readFileSync(join(dir, "fork-test.json"), "utf8")).prizePool, "the live file was only read").toBe(NORMAL);
  });
  it("is refused by a server set for another window, whichever way round", async () => {
    expect(DISPUTE_SECONDS).toBe(900);
    expect(await windowProblem()).toContain("is 2 days and this server is set for 15 minutes");
    await expect(openEpoch(new Date(), new Date(Date.now() + 60_000))).rejects.toThrow("will not run epochs on it");
    await advanceEpochs("all");
    expect((await one("SELECT count(*)::int AS n FROM chain_txs"))!.n, "nothing was queued on the normal pool").toBe(0);
    (C as any).prizePool = fast;
    expect(await windowProblem()).toBe(null);
  });
  it("commits to its own words, and to the same scoring", () => {
    expect(EPOCH_RULES_HASH).not.toBe(RULES_HASH);
    expect([rulesVersion(EPOCH_RULES_HASH), rulesVersion(RULES_HASH)]).toEqual([3, 3]);
    const t = rulesText(EPOCH_RULES_HASH) as any, { dispute, accelerated, ...same } = t, { dispute: normal, ...rest } = RULES as any;
    expect(same).toEqual(rest);
    expect(dispute).toBe(normal.replace("2 days", "15 minutes")); expect(normal).toContain("2 days"); expect(accelerated).toContain("testnet");
    expect([windowWords(900), windowWords(172_800), windowWords(3600)]).toEqual(["15 minutes", "2 days", "1 hour"]);
  });
  it("runs from proposal through the window, a dispute, a rejection and a new proposal to 50, 30 and 20 percent", async () => {
    await index();
    for (const [w, n, s] of [[gold, "Gold", [95, 95, 95]], [silver, "Silver", [85, 85, 85]], [bronze, "Bronze", [75, 75, 75]]] as const) await contender(w, n, [...s]);
    const now = Number((await tc.getBlock()).timestamp);
    await openEpoch(new Date((now - 3600) * 1000), new Date((now + 40) * 1000)); await settle(); await index();
    const e = await row(), id = Number(e.chain_epoch_id);
    expect([e.status, e.rules_hash]).toEqual(["open", EPOCH_RULES_HASH]);
    await approve(sponsor, fast, 1_000_001n);
    await send(sponsor, { address: fast, abi: PA, functionName: "fund", args: [BigInt(id), 1_000_001n] }); await index();
    await vi.waitFor(() => { if (Date.now() < new Date(e.ends_at).getTime() + 1500) throw new Error("running"); }, { timeout: 90_000, interval: 1000 });
    await mine(); await advanceEpochs(); await settle(); await index();
    let p = await on(id, fast);
    expect(p.winners.map((x) => x.toLowerCase())).toEqual(vaults.map((x) => x.toLowerCase()));
    const proposedAt = Number(p.finalizableAt) - 900;
    expect(Number(p.finalizableAt) - proposedAt).toBe(900);
    await refused(outsider, "finalize", [BigInt(id)]); await refused(outsider, "claim", [BigInt(id), 0]);
    // Disputed by a vault owner, which extends it once by the same window. The arbiter rejects.
    await refused(outsider, "flag", [BigInt(id), vaults[0], `0x${"11".repeat(32)}`]);
    await send(silver, { address: fast, abi: PA, functionName: "flag", args: [BigInt(id), vaults[1], `0x${"11".repeat(32)}`] });
    p = await on(id, fast); expect(p.flagged).toBe(true);
    await refused(bronze, "flag", [BigInt(id), vaults[2], `0x${"22".repeat(32)}`]);
    const ARB = "0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65" as Address;
    await tc.impersonateAccount({ address: ARB }); await tc.setBalance({ address: ARB, value: 10n ** 18n });
    const arb = createWalletClient({ account: ARB, chain, transport: http() });
    await tc.waitForTransactionReceipt({ hash: await arb.writeContract({ address: fast, abi: PA, functionName: "reject", args: [BigInt(id), `0x${"33".repeat(32)}`] }) });
    await index(); expect((await row()).status).toBe("open");
    await advanceEpochs(); await settle(); await index();
    p = await on(id, fast);
    // To the second.
    await tc.setNextBlockTimestamp({ timestamp: p.finalizableAt - 1n }); await refused(outsider, "finalize", [BigInt(id)]);
    await tc.setNextBlockTimestamp({ timestamp: p.finalizableAt + 1n }); await mine();
    await q("UPDATE epochs SET finalizable_at = now() - interval '2 minutes' WHERE id = $1", [e.id]);
    await advanceEpochs(); await settle(); await index();
    expect((await row()).status, "finalized by the server").toBe("finalized");
    const before = await Promise.all(vaults.map(usdg));
    for (const [rank, want] of [[0, 500_001n], [1, 300_000n], [2, 200_000n]] as const) {
      await send(outsider, { address: fast, abi: PA, functionName: "claim", args: [BigInt(id), rank] });
      expect((await usdg(vaults[rank])) - before[rank]).toBe(want);
      await refused(outsider, "claim", [BigInt(id), rank]);
    }
    expect(await usdg(fast), "nothing left behind").toBe(0n);
    await index();
    expect(Object.keys((await row()).claims)).toEqual(["0", "1", "2"]);
    await refused(outsider, "fund", [BigInt(id), 1n]);
  });
  it("did not touch the funded epoch on the normal pool", async () => {
    const e = await on(normalId, NORMAL);
    expect([e.status, e.pool, e.flagged, e.rulesHash, e.winners.every((w) => /^0x0+$/.test(w)), await usdg(NORMAL)]).toEqual([1, 1_000_000n, false, RULES_HASH, true, 1_000_000n]);
  });
});
