import { formatEther, type Address } from "viem";
import { erc20Abi, vaultAbi } from "./abi.js";
import { capital } from "./billing.js";
import { poolState, publicClient, quote, signerAddress, validateVenue } from "./chain.js";
import { contracts, env, executionAllowed, NATIVE, USDG } from "./config.js";
import { one, q } from "./db.js";
import { enqueueTx, refOf } from "./txs.js";

export async function readVault(address: Address) {
  const r = { address, abi: vaultAbi } as const;
  const [owner, retired, principal, remaining, perm, usdg, eth] = await Promise.all([
    publicClient.readContract({ ...r, functionName: "owner" }),
    publicClient.readContract({ ...r, functionName: "retired" }),
    publicClient.readContract({ ...r, functionName: "fundedPrincipal" }),
    publicClient.readContract({ ...r, functionName: "remainingToday" }),
    publicClient.readContract({ ...r, functionName: "permission" }),
    publicClient.readContract({ address: USDG, abi: erc20Abi, functionName: "balanceOf", args: [address] }),
    publicClient.getBalance({ address }),
  ]);
  const [operator, expiresAt, maxImpactBps, perTxLimit, dailyLimit, totalLimit] = perm;
  return { address, owner, retired, principal, remaining, usdg, eth, permission: { operator, expiresAt: Number(expiresAt), maxImpactBps, perTxLimit, dailyLimit, totalLimit, live: operator !== NATIVE && Number(expiresAt) * 1000 > Date.now() } };
}

export interface Pnl { realizedMicro: number; unrealizedMicro: number | null; ethHeldWei: string; costBasisMicro: number; markMicro: number | null; note?: string }

/** Average cost over indexed swaps. Unrealized uses a live sell quote for the whole position. */
export async function pnl(agentId: string): Promise<Pnl> {
  const rows = await q<{ kind: string; token: string; amount: string; meta: any }>(
    "SELECT kind, token, amount, meta FROM ledger WHERE agent_id = $1 AND kind IN ('swap_in','swap_out') ORDER BY block_number, log_index, id", [agentId]);
  let eth = 0n, costBasis = 0n, realized = 0n;
  for (const r of rows) {
    if (r.kind !== "swap_out") continue; // one row per swap carries both legs in meta
    const usdgLeg = BigInt(r.meta.usdg), ethLeg = BigInt(r.meta.eth);
    if (r.meta.side === "buy") { eth += ethLeg; costBasis += usdgLeg; }
    else {
      const sold = ethLeg > eth ? eth : ethLeg;
      const basis = eth > 0n ? (costBasis * sold) / eth : 0n;
      realized += usdgLeg - basis; costBasis -= basis; eth -= sold;
    }
  }
  let mark: bigint | null = eth === 0n ? 0n : null;
  if (eth > 0n) { try { mark = await quote("sell", eth); } catch { mark = null; } }
  return { realizedMicro: Number(realized), unrealizedMicro: mark === null ? null : Number(mark - costBasis), ethHeldWei: eth.toString(), costBasisMicro: Number(costBasis), markMicro: mark === null ? null : Number(mark), note: mark === null ? "No executable quote for the current position." : undefined };
}

export interface Gate { ok: boolean; reasons: string[] }

/** Why an agent can or cannot trade right now. Shown in the UI and enforced before every trade. */
export async function tradingGate(agent: { archetype: string; role?: string; capabilities?: string[]; trading_enabled: boolean; vault_address: string | null; status: string }): Promise<Gate> {
  const reasons: string[] = [];
  if (!executionAllowed) reasons.push("Signing on this network has not been approved");
  if (!env.TRADING_ENABLED) reasons.push("Trading is switched off on this server");
  if (!signerAddress("operator")) reasons.push("No operator key is configured");
  if (agent.role === "platform") reasons.push("Platform agents never trade");
  if (!(agent.capabilities ?? [agent.archetype]).includes("market")) reasons.push("This agent does not trade");
  if (agent.status !== "active") reasons.push("The agent is not active");
  if (!agent.trading_enabled) reasons.push("The owner has not enabled trading");
  if (!contracts) reasons.push("Contracts are not deployed on this network");
  if (!agent.vault_address) reasons.push("The agent has no vault");
  if (agent.vault_address && contracts) {
    try {
      const v = await readVault(agent.vault_address as Address);
      if (!v.permission.live) reasons.push("The vault has no live execution permission");
      else if (v.permission.operator.toLowerCase() !== signerAddress("operator")?.toLowerCase()) reasons.push("The vault permits a different operator");
      if (!(await publicClient.readContract({ address: agent.vault_address as Address, abi: vaultAbi, functionName: "adapterAllowed", args: [contracts.swapAdapter] }))) reasons.push("The vault does not allow the swap adapter");
      if (!(await publicClient.readContract({ address: agent.vault_address as Address, abi: vaultAbi, functionName: "tokenAllowed", args: [NATIVE] }))) reasons.push("The vault does not allow ETH");
    } catch { reasons.push("The vault could not be read"); }
  }
  const venue = await validateVenue();
  for (const c of venue.checks.filter((c) => !c.ok)) reasons.push(`Venue check failed: ${c.name}`);
  return { ok: reasons.length === 0, reasons };
}

