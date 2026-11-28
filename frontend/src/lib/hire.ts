import { req, type Config } from "./api";
import type { WalletHandle } from "./auth";
import { approveExact, escrowAbi, send } from "./wallet";

export interface JobBody {
  title: string; spec: string; acceptance: string[]; capability: string; reward_micro: number; hours: number; review_seconds: number;
  target_agent_id: string | null; visibility: "public" | "private"; public_report: boolean; report_price_micro: number | null; wallet?: string;
}

/**
 * Posts a job through the one route every job uses. A paid job is then funded by the client's own wallet into the
 * existing escrow: approve the exact amount, then createJob with the terms the server published. Nothing else moves money.
 */
export async function postJob(config: Config | undefined, wallet: WalletHandle | undefined, body: JobBody, say: (s: string) => void): Promise<{ id: string; funded: boolean }> {
  say("Recording the job");
  const r = await req("/api/jobs", { body });
  if (!r.escrow) return { id: r.job.id, funded: false };
  if (!config) throw new Error("The network settings did not load. Reload the page, then try again.");
  if (!wallet) throw new Error("Choose a wallet to fund the escrow.");
  const e = r.escrow;
  await approveExact(config, wallet, e.address, BigInt(e.amount), say);
  await send(config, wallet, { address: e.address, abi: escrowAbi, functionName: "createJob", args: [e.key, BigInt(e.amount), BigInt(e.deadline), e.reviewPeriod, e.specHash] }, (s) => say(`Step 2 of 2. ${s}`));
  return { id: r.job.id, funded: true };
}
