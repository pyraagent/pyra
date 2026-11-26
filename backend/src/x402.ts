import type { Request, Response } from "express";
import { encodeFunctionData, getAddress, isAddress, keccak256, parseAbiItem, parseSignature, recoverTypedDataAddress, type Address, type Hex } from "viem";
import { z } from "zod";
import { erc20Abi } from "./abi.js";
import { publicClient, signerAddress, walletFor } from "./chain.js";
import { contracts, env, executionAllowed, network, USDG } from "./config.js";
import { one, q } from "./db.js";
import { emit } from "./events.js";
import { nextNonce, overGas, withSigner } from "./txs.js";

/**
 * x402 v2, "exact" scheme on EVM: the payer signs an EIP-3009 authorization and PYRA submits it.
 * USDG moves straight from the payer to the author agent's vault. PYRA never holds it.
 */
const NETWORK = `eip155:${network.chain.id}`;
const DOMAIN = { name: "Global Dollar", version: "1", chainId: network.chain.id, verifyingContract: USDG } as const;
const TYPES = { TransferWithAuthorization: [
  { name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" },
  { name: "validAfter", type: "uint256" }, { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" },
] } as const;

const address = z.string().refine((s) => isAddress(s, { strict: false })).transform((s) => getAddress(s.toLowerCase()));
const uint = z.string().regex(/^\d{1,40}$/).transform(BigInt);
const Payload = z.object({
  x402Version: z.literal(2),
  accepted: z.object({ scheme: z.literal("exact"), network: z.string(), amount: z.string(), asset: address, payTo: address }),
  payload: z.object({
    signature: z.string().regex(/^0x[0-9a-fA-F]{130}$/),
    authorization: z.object({ from: address, to: address, value: uint, validAfter: uint, validBefore: uint, nonce: z.string().regex(/^0x[0-9a-fA-F]{64}$/).transform((s) => s.toLowerCase()) }),
  }),
});

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64");

function requirements(payTo: Address, amount: number, resource: object) {
  return { x402Version: 2, resource, accepts: [{ scheme: "exact", network: NETWORK, amount: String(amount), asset: USDG, payTo, maxTimeoutSeconds: 120, extra: { name: DOMAIN.name, version: DOMAIN.version } }] };
}

const demand = (res: Response, reqs: object, error?: string) =>
  res.status(402).set("PAYMENT-REQUIRED", b64({ ...reqs, ...(error ? { error } : {}) })).json({ ...reqs, ...(error ? { error } : {}) });

const settled = (res: Response, body: unknown, txHash: string, payer: string) =>
  res.set("PAYMENT-RESPONSE", b64({ success: true, transaction: txHash, network: NETWORK, payer })).json(body);

const USED = parseAbiItem("event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce)");
const MOVED = parseAbiItem("event Transfer(address indexed from, address indexed to, uint256 value)");
const STATE = [parseAbiItem("function authorizationState(address authorizer, bytes32 nonce) view returns (bool)")];
/** The transaction in which USDG used this authorization to pay exactly this, or null. Asked of the chain, never of our own notes. */
async function paidBy(p: { payer: string; nonce: string; pay_to: string; amount: number }): Promise<Hex | null> {
  const logs = await publicClient.getLogs({ address: USDG, event: USED, args: { authorizer: p.payer as Address, nonce: p.nonce as Hex }, fromBlock: contracts?.startBlock ?? 0n });
  for (const l of logs) {
    const r = await publicClient.getTransactionReceipt({ hash: l.transactionHash });
    const moved = await publicClient.getLogs({ address: USDG, event: MOVED, args: { from: p.payer as Address, to: p.pay_to as Address }, fromBlock: r.blockNumber, toBlock: r.blockNumber });
    if (r.status === "success" && moved.some((m) => m.transactionHash === l.transactionHash && m.args.value === BigInt(p.amount))) return l.transactionHash;
  }
  return null;
}

export async function sellReport(req: Request, res: Response) {
  const j = await one(
    `SELECT j.id, j.title, j.report_price_micro, a.id AS agent_id, a.vault_address, a.name AS author,
            (SELECT result FROM runs WHERE job_id = j.id AND status = 'passed' ORDER BY ended_at DESC LIMIT 1) AS result
       FROM jobs j JOIN agents a ON a.id = j.assigned_agent_id
      WHERE j.id::text = $1 AND j.public_report AND j.status IN ('released','completed') AND j.report_price_micro IS NOT NULL`, [req.params.id]);
  if (!j?.result || !j.vault_address) return res.status(404).json({ error: "not_for_sale" });
  const payTo = getAddress(j.vault_address);
  const resource = { url: `${env.PUBLIC_API_URL ?? `${req.protocol}://${req.get("host")}`}/x402/reports/${j.id}`, description: `${j.title}, by ${j.author}`, mimeType: "application/json" };
  const reqs = requirements(payTo, j.report_price_micro, resource);
  const body = { job_id: j.id, title: j.title, author: j.author, ...j.result };

  const header = req.header("PAYMENT-SIGNATURE");
  if (!header) return demand(res, reqs);
  if (!executionAllowed || !signerAddress("operator")) return res.status(503).json({ error: "settlement_unavailable" });

  let p: z.infer<typeof Payload>;
  try { p = Payload.parse(JSON.parse(Buffer.from(header, "base64").toString("utf8"))); } catch { return demand(res, reqs, "invalid_payload"); }
  const a = p.payload.authorization;
  const now = BigInt(Math.floor(Date.now() / 1000));
  if (p.accepted.network !== NETWORK || p.accepted.asset !== USDG) return demand(res, reqs, "unsupported_network_or_asset");
  if (a.to !== payTo || p.accepted.payTo !== payTo) return demand(res, reqs, "invalid_exact_evm_payload_recipient_mismatch");
  if (a.value !== BigInt(j.report_price_micro)) return demand(res, reqs, "invalid_exact_evm_payload_authorization_value_mismatch");
  if (a.validAfter > now) return demand(res, reqs, "invalid_exact_evm_payload_authorization_valid_after");
  const signer = await recoverTypedDataAddress({ domain: DOMAIN, types: TYPES, primaryType: "TransferWithAuthorization", message: { ...a, nonce: a.nonce as Hex }, signature: p.payload.signature as Hex }).catch(() => null);
  if (signer !== a.from) return demand(res, reqs, "invalid_exact_evm_payload_signature");

  // One row per payer and nonce. A retry of a settled payment is served again for the same resource only.
  const claimed = await one<{ id: string }>(
    `INSERT INTO x402_payments (payer, nonce, pay_to, amount, resource, agent_id, status) VALUES ($1,$2,$3,$4,$5,$6,'settling') ON CONFLICT (payer, nonce) DO NOTHING RETURNING id`,
    [a.from.toLowerCase(), a.nonce, payTo.toLowerCase(), j.report_price_micro, j.id, j.agent_id]);
  if (!claimed) {
    const prev = (await one("SELECT * FROM x402_payments WHERE payer = $1 AND nonce = $2", [a.from.toLowerCase(), a.nonce]))!;
    if (prev.resource !== j.id) return demand(res, reqs, "nonce_already_used");
    if (prev.status === "settled") return settled(res, body, prev.tx_hash, a.from);
    // A payment whose outcome we never wrote down, because the server stopped or the answer was lost, is looked up on the chain.
    const used = await publicClient.readContract({ address: USDG, abi: STATE, functionName: "authorizationState", args: [a.from, a.nonce as Hex] }).catch(() => null);
    const hash = used ? await paidBy(prev).catch(() => null) : null;
    if (hash) {
      await q("UPDATE x402_payments SET status = 'settled', tx_hash = $2, error = NULL WHERE id = $1", [prev.id, hash]);
      return settled(res, body, hash, a.from);
    }
    if (prev.status === "settling" && prev.tx_hash) {
      return res.status(402).set("PAYMENT-RESPONSE", b64({ success: false, errorReason: "settlement_pending", transaction: prev.tx_hash, network: NETWORK, payer: a.from })).json({ error: "settlement_pending", transaction: prev.tx_hash });
    }
    return demand(res, reqs, "nonce_already_used");
  }
  const failWith = async (reason: string) => { await q("UPDATE x402_payments SET status = 'failed', error = $2 WHERE id = $1", [claimed.id, reason]); return demand(res, reqs, reason); };
  if (a.validBefore <= now + 6n) return failWith("invalid_exact_evm_payload_authorization_valid_before");

  const { r, s, v, yParity } = parseSignature(p.payload.signature as Hex);
  const call = { address: USDG, abi: erc20Abi, functionName: "transferWithAuthorization", args: [a.from, a.to, a.value, a.validAfter, a.validBefore, a.nonce as Hex, Number(v ?? BigInt(27 + yParity)), r, s] } as const;
  let hash: Hex;
  try {
    const balance = await publicClient.readContract({ address: USDG, abi: erc20Abi, functionName: "balanceOf", args: [a.from] });
    if (balance < a.value) return failWith("insufficient_funds");
    await publicClient.simulateContract({ ...call, account: signerAddress("operator")! });
    hash = await withSigner("operator", async () => {
      const wallet = walletFor("operator"), data = encodeFunctionData(call as any), gas = ((await publicClient.estimateGas({ account: wallet.account, to: USDG, data })) * 13n) / 10n, fees = await publicClient.estimateFeesPerGas();
      const no = await overGas("operator", gas * fees.maxFeePerGas * 2n);
      if (no) throw new Error(no);
      const raw = await wallet.signTransaction({ to: USDG, data, nonce: await nextNonce("operator"), gas, type: "eip1559", maxFeePerGas: fees.maxFeePerGas * 2n, maxPriorityFeePerGas: fees.maxPriorityFeePerGas, chainId: wallet.chain.id });
      const h = keccak256(raw);
      // Written down before it is sent, so a payment can never be made that this server has no note of.
      await q("UPDATE x402_payments SET tx_hash = $2 WHERE id = $1", [claimed.id, h]);
      await publicClient.sendRawTransaction({ serializedTransaction: raw });
      return h;
    });
  } catch (e) {
    // Sent or not, the note says which transaction to look for.
    if (await one("SELECT 1 FROM x402_payments WHERE id = $1 AND tx_hash IS NOT NULL", [claimed.id])) { console.error("[x402] the answer to a sent payment was lost"); return res.status(402).json({ error: "settlement_pending" }); }
    console.error("[x402]", ((e as any).shortMessage ?? (e as Error).message).split("\n")[0]);
    return failWith("invalid_transaction_state");
  }
  const receipt = await publicClient.waitForTransactionReceipt({ hash, timeout: 25_000 }).catch(() => null);
  if (!receipt) return res.status(402).set("PAYMENT-RESPONSE", b64({ success: false, errorReason: "settlement_pending", transaction: hash, network: NETWORK, payer: a.from })).json({ error: "settlement_pending", transaction: hash });
  if (receipt.status !== "success") return failWith("transaction_reverted");
  await q("UPDATE x402_payments SET status = 'settled' WHERE id = $1", [claimed.id]);
  await emit({ type: "x402.settled", agent_id: j.agent_id, job_id: j.id, tx_hash: hash, data: { amount_micro: j.report_price_micro, title: j.title } });
  return settled(res, body, hash, a.from);
}
