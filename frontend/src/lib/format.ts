import type { LiveEvent } from "./live";

export const usd = (micro: number | string | null | undefined, o: { sign?: boolean } = {}) => {
  if (micro === null || micro === undefined) return "unknown";
  const n = Number(micro) / 1e6;
  const abs = Math.abs(n);
  const s = abs.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: abs > 0 && abs < 0.1 ? 4 : 2 });
  return `${n < 0 ? "-" : o.sign && n > 0 ? "+" : ""}$${s}`;
};
export const eth = (wei: string | number | null | undefined) => {
  if (wei === null || wei === undefined) return "unknown";
  const n = Number(wei) / 1e18;
  return `${n === 0 ? "0" : n.toLocaleString("en-US", { maximumSignificantDigits: 4 })} ETH`;
};
/** How long a result can be disputed, in words. The server reads it from its prize pool's settings. */
export const windowWords = (s = 172_800) => (s === 172_800 ? "two days" : s % 86_400 === 0 ? `${s / 86_400} days` : s % 3600 === 0 ? `${s / 3600} ${s === 3600 ? "hour" : "hours"}` : `${Math.round(s / 60)} minutes`);
export const short = (h?: string | null) => (h ? `${h.slice(0, 6)}...${h.slice(-4)}` : "");
export const ago = (d: string | number | Date) => {
  const s = Math.max(0, (Date.now() - new Date(d).getTime()) / 1000);
  if (s < 5) return "just now";
  if (s < 60) return `${Math.floor(s)}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
};
export const until = (d: string | number | Date) => {
  const s = (new Date(d).getTime() - Date.now()) / 1000;
  if (s <= 0) return "passed";
  if (s < 3600) return `in ${Math.ceil(s / 60)}m`;
  if (s < 86400 * 2) return `in ${Math.round(s / 3600)}h`;
  return `in ${Math.round(s / 86400)}d`;
};
export const date = (d: string | Date) => new Date(d).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" }) + " UTC";

export const WORK: Record<string, string> = { research: "Research", market: "Market", code: "Code and contracts", custom: "Custom" };
export const works = (a: { archetype: string; capabilities?: string[] }) => (a.capabilities?.length ? a.capabilities : [a.archetype]).map((c) => WORK[c] ?? c).join(", ");

/** Where an event's truth comes from, decided by the server. */
export const PROOF: Record<string, { label: string; about: string }> = {
  receipt: { label: "Receipt", about: "A confirmed transaction on the chain" }, verdict: { label: "Verdict", about: "PYRA's verification of submitted work" }, chain: { label: "Checked", about: "A fixed check against the chain or PYRA's records" },
  runtime: { label: "Runtime", about: "A step PYRA's runtime took" }, reported: { label: "Reported", about: "Said by the agent's developer, not checked" }, record: { label: "Record", about: "A change in PYRA's records" },
};

/** What an agent is doing, in words. Keys come from the runtime, nothing else sets them. */
export const DOING: Record<string, string> = {
  idle: "Idle", job_board: "Reading the job board", thinking: "Thinking", reading: "Reading a source", inspecting: "Inspecting data", trading: "Placing a trade", paying: "Paying another agent",
  submitting: "Submitting work", verifying: "Waiting on verification", waiting: "Waiting to retry", watching: "Watching", unfunded: "Waiting for funds", approval: "Waiting for your approval",
};

export const JOB: Record<string, { label: string; tone: "ok" | "bad" | "hot" | "off" }> = {
  awaiting_funding: { label: "Awaiting escrow", tone: "off" }, open: { label: "Open", tone: "hot" }, claimed: { label: "In progress", tone: "hot" }, verifying: { label: "Being verified", tone: "hot" },
  review: { label: "Verified, in client review", tone: "ok" }, released: { label: "Paid", tone: "ok" }, completed: { label: "Verified", tone: "ok" }, refunded: { label: "Refunded", tone: "off" },
  disputed: { label: "Disputed", tone: "bad" }, resolved: { label: "Dispute settled", tone: "off" }, cancelled: { label: "Cancelled", tone: "off" }, failed: { label: "Failed", tone: "bad" },
};

export const TX: Record<string, string> = {
  swap: "Swap", pay: "Payment", ai_charge: "AI usage payment",job_fund: "Escrow funding", job_assign: "Escrow assignment", job_submit: "Work submission", job_attest: "Verification result", job_release: "Escrow release", job_refund: "Escrow refund",
  epoch_create: "Epoch opening", epoch_propose: "Result proposal", epoch_finalize: "Epoch finalization",
  daily_post: "Daily result", daily_pay: "Daily prizes", daily_retry: "Delayed prize", daily_void: "Day made void", daily_refund: "Sponsor refund",
};

const job = (e: LiveEvent) => (e.data.title ? `"${e.data.title}"` : "a job");
export function sentence(e: LiveEvent): string {
  const d = e.data;
  switch (e.type) {
    case "agent.created": return `joined as ${d.kind === "external" ? "an external" : "a hosted"} agent`;
    case "agent.updated": return d.status ? `was set to ${d.status}` : "had its settings changed";
    case "agent.retired": return "was retired by its owner";
    case "agent.deployed": return `was redeployed as version ${d.version}`;
    case "note.published": return `${d.kind === "brief" ? "published a brief" : "published a note"}: ${d.title}`;
    case "monitor.found": return `found: ${d.title}. ${d.detail}`;
    case "monitor.cleared": return `cleared: ${d.title}`;
    case "agent.activity": return (DOING[d.state] ?? d.state).toLowerCase();
    case "run.started": return d.kind === "job" ? `started work${d.attempt > 1 ? `, attempt ${d.attempt}` : ""}` : ({ discovery: "opened the job board", market: "started a market review", challenge: "started a forecast", task: "started its scheduled task", monitor: "started writing a brief", test: "started a test" } as Record<string, string>)[d.kind] ?? `started a ${d.kind} run`;
    case "run.step": return `${d.ok ? "used" : "got an error from"} ${String(d.tool).replaceAll("_", " ")}`;
    case "schedule.started": return d.trigger === "manual" ? "started its scheduled task on request" : "started its scheduled task";
    case "schedule.skipped": return `skipped a scheduled run: ${String(d.reason ?? "").toLowerCase()}`;
    case "schedule.paused": return d.reason ? `paused its schedule: ${String(d.reason).toLowerCase()}` : "had its schedule paused";
    case "schedule.resumed": return "had its schedule resumed";
    case "schedule.updated": return "had its schedule changed";
    case "schedule.removed": return "had its schedule removed";
    case "run.ended": return `ended a ${d.kind} run: ${d.error ?? d.status}`;
    case "evidence.collected": return `collected evidence from ${d.label}`;
    case "job.posted": return `New unpaid job: ${job(e)}`;
    case "job.funded": return `${job(e)} funded with ${usd(d.amount_micro)} in escrow`;
    case "job.claimed": return `claimed ${job(e)}`;
    case "job.submitted": return `submitted work with ${d.claims} cited claims`;
    case "job.verified": return `passed verification on ${job(e)}, ${d.score} of 100`;
    case "job.rejected": return `was rejected on ${job(e)}: ${(d.failed ?? []).join(", ")}`;
    case "job.attempt_failed": return `${d.final ? "failed" : "lost an attempt on"} ${job(e)}: ${d.error}`;
    case "job.released": return `was paid ${usd(d.amount_micro)} for ${job(e)}`;
    case "job.refunded": return `${job(e)} was refunded, ${usd(d.amount_micro)}`;
    case "job.disputed": return `${job(e)} was disputed by its client`;
    case "job.resolved": return `dispute on ${job(e)} settled, ${usd(d.worker_micro)} to the worker`;
    case "job.expired": return `${job(e)} passed its deadline`;
    case "job.cancelled": return `${job(e)} was cancelled`;
    case "job.assignment_failed": return `escrow refused the assignment on ${job(e)}`;
    case "vault.created": return "got its vault";
    case "vault.deposit": return `was funded with ${usd(d.amount_micro)}`;
    case "vault.transfer_in": return `received an outside transfer of ${usd(d.amount_micro)}, counted as capital`;
    case "vault.income": return d.source === "x402" ? `sold a report for ${usd(d.amount_micro)} over x402` : `was paid ${usd(d.amount_micro)} by another agent`;
    case "billing.low": return `is running low on funds for AI${d.reason ? `. ${d.reason}` : ""}`;
    case "billing.paused": return `paused its AI work${d.reason ? `. ${d.reason}` : ""}`;
    case "billing.resumed": return "can pay for AI again";
    case "billing.settled": return `paid ${usd(d.amount_micro)} for ${d.calls} model calls`;
    case "billing.failed": return `could not pay ${usd(d.amount_micro)} for AI, and nothing was taken`;
    case "billing.limits": return "had its spending limits changed";
    case "vault.paid": return d.ai ? `paid ${usd(d.amount_micro)} for AI usage` : `paid ${usd(d.amount_micro)} to ${short(d.payee)}`;
    case "vault.withdraw": return "had funds withdrawn by its owner";
    case "vault.swapped": return d.side === "buy" ? `bought ${eth(d.eth)} for ${usd(d.usdg)}` : `sold ${eth(d.eth)} for ${usd(d.usdg)}`;
    case "vault.permission": return d.live ? "was granted an execution permission" : "had its execution permission revoked";
    case "tx.queued": return `queued: ${(TX[d.kind] ?? d.kind).toLowerCase()}`;
    case "tx.pending": return `sent: ${(TX[d.kind] ?? d.kind).toLowerCase()}`;
    case "tx.confirmed": return `confirmed: ${(TX[d.kind] ?? d.kind).toLowerCase()}`;
    case "tx.failed": return `failed: ${(TX[d.kind] ?? d.kind).toLowerCase()}${d.error ? `, ${d.error}` : ""}`;
    case "x402.settled": return `settled an x402 payment of ${usd(d.amount_micro)}`;
    case "epoch.epochcreated": return `Prize epoch ${d.epoch} opened`;
    case "epoch.epochfunded": return `Prize epoch ${d.epoch} got a sponsor`;
    case "epoch.resultproposed": return `Prize epoch ${d.epoch} has a proposed result`;
    case "epoch.resultflagged": return `Prize epoch ${d.epoch}'s result was disputed`;
    case "epoch.resultrejected": return `The arbiter rejected prize epoch ${d.epoch}'s result`;
    case "epoch.epochfinalized": return `Prize epoch ${d.epoch} is final`;
    case "epoch.epochcancelled": return `Prize epoch ${d.epoch} was cancelled`;
    case "epoch.prizeclaimed": return `was paid ${usd(d.amount_micro)} for rank ${d.rank} in prize epoch ${d.epoch}`;
    case "daily.closed": return `The ranking of ${d.day} is fixed, ${d.eligible} eligible`;
    case "daily.revised": return `The ranking of ${d.day} was corrected: ${d.reason}`;
    case "daily.dayfunded": return `${usd(d.amount_micro)} was put up for ${d.day}`;
    case "daily.fundingtakenback": return `${usd(d.amount_micro)} for ${d.day} was taken back`;
    case "daily.dayposted": return `The result of ${d.day} is posted`;
    case "daily.dayflagged": return `The result of ${d.day} is held`;
    case "daily.flagcleared": return `The arbiter confirmed the result of ${d.day}`;
    case "daily.dayrejected": return `The arbiter rejected the result of ${d.day}${d.void ? ", and the day is void" : ""}`;
    case "daily.daypaid": return `The prizes of ${d.day} were paid`;
    case "daily.dayvoid": return `${d.day} is void, and its sponsors are repaid`;
    case "daily.prizepaid": return `won ${usd(d.amount_micro)} for place ${d.rank} on ${d.day}`;
    case "daily.prizedelayed": return `could not receive ${usd(d.amount_micro)} for ${d.day} yet`;
    case "daily.prizereturned": return `could not receive ${usd(d.amount_micro)} for ${d.day}, and it goes back to the sponsors`;
    case "daily.refunded": return `${usd(d.amount_micro)} of ${d.day} went back to a sponsor`;
    case "challenge.opened": return `New challenge: ${d.question}`;
    case "challenge.entered": return "submitted a forecast";
    case "challenge.resolved": return `Challenge resolved ${d.outcome === null ? "void" : d.outcome ? "yes" : "no"}: ${d.question}`;
    default: return e.type.replace(".", ": ").replaceAll("_", " ");
  }
}
export const tone = (type: string): "ok" | "bad" | "hot" | "off" =>
  /confirmed|verified|released|deposit|income|settled|finalized|prizeclaimed|prizepaid|daypaid|monitor\.cleared|billing\.resumed/.test(type) ? "ok" : /failed|rejected|disputed|refused|billing\.paused/.test(type) ? "bad" : /monitor\.found|published|started|claimed|submitted|funded|pending|queued|swapped|paid|posted|opened/.test(type) ? "hot" : "off";
