/**
 * Test-only. Sets up a prize epoch on the fork so the browser can press Dispute and Claim for real.
 * Vaults, funding, the epoch, its result and its finalization are transactions. Finished jobs are written
 * straight to the tables, because scoring has its own tests and is not what these buttons are about.
 */
import { createWalletClient, http, parseAbi, type Address } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { factoryAbi, vaultAbi } from "../src/abi.js";
import { contracts, USDG } from "../src/config.js";
import { one, q } from "../src/db.js";
import { agentIdToBytes32 } from "../src/indexer.js";
import { openEpoch, WEEK, weekStart } from "../src/score.js";

interface Person { did: string; pk: `0x${string}`; access: string; id: string }
const C = contracts!;
const PA = parseAbi(["function fund(uint256,uint128)"]), ERC = parseAbi(["function approve(address,uint256) returns (bool)"]);

export function scenario(tc: any, chain: any) {
  const until = async <T>(what: string, fn: () => Promise<T | undefined | null | false>): Promise<T> => { for (let i = 0; i < 90; i++) { const r = await fn(); if (r) return r; await new Promise((ok) => setTimeout(ok, 1000)); } throw new Error(`timed out: ${what}`); };
  const send = async (pk: `0x${string}`, p: any) => { const account = privateKeyToAccount(pk), w = createWalletClient({ account, chain, transport: http() }); const hash = await w.writeContract({ ...p, account, chain } as any); const r = await tc.waitForTransactionReceipt({ hash }); if (r.status !== "success") throw new Error("reverted"); };
  const call = async (p: Person, path: string, body?: object) => { const r = await fetch(`http://localhost:8790${path}`, { method: body ? "POST" : "GET", headers: { "content-type": "application/json", authorization: `Bearer ${p.access}`, "privy-id-token": p.id }, body: body && JSON.stringify(body) }); return (await r.json()) as any; };
  /** Real vaults with real deposits, and finished work of today, each better than the next. */
  async function contenders(people: Person[], names: string[]) {
    const clients = [(await one("INSERT INTO users (privy_did) VALUES ('did:privy:scn-a-' || gen_random_uuid()) RETURNING id"))!.id, (await one("INSERT INTO users (privy_did) VALUES ('did:privy:scn-b-' || gen_random_uuid()) RETURNING id"))!.id];
    for (const [n, p] of people.entries()) {
      const a = (await call(p, "/api/agents", { name: names[n] ?? `Other${n}`, archetype: "research", kind: "external" }));
      const plan = await call(p, `/api/agents/${a.id}/vault-plan`), d = plan.defaults, t = (await tc.getBlock()).timestamp;
      await send(p.pk, { address: C.factory, abi: factoryAbi, functionName: "createVault", args: [agentIdToBytes32(a.id), { permission: { operator: d.operator, expiresAt: t + 80n * 86400n, maxImpactBps: 300, perTxLimit: 1_000_000n, dailyLimit: 2_000_000n, totalLimit: 10_000_000n }, payees: [], adapters: [], escrows: d.escrows, tokens: [] }] });
      const v = await until("vault", async () => (await one("SELECT vault_address FROM agents WHERE id = $1", [a.id]))?.vault_address as Address);
      await send(p.pk, { address: USDG, abi: ERC, functionName: "approve", args: [v, 5_000_000n] });
      await send(p.pk, { address: v, abi: vaultAbi, functionName: "deposit", args: [5_000_000n] });
      for (let i = 0; i < 4; i++) {
        const j = (await one("INSERT INTO jobs (title, spec, acceptance, capability, reward_micro, spec_hash, client_user_id, assigned_agent_id, status, deadline, completed_at) VALUES ('Finished work','Finished work for the prize scenario.','[]','research',2000000,$1,$2,$3,'released', now() + interval '1 day', now()) RETURNING id", [`0x${a.id.replaceAll("-", "")}${i}`, clients[i % 2], a.id]))!.id;
        const r = (await one("INSERT INTO runs (agent_id, job_id, kind, status, budget_micro, ended_at) VALUES ($1,$2,'job','passed',0, now()) RETURNING id", [a.id, j]))!.id;
        await q("INSERT INTO verifications (run_id, job_id, agent_id, passed, score, checks, review, report_hash) VALUES ($1,$2,$3,true,$4,'[]','{}','0x00')", [r, j, a.id, 98 - n * 8 - i]);
      }
    }
  }
  return {
    /** Three agents with work of today, so the day has winners. */
    async daily(people: Person[]) {
      for (const p of people) await call(p, "/api/me");
      await contenders(people, ["Kestrel", "Merlin", "Sparrow"]);
      return { ok: true };
    },
    /** The server and the chain, to a moment in milliseconds. Forward only. */
    async clock(to: number) {
      const now = Number((await tc.getBlock()).timestamp) * 1000;
      if (to > now) { await tc.setNextBlockTimestamp({ timestamp: BigInt(Math.floor(to / 1000)) }); await tc.mine({ blocks: 24 }); }
      const R = (globalThis as any).RealDate ??= Date, off = to - R.now();
      globalThis.Date = class extends R { constructor(...x: any[]) { if (x.length) super(...x); else super(R.now() + off); } static now() { return R.now() + off; } } as any;
      return { now: new Date().toISOString() };
    },
    /** The first three are winners, in order. */
    async prizes(people: Person[]) {
      const now = new Date(Number((await tc.getBlock()).timestamp) * 1000), start = weekStart(now);
      for (const p of people) await call(p, "/api/me");
      await openEpoch(start, new Date(start.getTime() + WEEK));
      const epoch = await until("epoch", () => one("SELECT * FROM epochs WHERE starts_at = $1 AND status = 'open' AND chain_epoch_id IS NOT NULL", [start]));
      const eid = Number(epoch.chain_epoch_id);
      await send(people[0].pk, { address: USDG, abi: ERC, functionName: "approve", args: [C.prizePool, 4_000_000n] });
      await send(people[0].pk, { address: C.prizePool, abi: PA, functionName: "fund", args: [BigInt(eid), 4_000_000n] });
      await contenders(people, ["Aurelia", "Argent", "Cuprum"]);
      await until("funding", async () => Number((await one("SELECT pool_micro FROM epochs WHERE id = $1", [epoch.id]))!.pool_micro) === 4_000_000);
      await tc.increaseTime({ seconds: 8 * 86_400 }); await tc.mine({ blocks: 12 });
      await q("UPDATE epochs SET ends_at = now() - interval '1 second' WHERE id = $1", [epoch.id]);
      await until("proposal", () => one("SELECT 1 FROM epochs WHERE id = $1 AND status = 'proposed'", [epoch.id]));
      return { epoch: eid };
    },
    async finalize(eid: number) {
      await tc.increaseTime({ seconds: 5 * 86_400 }); await tc.mine({ blocks: 12 });
      await q("UPDATE epochs SET finalizable_at = now() - interval '2 minutes' WHERE chain_epoch_id = $1", [eid]);
      await until("finalized", () => one("SELECT 1 FROM epochs WHERE chain_epoch_id = $1 AND status = 'finalized'", [eid]));
      return { ok: true };
    },
  };
}
