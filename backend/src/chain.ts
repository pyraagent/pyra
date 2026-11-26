import { createPublicClient, createWalletClient, encodeAbiParameters, fallback, http, keccak256, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { erc20Abi, poolManagerAbi, quoterAbi, stateViewAbi } from "./abi.js";
import { contracts, env, executionAllowed, NATIVE, network, RPC_URLS, UNIV4, USDG } from "./config.js";

/** Rate-limit answers (HTTP 429) and other transport failures seen since start. The worker reports them; nothing else reads them. */
export const rpcStats = { limited: 0, failed: 0 };
const onFetchResponse = (r: Response) => { if (r.status === 429) rpcStats.limited++; else if (r.status >= 500) rpcStats.failed++; };
/**
 * Tries the endpoints in order. A refusal by a contract is an answer, so it is never asked of another one.
 * A 429 or 5xx is retried three times with growing waits (0.5 s, 1 s, 2 s), which is what the public RPC asks of clients.
 */
const transport = fallback(RPC_URLS.map((u) => http(u, { timeout: 12_000, retryCount: 3, retryDelay: 500, onFetchResponse })), { retryCount: 1 });
export const publicClient = createPublicClient({ chain: network.chain, cacheTime: 0, transport });

/**
 * One endpoint for a set of reads that must agree with each other. Requests made together travel as one batch, so a
 * load balancer cannot answer them from nodes at different heights.
 */
const single = RPC_URLS.map((u) => createPublicClient({ chain: network.chain, cacheTime: 0, transport: http(u, { timeout: 20_000, retryCount: 2, batch: { wait: 0 } }) }));
export type Reader = (typeof single)[number];
const BEHIND = 200n;
/** The first endpoint that answers and is not clearly behind the others. */
export async function reader(): Promise<{ c: Reader; head: bigint; endpoint: number }> {
  if (single.length === 1) return { c: single[0], head: await single[0].getBlockNumber(), endpoint: 0 };
  const heads = await Promise.all(single.map((c) => c.getBlockNumber().catch(() => null)));
  const best = heads.reduce<bigint>((m, h) => (h !== null && h > m ? h : m), 0n);
  const i = heads.findIndex((h) => h !== null && best - h <= BEHIND);
  if (i < 0) throw new Error("no RPC endpoint answered");
  return { c: single[i], head: heads[i]!, endpoint: i };
}
/** Refuses to run against the wrong chain. An endpoint that is only unreachable is reported and left to recover. */
export async function checkEndpoints(): Promise<void> {
  const ids = await Promise.all(single.map((c) => c.getChainId().catch(() => null)));
  ids.forEach((id, i) => { if (id !== null && id !== network.chain.id) throw new Error(`RPC endpoint ${i + 1} is chain ${id}, and this server is set for ${network.chain.id}`); });
  const down = ids.filter((x) => x === null).length;
  if (down) console.error(`[rpc] ${down} of ${ids.length} endpoints did not answer at startup`);
}

const accounts = {
  operator: env.OPERATOR_PRIVATE_KEY ? privateKeyToAccount(env.OPERATOR_PRIVATE_KEY as Hex) : null,
  coordinator: env.COORDINATOR_PRIVATE_KEY ? privateKeyToAccount(env.COORDINATOR_PRIVATE_KEY as Hex) : null,
  verifier: env.VERIFIER_PRIVATE_KEY ? privateKeyToAccount(env.VERIFIER_PRIVATE_KEY as Hex) : null,
};
export type SignerName = keyof typeof accounts;

export const signerAddress = (n: SignerName): Address | null => accounts[n]?.address ?? null;

export function walletFor(n: SignerName) {
  if (!executionAllowed) throw new Error("signing on this network has not been approved");
  const account = accounts[n];
  if (!account) throw new Error(`${n} key is not configured`);
  return createWalletClient({ account, chain: network.chain, transport });
}

export const poolKey = { currency0: NATIVE, currency1: USDG, fee: UNIV4.fee, tickSpacing: UNIV4.tickSpacing, hooks: NATIVE } as const;
export const poolId = keccak256(
  encodeAbiParameters(
    [{ type: "address" }, { type: "address" }, { type: "uint24" }, { type: "int24" }, { type: "address" }],
    [poolKey.currency0, poolKey.currency1, poolKey.fee, poolKey.tickSpacing, poolKey.hooks],
  ),
);

/** USDG per ETH at the pool's current price. A spot reading, not an oracle. */
export function spotFromSqrt(sqrtPriceX96: bigint): number {
  const p = Number(sqrtPriceX96) / 2 ** 96;
  return p * p * 1e12;
}

export async function poolState(blockNumber?: bigint) {
  const [slot0, liquidity] = await Promise.all([
    publicClient.readContract({ address: UNIV4.stateView, abi: stateViewAbi, functionName: "getSlot0", args: [poolId], blockNumber }),
    publicClient.readContract({ address: UNIV4.stateView, abi: stateViewAbi, functionName: "getLiquidity", args: [poolId], blockNumber }),
  ]);
  return { sqrtPriceX96: slot0[0], tick: slot0[1], liquidity, usdgPerEth: spotFromSqrt(slot0[0]) };
}

/**
 * Pool price at a past block. Public nodes drop old state after about an hour but keep logs, and the price only
 * changes on a swap, so the last swap at or before the block gives the same answer.
 */
export async function priceAt(block: bigint): Promise<{ usdgPerEth: number; source: string }> {
  try {
    return { usdgPerEth: (await poolState(block)).usdgPerEth, source: "state" };
  } catch (e) {
    if (!/historical|missing trie|not available|pruned/i.test(String((e as any).details ?? (e as Error).message))) throw e;
  }
  const SPAN = 400_000n;
  const swaps = (fromBlock: bigint, toBlock: bigint) => publicClient.getLogs({ address: UNIV4.poolManager, event: poolManagerAbi[0], args: { id: poolId }, fromBlock, toBlock });
  const head = await publicClient.getBlockNumber();
  let moved = false;
  for (let a = block + 1n; a <= head && !moved; a += SPAN) moved = (await swaps(a, a + SPAN - 1n > head ? head : a + SPAN - 1n)).length > 0;
  if (!moved) return { usdgPerEth: (await poolState()).usdgPerEth, source: "no swap since that block" };
  for (let b = block, i = 0; i < 40 && b > 0n; i++, b -= SPAN) {
    const l = (await swaps(b > SPAN ? b - SPAN + 1n : 0n, b)).at(-1);
    if (l) return { usdgPerEth: spotFromSqrt(l.args.sqrtPriceX96!), source: `swap ${l.transactionHash}` };
  }
  throw new Error("no swap found near that block, and its state is no longer available");
}

let swapCache: { at: number; v: LastSwap } | null = null;
export interface LastSwap { at: string | null; searched_hours: number }
/** When anyone last swapped in the pool, within the window public nodes will search. */
export async function lastSwap(): Promise<LastSwap> {
  if (swapCache && Date.now() - swapCache.at < 600_000) return swapCache.v;
  const head = await publicClient.getBlock();
  const SPAN = 400_000n;
  let from = head.number, hit: bigint | null = null;
  for (let i = 0; i < 2 && from > 0n && hit === null; i++) {
    const to = from;
    from = to > SPAN ? to - SPAN : 0n;
    hit = (await publicClient.getLogs({ address: UNIV4.poolManager, event: poolManagerAbi[0], args: { id: poolId }, fromBlock: from, toBlock: to })).at(-1)?.blockNumber ?? null;
  }
  const [seen, start] = await Promise.all([hit === null ? null : publicClient.getBlock({ blockNumber: hit }), publicClient.getBlock({ blockNumber: from })]);
  const v = { at: seen ? new Date(Number(seen.timestamp) * 1000).toISOString() : null, searched_hours: Math.round(Number(head.timestamp - start.timestamp) / 3600) };
  swapCache = { at: Date.now(), v };
  return v;
}

export async function quote(side: "buy" | "sell", amountIn: bigint) {
  const { result } = await publicClient.simulateContract({
    address: UNIV4.quoter,
    abi: quoterAbi,
    functionName: "quoteExactInputSingle",
    args: [{ poolKey, zeroForOne: side === "sell", exactAmount: amountIn, hookData: "0x" }],
  });
  return result[0];
}

export interface VenueReport {
  ok: boolean;
  checks: { name: string; ok: boolean; detail: string }[];
}

let venueCache: { at: number; report: VenueReport } | null = null;

/** Every condition that must hold on-chain before a trade can be proposed. Never assumed from config. */
export async function validateVenue(maxAgeMs = 60_000): Promise<VenueReport> {
  if (venueCache && Date.now() - venueCache.at < maxAgeMs) return venueCache.report;
  const checks: VenueReport["checks"] = [];
  const run = async (name: string, fn: () => Promise<[boolean, string]>) => {
    try {
      const [ok, detail] = await fn();
      checks.push({ name, ok, detail });
    } catch (e) {
      checks.push({ name, ok: false, detail: (e as Error).message.split("\n")[0] });
    }
  };
  await run("chain id", async () => {
    const id = await publicClient.getChainId();
    return [id === network.chain.id, String(id)];
  });
  await run("USDG identity", async () => {
    const [sym, dec, ds] = await Promise.all([
      publicClient.readContract({ address: USDG, abi: erc20Abi, functionName: "symbol" }),
      publicClient.readContract({ address: USDG, abi: erc20Abi, functionName: "decimals" }),
      publicClient.readContract({ address: USDG, abi: erc20Abi, functionName: "DOMAIN_SEPARATOR" }),
    ]);
    return [sym === "USDG" && dec === 6 && ds === network.usdgDomainSeparator, `${sym}, ${dec} decimals, EIP-712 domain ${ds === network.usdgDomainSeparator ? "matches" : "differs"}`];
  });
  await run("Uniswap v4 PoolManager code", async () => {
    const code = await publicClient.getCode({ address: UNIV4.poolManager });
    const h = code ? keccak256(code) : "none";
    return [h === UNIV4.poolManagerCodeHash, h];
  });
  await run("pool liquidity", async () => {
    const [s, bal] = await Promise.all([
      poolState(),
      publicClient.readContract({ address: USDG, abi: erc20Abi, functionName: "balanceOf", args: [UNIV4.poolManager] }),
    ]);
    const usd = Number(bal) / 1e6;
    return [s.liquidity > 0n && usd >= env.MIN_POOL_USDG, `liquidity ${s.liquidity}, manager holds ${usd.toFixed(0)} USDG`];
  });
  await run("live quote", async () => {
    const out = await quote("buy", 100_000n);
    return [out > 0n, `0.10 USDG buys ${Number(out) / 1e18} ETH`];
  });
  await run("PYRA adapter deployed", async () => {
    if (!contracts) return [false, "contracts are not deployed on this network"];
    const code = await publicClient.getCode({ address: contracts.swapAdapter });
    return [!!code && code !== "0x", contracts.swapAdapter];
  });
  const report = { ok: checks.every((c) => c.ok), checks };
  venueCache = { at: Date.now(), report };
  return report;
}
