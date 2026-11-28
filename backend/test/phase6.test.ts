/** Phase 6: what happens when things go wrong. Own fork, because it drops blocks and stops the miner. */
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync , readdirSync } from "node:fs";
import { createServer, request, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTestClient, createWalletClient, http, parseAbi, publicActions, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";

// The first endpoint is dead for the whole file, so everything below also runs on the second.
vi.hoisted(() => { process.env.RPC_URL = `http://127.0.0.1:9,${process.env.RPC_URL}`; });

import { erc20Abi, factoryAbi, prizeAbi, vaultAbi } from "../src/abi.js";
import { newApiKey } from "../src/auth.js";
import { backup, backupDue, restore } from "../src/backup.js";
import { checkEndpoints, publicClient, reader, signerAddress } from "../src/chain.js";
import { contracts, network, RPC_URLS, UNIV4, USDG } from "../src/config.js";
import { migrate, one, pool, q } from "../src/db.js";
import { compileSolidity, htmlToText, isBlockedIp } from "../src/evidence.js";
import { alerts, problems } from "../src/health.js";
import { agentIdToBytes32, indexOnce } from "../src/indexer.js";
import { advanceEpochs, RULES_HASH } from "../src/score.js";
import { attachWs, createApp } from "../src/server.js";
import { enqueueTx, finalizeTxs, nextNonce, refOf, sendQueued, watchPending } from "../src/txs.js";

const C = contracts!, NODE = RPC_URLS[1], chain = { ...network.chain, rpcUrls: { default: { http: [NODE] } } };
const tc = createTestClient({ chain, mode: "anvil", cacheTime: 0, transport: http(NODE, { timeout: 180_000 }) }).extend(publicActions);
const wallet = () => createWalletClient({ account: privateKeyToAccount(generatePrivateKey()), chain, transport: http(NODE, { timeout: 120_000 }) });
type W = ReturnType<typeof wallet>;
const [owner, other] = [wallet(), wallet()];
const operator = createWalletClient({ account: privateKeyToAccount(process.env.OPERATOR_PRIVATE_KEY as Hex), chain, transport: http(NODE) });
const coordinator = createWalletClient({ account: privateKeyToAccount(process.env.COORDINATOR_PRIVATE_KEY as Hex), chain, transport: http(NODE) });
const mine = (n = 12) => tc.mine({ blocks: n });
const index = async () => { await mine(); for (let i = 0; i < 30; i++) { const r = await indexOnce(); if (!r || (r.to >= r.head - 8n && r.from !== r.to)) break; if (r.from === r.to && r.to >= r.head - 8n) break; } };
const send = async (w: W, p: any) => { const hash = await w.writeContract({ ...p, account: w.account, chain }); const r = await tc.waitForTransactionReceipt({ hash }); if (r.status !== "success") throw new Error("reverted"); return r; };
const usdg = (a: Address) => tc.readContract({ address: USDG, abi: erc20Abi, functionName: "balanceOf", args: [a] });
const row = (id: string) => one("SELECT * FROM chain_txs WHERE id = $1", [id]);
const mark = (id: string, meta: object, at = "2 minutes") => q(`UPDATE chain_txs SET updated_at = now() - interval '${at}', meta = meta || $2 WHERE id = $1`, [id, JSON.stringify(meta)]);
let agent: string, vault: Address;

beforeAll(async () => {
  await migrate();
  await tc.impersonateAccount({ address: UNIV4.poolManager });
  await tc.setBalance({ address: UNIV4.poolManager, value: 10n ** 18n });
  for (const w of [owner, other]) {
    await tc.setBalance({ address: w.account.address, value: 10n ** 18n });
    const h = (await tc.request({ method: "eth_sendTransaction", params: [{ from: UNIV4.poolManager, to: USDG, data: ("0xa9059cbb" + w.account.address.slice(2).padStart(64, "0") + (60_000_000).toString(16).padStart(64, "0")) as Hex }] } as any)) as Hex;
    await tc.waitForTransactionReceipt({ hash: h });
  }
  const u = (await one("INSERT INTO users (privy_did) VALUES ('did:privy:p6') RETURNING id"))!.id;
  await q("INSERT INTO user_wallets (address, user_id, kind) VALUES ($1,$2,'external')", [owner.account.address.toLowerCase(), u]);
  agent = (await one("INSERT INTO agents (slug, name, archetype, kind, owner_user_id, capabilities) VALUES ('p6','P6','research','hosted',$1,'{research}') RETURNING id", [u]))!.id;
  await send(owner, { address: C.factory, abi: factoryAbi, functionName: "createVault", args: [agentIdToBytes32(agent), { permission: { operator: operator.account.address, expiresAt: (await tc.getBlock()).timestamp + 86_400n, maxImpactBps: 100, perTxLimit: 1_000_000n, dailyLimit: 3_000_000n, totalLimit: 3_000_000n }, payees: [other.account.address], adapters: [], escrows: [C.escrow], tokens: [] }] });
  await index();
  vault = (await one("SELECT vault_address AS v FROM agents WHERE id = $1", [agent]))!.v;
  await send(owner, { address: USDG, abi: parseAbi(["function approve(address,uint256) returns (bool)"]), functionName: "approve", args: [vault, 50_000_000n] });
  await send(owner, { address: vault, abi: vaultAbi, functionName: "deposit", args: [5_000_000n] });
  await index();
}, 240_000);
afterAll(async () => { await pool.end(); });

const pay = (n: string, amount = 100_000n) => { const ref = refOf("p6", n); return enqueueTx({ ref, signer: "operator", kind: "pay", to: vault, abi: vaultAbi, fn: "pay", args: [other.account.address, amount, ref], agentId: agent, meta: { amount: Number(amount) } }); };

describe("endpoints", () => {
  it("answers from the second endpoint while the first is dead, and one that is behind is passed over", async () => {
    expect(await publicClient.getChainId()).toBe(46630);
    const r = await reader();
    expect([r.endpoint, r.head > 0n]).toEqual([1, true]);
    await checkEndpoints(); // a dead one is reported, not fatal
  });
  it("stops at a contract's refusal instead of asking another endpoint", async () => {
    const t = Date.now();
    await expect(publicClient.simulateContract({ address: vault, abi: vaultAbi, functionName: "withdraw", args: [USDG, 1n, other.account.address], account: other.account.address })).rejects.toThrow();
    expect(Date.now() - t).toBeLessThan(15_000);
  });
  it("does not start against the wrong chain", async () => {
    const s = createServer((req, res) => { let b = ""; req.on("data", (d) => (b += d)); req.on("end", () => { const j = JSON.parse(b), one = (x: any) => ({ jsonrpc: "2.0", id: x.id, result: "0x1" }); res.end(JSON.stringify(Array.isArray(j) ? j.map(one) : one(j))); }); });
    await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
    const code = `await import("./src/chain.ts").then((m) => m.checkEndpoints()).then(() => console.log("started"), (e) => console.log(e.message)); process.exit(0)`;
    const out = await new Promise<string>((r) => { let o = ""; const p = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", code], { env: { ...process.env, RPC_URL: `${NODE},http://127.0.0.1:${(s.address() as any).port}` } }); p.stdout.on("data", (d) => (o += d)); p.stderr.on("data", (d) => (o += d)); p.on("close", () => r(o)); });
    s.close();
    expect(out).toContain("RPC endpoint 2 is chain 1, and this server is set for 46630");
  });
});

describe("transactions", () => {
  it("waits for gas instead of giving up", async () => {
    const t = await pay("nogas"), had = await tc.getBalance({ address: operator.account.address });
    await tc.setBalance({ address: operator.account.address, value: 1n });
    await sendQueued();
    expect((await row(t.id))!.status).toBe("queued");
    await tc.setBalance({ address: operator.account.address, value: had });
    await sendQueued(); await mine(); await watchPending();
    expect((await row(t.id))!.status).toBe("confirmed");
  });
  it("still gives up on what the contract refuses", async () => {
    const t = await pay("toomuch", 2_000_000n);
    await sendQueued();
    expect([(await row(t.id))!.status, (await row(t.id))!.error]).toEqual(["failed", "refused by the contract: OverPerTxLimit"]);
  });
  it("gives a stuck one a higher fee under the same nonce, and records whichever is mined, once", async () => {
    const before = await usdg(other.account.address);
    await tc.setAutomine(false);
    const t = await pay("stuck");
    await sendQueued();
    const a = (await row(t.id))!;
    expect(a.status).toBe("pending");
    await tc.setNextBlockBaseFeePerGas({ baseFeePerGas: 500_000_000_000n });
    await mine(1); // too dear for it
    expect(await tc.getTransactionReceipt({ hash: a.hash }).catch(() => null)).toBe(null);
    await mark(t.id, { sent_at: Date.now() - 200_000 });
    await watchPending();
    const b = (await row(t.id))!;
    expect([b.status, b.nonce, b.hash === a.hash, b.meta.replaced]).toEqual(["pending", a.nonce, false, [a.hash]]);
    await tc.setAutomine(true); await mine(40); await watchPending();
    const c = (await row(t.id))!;
    expect(c.status).toBe("confirmed");
    expect([a.hash, b.hash]).toContain(c.hash);
    expect((await usdg(other.account.address)) - before).toBe(100_000n);
    expect((await one("SELECT count(*)::int AS n FROM ledger WHERE kind = 'gas' AND tx_hash = $1", [c.hash]))!.n).toBe(1);
  });
  it("queues again when another program used its nonce, and pays once", async () => {
    const before = await usdg(other.account.address);
    await tc.setAutomine(false);
    const t = await pay("stolen");
    await sendQueued();
    const a = (await row(t.id))!;
    await tc.dropTransaction({ hash: a.hash });
    await operator.sendTransaction({ account: operator.account, chain, to: other.account.address, value: 1n, nonce: a.nonce, maxFeePerGas: 10n ** 13n, maxPriorityFeePerGas: 10n ** 9n });
    await tc.setAutomine(true); await mine();
    await mark(t.id, {}); await watchPending();
    expect((await row(t.id))!.meta.gone_at, "noted, not believed yet").toBeTruthy();
    await watchPending();
    expect((await row(t.id))!.status).toBe("pending");
    await mark(t.id, { gone_at: Date.now() - 130_000 }); await watchPending();
    expect([(await row(t.id))!.status, (await row(t.id))!.hash]).toEqual(["queued", null]);
    await sendQueued(); await mine(); await watchPending();
    expect((await row(t.id))!.status).toBe("confirmed");
    expect((await usdg(other.account.address)) - before).toBe(100_000n);
    expect(await nextNonce("operator")).toBe(await tc.getTransactionCount({ address: signerAddress("operator")! }));
  });
  it("tries a failed result again later, a limited number of times", async () => {
    const now = (await tc.getBlock()).timestamp;
    // Pin the block, or a slow runner mines it more than 5 s after the last one and createEpoch reverts with BadParams.
    await tc.setNextBlockTimestamp({ timestamp: now + 1n });
    await send(coordinator as any, { address: C.prizePool, abi: parseAbi(["function createEpoch(uint64,uint64,bytes32)"]), functionName: "createEpoch", args: [now - 100n, now + 5n, RULES_HASH] });
    await index();
    const e = (await one("SELECT * FROM epochs ORDER BY id DESC LIMIT 1"))!;
    await q("UPDATE epochs SET ends_at = now() - interval '1 minute' WHERE id = $1", [e.id]);
    await advanceEpochs();
    const first = (await one("SELECT * FROM chain_txs WHERE kind = 'epoch_propose'"))!;
    await q("UPDATE chain_txs SET status = 'failed', error = 'a node said no' WHERE id = $1", [first.id]);
    await advanceEpochs();
    expect((await q("SELECT 1 FROM chain_txs WHERE kind = 'epoch_propose'")).length, "not at once").toBe(1);
    await q("UPDATE chain_txs SET updated_at = now() - interval '11 minutes' WHERE id = $1", [first.id]);
    await advanceEpochs(); await advanceEpochs();
    expect((await q("SELECT 1 FROM chain_txs WHERE kind = 'epoch_propose'")).length).toBe(2);
    await tc.increaseTime({ seconds: 10 }); await mine(); await sendQueued(); await mine(); await watchPending(); await index();
    expect((await one("SELECT status FROM epochs WHERE id = $1", [e.id]))!.status).toBe("proposed");
    await advanceEpochs();
    expect((await q("SELECT 1 FROM chain_txs WHERE kind = 'epoch_propose'")).length).toBe(2);
  });
});

describe("a chain that changes its mind", () => {
  it("takes back what came from dropped blocks, keeps the rest, and reads the new ones", async () => {
    await index();
    const ledger = () => q("SELECT kind, token, amount, tx_hash FROM ledger WHERE agent_id = $1 ORDER BY id", [agent]);
    const kept = await ledger(), was = await usdg(vault);
    const snap = await tc.snapshot();
    const lost = await send(owner, { address: vault, abi: vaultAbi, functionName: "deposit", args: [1_000_000n] });
    await index();
    expect((await ledger()).length).toBe(kept.length + 1);
    await tc.revert({ id: snap });
    expect(await usdg(vault)).toBe(was);
    await mine(16); // other blocks in their place
    await indexOnce();
    expect(await ledger(), "the deposit that is not on the chain is not in the books").toEqual(kept);
    expect((await one("SELECT data FROM events WHERE type = 'chain.reorg'"))!.data.ledger_rows).toBe(1);
    expect((await one("SELECT is_public FROM events WHERE type = 'chain.reorg'"))!.is_public).toBe(false);
    const kept2 = await send(owner, { address: vault, abi: vaultAbi, functionName: "deposit", args: [2_000_000n] });
    await index();
    const after = await ledger();
    expect(after.length).toBe(kept.length + 1);
    expect([after.at(-1)!.tx_hash, Number(after.at(-1)!.amount)]).toEqual([kept2.transactionHash, 2_000_000]);
    expect(lost.transactionHash).not.toBe(kept2.transactionHash);
    const held = (await one("SELECT COALESCE(sum(amount),0)::text AS s FROM ledger WHERE agent_id = $1 AND token = 'USDG'", [agent]))!.s;
    expect(BigInt(held), "books and chain agree").toBe(await usdg(vault));
  });
  it("sends a payment again when its block is dropped, and it still happens once", async () => {
    const snap = await tc.snapshot(), before = await usdg(other.account.address);
    const t = await pay("dropped");
    await sendQueued(); await mine(); await watchPending();
    const a = (await row(t.id))!;
    expect([a.status, a.final, !!a.raw_tx]).toEqual(["confirmed", false, true]);
    await tc.revert({ id: snap });
    await mine(16);
    const real = publicClient.getBlock;
    (publicClient as any).getBlock = async (x: any) => (x?.blockTag === "finalized" ? { ...(await (real as any)({ blockTag: "latest" })) } : (real as any)(x));
    try { await finalizeTxs(); } finally { (publicClient as any).getBlock = real; }
    const b = (await row(t.id))!;
    expect([b.status, b.hash, b.block_number]).toEqual(["pending", a.hash, null]);
    expect((await one("SELECT count(*)::int AS n FROM ledger WHERE tx_hash = $1 AND kind = 'gas'", [a.hash]))!.n).toBe(0);
    await mark(t.id, {}); await watchPending(); await mine(); await watchPending();
    expect([(await row(t.id))!.status, (await row(t.id))!.hash]).toEqual(["confirmed", a.hash]);
    expect((await usdg(other.account.address)) - before).toBe(100_000n);
    (publicClient as any).getBlock = async (x: any) => (x?.blockTag === "finalized" ? { ...(await (real as any)({ blockTag: "latest" })) } : (real as any)(x));
    try { await finalizeTxs(); } finally { (publicClient as any).getBlock = real; }
    expect([(await row(t.id))!.final, (await row(t.id))!.raw_tx]).toEqual([true, null]);
  });
  it("counts a sponsor once however often the block is read", async () => {
    const now = (await tc.getBlock()).timestamp;
    await send(coordinator as any, { address: C.prizePool, abi: parseAbi(["function createEpoch(uint64,uint64,bytes32)"]), functionName: "createEpoch", args: [now, now + 86_400n, RULES_HASH] });
    const id = await tc.readContract({ address: C.prizePool, abi: prizeAbi, functionName: "epochCount" });
    await index();
    const mark = (await one("SELECT block FROM cursors WHERE name='chain'"))!.block;
    await send(owner, { address: USDG, abi: parseAbi(["function approve(address,uint256) returns (bool)"]), functionName: "approve", args: [C.prizePool, 10_000_000n] });
    await send(owner, { address: C.prizePool, abi: parseAbi(["function fund(uint256,uint128)"]), functionName: "fund", args: [id, 3_000_000n] });
    await index();
    const pool_ = async () => Number((await one("SELECT pool_micro FROM epochs WHERE chain_epoch_id = $1", [Number(id)]))!.pool_micro);
    expect(await pool_()).toBe(3_000_000);
    await q("UPDATE cursors SET block = $1 WHERE name = 'chain'", [mark]);
    await index();
    expect(await pool_()).toBe(3_000_000);
  });
  it("stops and says so when it cannot find common ground", async () => {
    const saved = await q("SELECT * FROM chain_blocks");
    await q("UPDATE chain_blocks SET hash = '0xdead'");
    await expect(indexOnce()).rejects.toThrow("reorganized further back");
    await q("INSERT INTO heartbeats (name, at, info) VALUES ('worker', now(), $1) ON CONFLICT (name) DO UPDATE SET at = now(), info = $1", [JSON.stringify({ llm: false, model: null, halt: (await import("../src/indexer.js")).indexHalt })]);
    expect((await problems()).find((p) => p.name === "index_halted")?.severity).toBe("P0");
    for (const r of saved) await q("UPDATE chain_blocks SET hash = $2 WHERE number = $1", [r.number, r.hash]);
    await index();
    expect((await import("../src/indexer.js")).indexHalt).toBe(null);
  });
});

describe("health and alerts", () => {
  it("names what is wrong, once when it starts and once when it is over", async () => {
    const said: string[] = [], post = async (t: string) => { said.push(t); };
    const beat = (info: object) => q("UPDATE heartbeats SET at = now(), info = $1 WHERE name = 'worker'", [JSON.stringify({ llm: false, model: null, ...info })]);
    await beat({ loops: { index: { ok: Date.now(), every: 3000 } }, gas: { operator: "1" } });
    await q("UPDATE epochs SET status = 'cancelled' WHERE status IN ('open','proposed')");
    expect((await problems()).map((p) => p.name)).toEqual(["gas_operator", "reorg"]);
    await q("UPDATE chain_txs SET meta = meta - 'unmined'");
    expect((await problems()).map((p) => p.name)).toEqual(["gas_operator"]);
    await alerts(post); await alerts(post);
    expect(said).toEqual(["P1 gas_operator: The operator key has 0.000000000000000001 ETH left for gas."]);
    await beat({ loops: { index: { ok: Date.now() - 400_000, every: 3000, err: "no RPC endpoint answered" } }, gas: { operator: "900000000000000000" } });
    await alerts(post);
    expect(said.slice(1)).toEqual(["P1 loop_index: Has not finished for 7 minutes: no RPC endpoint answered.", "over: gas_operator"]);
    await q("UPDATE heartbeats SET at = now() - interval '5 minutes' WHERE name = 'worker'");
    const server = createApp().listen(0), url = `http://127.0.0.1:${(server.address() as any).port}`;
    const r = await fetch(`${url}/api/health/deep`);
    expect([r.status, (await r.json()).problems[0].name]).toEqual([503, "worker"]);
    expect((await fetch(`${url}/api/health`)).status, "the process itself is fine").toBe(200);
    server.close();
  });
});

describe("backups", () => {
  it("are restored whole into an empty database, and nothing else", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pyra-bak-")), key = "ab".repeat(32);
    await q("DELETE FROM heartbeats WHERE name = 'backup'");
    const m = (await backupDue(dir, { key }))!;
    expect([m.encrypted, m.tables.ledger.rows > 0, m.migrations.at(-1)]).toEqual([true, true, readdirSync(new URL("../migrations", import.meta.url)).filter((x) => x.endsWith(".sql")).sort().at(-1)]);
    expect(await backupDue(dir, { key }), "once a day").toBe(null);
    const path = join(dir, m.file), bytes = readFileSync(path);
    expect(bytes.includes(Buffer.from("did:privy:p6"))).toBe(false);
    await expect(restore(path, { key }), "never over existing data").rejects.toThrow("already holds data");
    // Another database, in another process, as it would be done for real.
    const url = new URL(process.env.DATABASE_URL!);
    await q("CREATE DATABASE fresh");
    const run = (file: string, k: string) => new Promise<{ code: number; out: string }>((r) => { let out = ""; const p = spawn(process.execPath, ["--import", "tsx", "scripts/restore.ts", file], { env: { ...process.env, DATABASE_URL: url.href.replace(/\/pyra$/, "/fresh"), BACKUP_KEY: k } }); p.stdout.on("data", (d) => (out += d)); p.stderr.on("data", (d) => (out += d)); p.on("close", (code) => r({ code: code ?? 1, out })); });
    expect((await run(path, "cd".repeat(32))).out).toContain("the key is wrong or the file was changed");
    const cut = join(dir, "cut.bak"); writeFileSync(cut, bytes.subarray(0, bytes.length - 40)); writeFileSync(`${cut}.json`, readFileSync(`${path}.json`));
    expect((await run(cut, key)).out).toContain("not the one its manifest describes");
    const ok = await run(path, key);
    expect([ok.code, ok.out]).toEqual([0, expect.stringContaining("Every table matches the backup")]);
    expect((await run(path, key)).out).toContain("already holds data");
    const c = new (await import("pg")).default.Client({ connectionString: url.href.replace(/\/pyra$/, "/fresh"), options: "-c search_path=pyra" }); await c.connect();
    expect((await c.query("SELECT sum(amount)::text AS s FROM ledger")).rows[0].s).toBe((await one("SELECT sum(amount)::text AS s FROM ledger"))!.s);
    const id = (await c.query("INSERT INTO events (type) VALUES ('x') RETURNING id")).rows[0].id;
    expect(Number(id), "numbering goes on where it was").toBeGreaterThan((await one("SELECT max(id) AS m FROM events"))!.m - 1);
    await c.end();
    rmSync(dir, { recursive: true, force: true });
  });
  it("say so when they fail", async () => {
    await expect(backup(join(tmpdir(), "x\0y"))).rejects.toThrow();
    const f = join(tmpdir(), `pyra-file-${Date.now()}`); writeFileSync(f, "");
    await expect(backup(f)).rejects.toThrow();
    rmSync(f);
  });
});

describe("hostile input", () => {
  it("reads a hostile page in time that grows with its length only", () => {
    for (const s of ["<", "<script", "<!--", "<div ", "</", "&", "&a", "&#1", "\n\v", "<a <", "<svg>", "<template ", "<!"]) {
      const page = s.repeat(Math.ceil(2_000_000 / s.length)), t = Date.now();
      htmlToText(page);
      expect(Date.now() - t, JSON.stringify(s)).toBeLessThan(2_500);
    }
  });
  it("still reads ordinary pages", () => {
    expect(htmlToText("<html><head><title>T</title><style>p{}</style></head><body><h1>Hello &amp; welcome</h1><!-- hidden --><p>One <b>two</b>&nbsp;three</p><script>evil('<p>')</script><ul><li>a</li><li>b &#65;</li></ul>5 < 6</body></html>").split("\n").map((x) => x.trim()).filter(Boolean)).toEqual(["T", "Hello & welcome", "One two three", "a", "b A", "5 < 6"]);
    expect(htmlToText("<SCRIPT>x</SCRIPT>shown<noscript>no</noscript>")).toBe("shown");
  });
  it("runs two compilers at once, lets a few wait and turns the rest away", async () => {
    const src = "// SPDX-License-Identifier: MIT\npragma solidity 0.8.30; contract A { uint256 public x; }";
    const r = await Promise.allSettled(Array.from({ length: 12 }, () => compileSolidity(src)));
    expect([r.filter((x) => x.status === "fulfilled").length, r.filter((x) => x.status === "rejected" && /busy/.test((x as any).reason.message)).length]).toEqual([8, 4]);
    expect((await compileSolidity(src) as any).contracts[0].name).toBe("A");
  });
  it("knows addresses that are not public, in every spelling", () => {
    for (const ip of ["127.0.0.1", "10.1.2.3", "169.254.169.254", "100.64.0.1", "192.0.2.1", "203.0.113.9", "::1", "::", "::ffff:10.0.0.1", "::7f00:1", "fe80::1", "fd00::1", "64:ff9b::a00:1", "64:ff9b:1::1", "2002:a00:1::", "2001:0:1::1", "fec0::1", "0.0.0.0", "255.255.255.255"]) expect(isBlockedIp(ip), ip).toBe(true);
    for (const ip of ["1.1.1.1", "8.8.8.8", "2606:4700:4700::1111"]) expect(isBlockedIp(ip), ip).toBe(false);
  });
});

describe("money that was sent while nobody was looking", () => {
  let server: Server, base: string;
  beforeAll(async () => { server = createServer(createApp()); await new Promise<void>((r) => server.listen(0, "127.0.0.1", r)); base = `http://127.0.0.1:${(server.address() as any).port}`; });
  afterAll(() => { server.close(); });
  beforeAll(async () => { await q("INSERT INTO users (privy_did) VALUES ('did:privy:p6c')"); });
  it("serves a report that was paid for when the server lost the answer, once and for that payer only", async () => {
    const job = (await one("INSERT INTO jobs (title, spec, acceptance, capability, reward_micro, spec_hash, client_user_id, assigned_agent_id, status, deadline, public_report, report_price_micro) VALUES ('A report for sale','A finished piece of work that is for sale.','[]','research',0,'0xabc',(SELECT id FROM users WHERE privy_did LIKE '%p6c'),$1,'completed',now(),true,20000) RETURNING id", [agent]))!.id;
    await q("INSERT INTO runs (agent_id, job_id, kind, status, budget_micro, result, ended_at) VALUES ($1,$2,'job','passed',0,$3,now())", [agent, job, JSON.stringify({ summary: "the paid text" })]);
    const auth = { from: other.account.address, to: vault, value: 20_000n, validAfter: 0n, validBefore: (await tc.getBlock()).timestamp + 100_000n };
    const sign = (nonce: Hex) => other.account.signTypedData({ domain: { name: "Global Dollar", version: "1", chainId: 46630, verifyingContract: USDG }, types: { TransferWithAuthorization: [{ name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" }, { name: "validAfter", type: "uint256" }, { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" }] }, primaryType: "TransferWithAuthorization", message: { ...auth, nonce } });
    const ask = async (nonce: Hex, signature: Hex) => fetch(`${base}/x402/reports/${job}`, { headers: { "payment-signature": Buffer.from(JSON.stringify({ x402Version: 2, accepted: { scheme: "exact", network: "eip155:46630", amount: "20000", asset: USDG, payTo: vault }, payload: { signature, authorization: { from: auth.from, to: auth.to, value: "20000", validAfter: "0", validBefore: String(auth.validBefore), nonce } } })).toString("base64") } });
    for (const [n, status] of [["01", "settling"], ["02", "failed"]] as const) {
      const nonce = `0x${n.repeat(32)}` as Hex, sig = await sign(nonce);
      await q("INSERT INTO x402_payments (payer, nonce, pay_to, amount, resource, agent_id, status) VALUES ($1,$2,$3,20000,$4,$5,$6)", [auth.from.toLowerCase(), nonce, vault, job, agent, status]);
      expect((await ask(nonce, sig)).status, "not paid yet").toBe(402);
      const { r, s, v } = { r: sig.slice(0, 66) as Hex, s: `0x${sig.slice(66, 130)}` as Hex, v: parseInt(sig.slice(130), 16) };
      const t = await send(owner, { address: USDG, abi: erc20Abi, functionName: "transferWithAuthorization", args: [auth.from, auth.to, auth.value, auth.validAfter, auth.validBefore, nonce, v, r, s] });
      const got = await ask(nonce, sig);
      expect([got.status, (await got.json()).summary]).toEqual([200, "the paid text"]);
      expect((await one("SELECT status, tx_hash FROM x402_payments WHERE nonce = $1", [nonce]))).toEqual({ status: "settled", tx_hash: t.transactionHash });
    }
    const nonce = `0x${"03".repeat(32)}` as Hex;
    expect([(await ask(nonce, await sign(nonce))).status, (await one("SELECT status FROM x402_payments WHERE nonce = $1", [nonce]))!.status], "and an ordinary one still works").toEqual([200, "settled"]);
  });
  it("does not let an external agent run up the reviewer's bill, whatever its owner sets", async () => {
    const u = (await one("INSERT INTO users (privy_did) VALUES ('did:privy:p6x') RETURNING id"))!.id, a = (await one("INSERT INTO agents (slug, name, archetype, kind, owner_user_id, daily_tool_budget_micro) VALUES ('p6x','P6X','research','external',$1,50000000) RETURNING id", [u]))!.id, k = newApiKey();
    await q("INSERT INTO api_keys (user_id, agent_id, name, prefix, hash, scopes, expires_at) VALUES ($1,$2,'k',$3,$4,'{jobs:submit}', now() + interval '1 day')", [u, a, k.prefix, k.hash]);
    const job = (await one("INSERT INTO jobs (title, spec, acceptance, capability, reward_micro, spec_hash, client_user_id, assigned_agent_id, status, deadline) VALUES ('Some unpaid work','Some unpaid work to be reviewed.','[]','research',0,'0xabd',(SELECT id FROM users WHERE privy_did LIKE '%p6c'),$1,'claimed',now() + interval '1 day') RETURNING id", [a]))!.id;
    const submit = () => fetch(`${base}/v1/jobs/${job}/submit`, { method: "POST", headers: { authorization: `Bearer ${k.plain}`, "content-type": "application/json" }, body: JSON.stringify({ summary: "x".repeat(40), report_markdown: "y".repeat(100), claims: [{ statement: "a claim that is made", evidence: [{ id: "00000000-0000-4000-8000-000000000000" }] }] }) });
    await q("INSERT INTO ledger (agent_id, kind, token, amount) VALUES ($1,'tool','USD',-2000000)", [a]);
    expect([(await submit()).status]).toEqual([429]);
    await q("UPDATE ledger SET amount = -100 WHERE agent_id = $1", [a]);
    await q("INSERT INTO ledger (agent_id, kind, token, amount) VALUES ($1,'tool','USD',-10000000)", [agent]);
    expect([(await submit()).status]).toEqual([503]);
    await q("DELETE FROM ledger WHERE agent_id = $1 AND kind = 'tool'", [agent]);
    expect([(await submit()).status]).toEqual([202]);
  });
});

describe("secrets", () => {
  it("can come from files, and a wrong one stops the server without being shown", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pyra-sec-")), f = join(dir, "key"), key = generatePrivateKey();
    const run = (env: object) => new Promise<string>((r) => { let o = ""; const p = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `await import("./src/chain.ts").then((m) => console.log("as " + m.signerAddress("operator")), (e) => console.log("refused: " + e.message)); process.exit(0)`], { env: { ...process.env, OPERATOR_PRIVATE_KEY: "", ...env } }); p.stdout.on("data", (d) => (o += d)); p.stderr.on("data", (d) => (o += d)); p.on("close", () => r(o)); });
    writeFileSync(f, `${key}
`);
    expect(await run({ OPERATOR_PRIVATE_KEY_FILE: f })).toContain(`as ${privateKeyToAccount(key).address}`);
    writeFileSync(f, "not-a-key-but-secret");
    const bad = await run({ OPERATOR_PRIVATE_KEY_FILE: f });
    expect(bad).toContain("refused: Invalid environment: OPERATOR_PRIVATE_KEY"); expect(bad).not.toContain("not-a-key-but-secret");
    rmSync(dir, { recursive: true });
  });
});

