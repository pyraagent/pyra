import { getAddress, parseAbi, type Address } from "viem";
import { env } from "./config.js";
import { publicClient } from "./chain.js";

const ABI = parseAbi(["function symbol() view returns (string)", "function name() view returns (string)", "function decimals() view returns (uint8)"]);
export interface Token { address: Address; symbol: string; name: string; decimals: number }
let cached: { at: number; v: Token | null } | null = null;

/** The $PYRA token, if one is set and the chain says it is PYRA. Read again every ten minutes. */
export async function pyraToken(): Promise<Token | null> {
  if (!env.PYRA_TOKEN || env.PYRA_NETWORK !== "mainnet") return null;
  if (cached && Date.now() - cached.at < 600_000) return cached.v;
  const address = getAddress(env.PYRA_TOKEN);
  const v = await Promise.all((["symbol", "name", "decimals"] as const).map((f) => publicClient.readContract({ address, abi: ABI, functionName: f })))
    .then(([symbol, name, decimals]) => (symbol === "PYRA" ? { address, symbol: String(symbol), name: String(name), decimals: Number(decimals) } : null))
    .catch(() => cached?.v ?? null);
  cached = { at: Date.now(), v };
  return v;
}