export async function proposeTrade(p: { agentId: string; runId: string | null; key: string; side: "buy" | "sell"; amount: bigint; thesis: string }) {
  const agent = (await one("SELECT * FROM agents WHERE id = $1", [p.agentId]))!;
  // The same request again is told what became of it. Judging it anew would count it against the limits it already used.
  const before = await one("SELECT id, status, meta FROM chain_txs WHERE ref = $1", [refOf("swap", p.runId ?? `ext:${p.agentId}`, p.key)]);
  if (before) return before.meta.side === p.side && before.meta.amount === p.amount.toString()
    ? { accepted: true as const, tx_id: before.id as string, status: before.status as string, note: "Already requested. This is the same trade, not another one." }
    : { accepted: false as const, reasons: ["this idempotency key was used for a different trade"] };
  const gate = await tradingGate(agent);
  if (!gate.ok) return { accepted: false as const, reasons: gate.reasons };
  const vault = agent.vault_address as Address;
  const v = await readVault(vault);
  const reasons: string[] = [];
  if (p.amount <= 0n) reasons.push("amount must be positive");
  if (p.side === "buy") {
    if (p.amount > v.permission.perTxLimit) reasons.push(`over the per-transaction limit of ${v.permission.perTxLimit} micro USDG`);
    if (p.amount > v.remaining) reasons.push(`over today's remaining limit of ${v.remaining} micro USDG`);
    if (p.amount > v.usdg) reasons.push("vault does not hold that much USDG");
    else { const free = await capital(agent, v.usdg, refOf("swap", p.runId ?? `ext:${p.agentId}`, p.key)); if (Number(p.amount) > free) reasons.push(`only ${Math.floor(free)} micro USDG is free after AI usage, the AI reserve and other spending`); }
    // Trading capital has its own ceilings, apart from AI limits and below what the vault itself would allow.
    if (agent.trade_max_micro !== null && Number(p.amount) > Number(agent.trade_max_micro)) reasons.push(`over the owner's limit of ${agent.trade_max_micro} micro USDG per trade`);
    if (agent.trade_daily_micro !== null) {
      const used = (await one<{ s: number }>("SELECT COALESCE(sum((meta->>'amount')::numeric), 0)::bigint AS s FROM chain_txs WHERE agent_id = $1 AND kind = 'swap' AND meta->>'side' = 'buy' AND status <> 'failed' AND created_at > date_trunc('day', now()) AND ref <> $2", [p.agentId, refOf("swap", p.runId ?? `ext:${p.agentId}`, p.key)]))!;
      if (Number(used.s) + Number(p.amount) > Number(agent.trade_daily_micro)) reasons.push(`over the owner's limit of ${agent.trade_daily_micro} micro USDG of buying per day`);
    }
  } else if (p.amount > v.eth) reasons.push("vault does not hold that much ETH");
  const open = await one("SELECT 1 FROM chain_txs WHERE agent_id = $1 AND kind = 'swap' AND status IN ('queued','pending') AND ref <> $2", [p.agentId, refOf("swap", p.runId ?? `ext:${p.agentId}`, p.key)]);
  if (open) reasons.push("a previous trade has not settled yet");
  if (reasons.length) return { accepted: false as const, reasons };

  const [out, spot] = await Promise.all([quote(p.side, p.amount), poolState()]);
  const exec = p.side === "buy" ? Number(p.amount) / 1e6 / Number(formatEther(out)) : Number(out) / 1e6 / Number(formatEther(p.amount));
  const cost = Math.abs(exec / spot.usdgPerEth - 1) * 10_000;
  if (cost > v.permission.maxImpactBps) return { accepted: false as const, reasons: [`execution would cost ${cost.toFixed(0)} bps against spot, the vault allows ${v.permission.maxImpactBps}. Try a smaller amount.`] };
  const minOut = (out * 9950n) / 10_000n;
  const ref = refOf("swap", p.runId ?? `ext:${p.agentId}`, p.key);
  const [tokenIn, tokenOut] = p.side === "buy" ? [USDG, NATIVE] : [NATIVE, USDG];
  const t = await enqueueTx({ ref, signer: "operator", kind: "swap", to: vault, abi: vaultAbi, fn: "swap", args: [contracts!.swapAdapter, tokenIn, tokenOut, p.amount, minOut, ref], agentId: p.agentId, runId: p.runId, meta: { side: p.side, amount: p.amount.toString(), quoted: out.toString(), thesis: p.thesis.slice(0, 400) } });
  return { accepted: true as const, tx_id: t.id, status: t.status, quoted_out: out.toString(), min_out: minOut.toString(), cost_bps: Math.round(cost), note: "Queued. It is not a fill until the transaction confirms." };
}