describe("limits that cannot be talked around", () => {
  let server: Server, port: number, close: () => Promise<void>;
  beforeAll(async () => { server = createServer(createApp()); close = attachWs(server); await new Promise<void>((r) => server.listen(0, "127.0.0.1", r)); port = (server.address() as any).port; });
  afterAll(async () => { await close(); server.close(); });
  it("counts a client by its real address, whatever it claims", async () => {
    const left = (xff: string) => new Promise<number>((r) => request({ port, host: "127.0.0.1", path: "/api/rules", headers: { "x-forwarded-for": xff } }, (res) => { res.resume(); r(Number(/r=(\d+)/.exec(String(res.headers.ratelimit))?.[1])); }).end());
    const a = await left("1.2.3.4"), b = await left("5.6.7.8"), c = await left("9.9.9.9");
    expect([b, c]).toEqual([a - 1, a - 2]);
  });
  it("closes a socket that will not stop talking, and refuses a crowd from one address", async () => {
    const open = () => new Promise<WebSocket>((r) => { const w = new WebSocket(`ws://127.0.0.1:${port}/ws`); w.on("open", () => r(w)); w.on("error", () => {}); });
    const w = await open(), closed = new Promise<number>((r) => w.on("close", (c) => r(c)));
    for (let i = 0; i < 80; i++) w.send(JSON.stringify({ type: "resume", since: 0 }));
    expect(await closed).toBe(1008);
    const many = await Promise.all(Array.from({ length: 45 }, open));
    const codes = await Promise.race([Promise.all(many.slice(-3).map((x) => new Promise<number>((r) => (x.readyState === x.CLOSED ? r(1013) : x.on("close", (c) => r(c)))))), new Promise<number[]>((r) => setTimeout(() => r([]), 5000))]);
    expect(codes).toEqual([1013, 1013, 1013]);
    many.forEach((x) => x.terminate());
  });
  it("says nothing about itself that it should not", async () => {
    const h = await (await fetch(`http://127.0.0.1:${port}/api/health`)).json();
    expect(Object.keys(h.worker).sort()).toEqual(["live", "llm", "model", "seen_ms_ago"].filter((k) => k in h.worker).sort());
    const cfg = JSON.stringify(await (await fetch(`http://127.0.0.1:${port}/api/config`)).json());
    expect(cfg).not.toContain("127.0.0.1:9,");
  });
});
