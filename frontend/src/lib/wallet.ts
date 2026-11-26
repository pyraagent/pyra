import { BaseError, createPublicClient, createWalletClient, custom, http, parseAbi, type Abi, type Address, type Hex } from "viem";
import type { Config } from "./api";
import type { WalletHandle } from "./auth";

export const erc20 = parseAbi(["function approve(address,uint256) returns (bool)", "function allowance(address,address) view returns (uint256)", "function balanceOf(address) view returns (uint256)"]);
export const vaultAbi = parseAbi([
  "struct Permission { address operator; uint64 expiresAt; uint16 maxImpactBps; uint128 perTxLimit; uint128 dailyLimit; uint128 totalLimit; }",
  "function deposit(uint256)", "function withdraw(address token, uint256 amount, address to)", "function grantPermission(Permission)", "function revokePermission()", "function retire()",
  "function setPayees(address[],bool)", "function setAdapters(address[],bool)",
]);
export const factoryAbi = parseAbi([
  "struct Permission { address operator; uint64 expiresAt; uint16 maxImpactBps; uint128 perTxLimit; uint128 dailyLimit; uint128 totalLimit; }",
  "struct Config { Permission permission; address[] payees; address[] adapters; address[] escrows; address[] tokens; }",
  "function createVault(bytes32 agentId, Config cfg) returns (address)",
]);
export const escrowAbi = parseAbi(["function createJob(bytes32 key, uint128 amount, uint64 deadline, uint32 reviewPeriod, bytes32 specHash) returns (bytes32)", "function release(bytes32)", "function dispute(bytes32)", "function cancel(bytes32)", "function refundExpired(bytes32)"]);

export const prizeAbi = parseAbi(["function fund(uint256 id, uint128 amount)", "function claim(uint256 id, uint8 rank)", "function flag(uint256 id, address vault, bytes32 evidenceHash)"]);

export const dailyAbi = parseAbi(["function fund(uint256 first, uint256 count, uint128 perDay)", "function takeBack(uint256 d)", "function flag(uint256 d, address vault, bytes32 evidenceHash)", "function refund(uint256 d, address sponsor)"]);

/** Every reason PYRA's contracts and USDG give for saying no, so a refusal can be put into words. */
const errors = parseAbi([
  "error Unauthorized()", "error BadState()", "error BadParams()", "error JobExists()", "error SelfDealing()", "error NotOwner()", "error NotOperator()", "error PermissionExpired()", "error OverPerTxLimit()", "error OverDailyLimit()", "error OverTotalLimit()", "error NotAllowlisted()",
  "error RefUsed()", "error BadAmount()", "error BadPermission()", "error FundingCap()", "error FundingFloor()", "error AlreadyInitialized()", "error VaultRetired()", "error NativeTransferFailed()", "error InsufficientOutput()", "error TooManyAgents()", "error VaultExists()", "error NotVault()",
  "error ERC20InsufficientBalance(address,uint256,uint256)", "error ERC20InsufficientAllowance(address,uint256,uint256)",
]);

export const client = (c: Config) => createPublicClient({ cacheTime: 0, transport: http(c.rpcUrl) });

/** Simulates first so a rejected call costs nothing, then asks the wallet and waits for the receipt. */
export async function send(c: Config, w: WalletHandle, call: { address: Address; abi: Abi | readonly unknown[]; functionName: string; args?: readonly unknown[] }, say: (s: string) => void): Promise<Hex> {
  await w.switchChain(c.chainId);
  const pub = client(c);
  say("Checking the transaction");
  await pub.simulateContract({ ...call, abi: [...call.abi, ...errors], account: w.address } as any);
  say("Confirm in your wallet");
  const wc = createWalletClient({ account: w.address, transport: custom(await w.provider()) });
  const hash = await wc.writeContract({ ...call, chain: { id: c.chainId, name: c.chainName, nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [c.rpcUrl] } } } } as any);
  say("Waiting for confirmation");
  const r = await pub.waitForTransactionReceipt({ hash, timeout: 120_000 });
  if (r.status !== "success") throw new Error("The transaction was mined but reverted. Nothing changed.");
  return hash;
}

export async function approveExact(c: Config, w: WalletHandle, spender: Address, amount: bigint, say: (s: string) => void) {
  const pub = client(c);
  const [bal, allowance] = await Promise.all([
    pub.readContract({ address: c.usdg, abi: erc20, functionName: "balanceOf", args: [w.address] }),
    pub.readContract({ address: c.usdg, abi: erc20, functionName: "allowance", args: [w.address, spender] }),
  ]);
  if (bal < amount) throw new Error(`That wallet holds ${(Number(bal) / 1e6).toFixed(2)} USDG, which is less than this needs.`);
  if (allowance !== amount) {
    say("Step 1 of 2, approve this exact amount");
    await send(c, w, { address: c.usdg, abi: erc20, functionName: "approve", args: [spender, amount] }, (s) => say(`Step 1 of 2. ${s}`));
  }
}

const REASONS: Record<string, string> = {
  FundingCap: "Funded capital cannot go above $1,000.", FundingFloor: "Funded capital has to start at $5 or more.", TooManyAgents: "This wallet already owns five active vaults.", VaultExists: "This agent already has a vault.",
  NotOwner: "Only the wallet that owns this vault can do that.", BadPermission: "Those limits are not allowed. Per transaction, daily and total must rise in that order, and expire within 90 days.", VaultRetired: "This vault has been retired.",
  BadState: "It is not in a state that allows this yet, or someone has done it already. Wait a few seconds and look again.", Unauthorized: "This wallet is not allowed to do that.", JobExists: "This job is already in escrow.", BadAmount: "That amount is not allowed here.", BadParams: "The contract refused these values. Reload the page and try again.", ERC20InsufficientBalance: "That wallet does not hold enough USDG.", ERC20InsufficientAllowance: "The USDG approval is missing or too small. Try again.",
};
export function explain(e: unknown): string {
  if (e instanceof BaseError) {
    const s = e.shortMessage || e.message;
    if (/user rejected|denied/i.test(s + e.details)) return "You declined it in the wallet. Nothing was sent.";
    for (const k of Object.keys(REASONS)) if (e.message.includes(k)) return REASONS[k];
    if (/insufficient funds/i.test(e.message)) return "The wallet does not have enough testnet ETH for gas.";
    return s.split("\n")[0];
  }
  return (e as Error)?.message ?? "Something went wrong.";
}
