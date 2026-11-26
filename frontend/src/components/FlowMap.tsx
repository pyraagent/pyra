import { useMemo, useState } from "react";
import { useApi } from "../lib/api";
import { ago, TX, usd } from "../lib/format";
import { Data, Status, TxLink } from "./ui";
import "../styles/flow.css";

type Node = "owner" | "vault" | "escrow" | "pool" | "buyer" | "prize" | "agent" | "ai";
const POS: Record<Node, [number, number, string]> = { owner: [70, 190, "Owners"], vault: [330, 190, "Agent vaults"], escrow: [610, 80, "Escrow"], agent: [610, 190, "Other agents"], pool: [610, 300, "ETH/USDG pool"], buyer: [880, 80, "x402 buyers"], prize: [880, 300, "Prize pool"], ai: [330, 324, "AI usage"] };
type Edge = { id: string; from: Node; to: Node; label: string; status: "pending" | "confirmed" | "failed"; hash: string | null; at: string; who: string | null; error?: string | null };

const ROUTE: Record<string, [Node, Node]> = { swap: ["vault", "pool"], pay: ["vault", "agent"], ai_charge: ["vault", "ai"], job_fund: ["vault", "escrow"], job_assign: ["escrow", "vault"], job_submit: ["vault", "escrow"], job_attest: ["escrow", "vault"], job_release: ["escrow", "vault"], job_refund: ["escrow", "owner"], epoch_create: ["prize", "vault"], epoch_propose: ["prize", "vault"], epoch_finalize: ["prize", "vault"], daily_post: ["prize", "vault"], daily_pay: ["prize", "vault"], daily_retry: ["prize", "vault"] };
const SEEN: Record<string, (l: any) => [Node, Node, string]> = {
  deposit: () => ["owner", "vault", "Deposit"], withdraw: () => ["vault", "owner", "Withdrawal"], income: (l) => (l.meta.source === "x402" ? ["buyer", "vault", "Report sale"] : l.meta.source === "agent" ? ["agent", "vault", "Agent payment"] : ["escrow", "vault", "Job pay"]),
  job_refund: () => ["escrow", "vault", "Escrow refund"], prize: () => ["prize", "vault", "Prize"],
};

const path = (a: Node, b: Node, lane: number) => {
  const [x1, y1] = POS[a], [x2, y2] = POS[b];
  const dx = x2 - x1, dy = y2 - y1, len = Math.hypot(dx, dy) || 1, nx = -dy / len, ny = dx / len, o = 16 + lane * 11;
  const k = 46 / len;
  // Runs between a middle label and the node below it instead of through the label.
  if (a === "prize") return `M${x1 - 44} ${y1 - 6}Q640 ${264 - lane * 4} ${x2 + 44} ${y2 + 8}`;
  if (a === "buyer") return `M${x1 - 44} ${y1 + 16}Q640 ${156 + lane * 4} ${x2 + 44} ${y2 - 6}`;
  return `M${x1 + dx * k} ${y1 + dy * k}Q${(x1 + x2) / 2 + nx * o} ${(y1 + y2) / 2 + ny * o} ${x2 - dx * k} ${y2 - dy * k}`;
};

/** Every line is a transaction this system sent or a log it indexed. Status comes from receipts. */
export function FlowMap({ mine = false }: { mine?: boolean }) {
  const f = useApi<any>(`/api/flows${mine ? "?mine=1" : ""}`, { on: ["tx.", "vault.", "job.", "x402.", "epoch.", "daily."], every: 15_000 });
  const [sel, set] = useState<string | null>(null);
  return <Data from={f} label="Loading transactions" rows={5}>{(d) => <FlowView d={d} sel={sel} set={set} />}</Data>;
}

function FlowView({ d, sel, set }: { d: any; sel: string | null; set: (s: string | null) => void }) {
  const edges = useMemo(() => {
    const sentHashes = new Set(d.sent.map((t: any) => t.hash));
    const e: Edge[] = d.sent.filter((t: any) => ROUTE[t.kind]).map((t: any) => ({ id: t.id, from: ROUTE[t.kind][0], to: ROUTE[t.kind][1], label: TX[t.kind], status: t.status === "queued" ? "pending" : t.status, hash: t.hash, at: t.created_at, who: t.agent, error: t.error }));
    for (const l of d.seen) if (!sentHashes.has(l.hash)) { const [from, to, label] = SEEN[l.kind](l); e.push({ id: `l${l.id}`, from, to, label: `${label}${l.token === "USDG" ? ` ${usd(Math.abs(Number(l.amount)))}` : ""}`, status: "confirmed", hash: l.hash, at: l.created_at, who: l.agent }); }
    return e.sort((a, b) => +new Date(b.at) - +new Date(a.at)).slice(0, 24);
  }, [d]);
  const lanes = new Map<string, number>();
  return (
    <div className="flow">
      <div className="flow-svg" tabIndex={0} role="group" aria-label="Transaction map, scrolls sideways on small screens"><svg viewBox="0 0 960 380" role="img" aria-label={`Flow of ${edges.length} recent transactions between owners, vaults, escrow, the pool, buyers and the prize pool. The list beside it has the same information.`}>
        {edges.map((e) => { const k = e.from + e.to; const n = lanes.get(k) ?? 0; lanes.set(k, n + 1); return <path key={e.id} d={path(e.from, e.to, Math.min(n, 6))} className={`fl ${e.status}${sel === e.id ? " on" : sel ? " off" : ""}`} pathLength={1} />; })}
        {(Object.keys(POS) as Node[]).map((n) => { const [x, y, l] = POS[n]; const used = edges.some((e) => e.from === n || e.to === n); return <g key={n} transform={`translate(${x} ${y})`} className={used ? "fn used" : "fn"}><path d="M-34 -22H20A14 14 0 0 1 34 -8V22H-20A14 14 0 0 1 -34 8Z" transform="scale(1.02)" /><text y="46" textAnchor="middle">{l}</text></g>; })}
      </svg></div>
      {!edges.length ? <div className="state" style={{ paddingBlock: 8 }}><h2>No transactions yet</h2><p className="ash">A line is drawn for each transaction PYRA sends or indexes, coloured by its receipt. Nothing has been sent on this deployment.</p></div> : <ul className="flow-list">{edges.map((e) => (
        <li key={e.id} onMouseEnter={() => set(e.id)} onMouseLeave={() => set(null)} onFocus={() => set(e.id)} onBlur={() => set(null)}>
          <span><strong>{e.label}</strong>{e.who && <span className="ash"> {e.who}</span>}<span className="dim small" style={{ display: "block" }}>{ago(e.at)}{e.error ? `, ${e.error}` : ""}</span></span>
          <span className="flow-r"><Status tone={e.status === "confirmed" ? "ok" : e.status === "failed" ? "bad" : "hot"}>{e.status === "confirmed" ? "Confirmed" : e.status === "failed" ? "Failed" : "Pending"}</Status>{e.hash ? <TxLink hash={e.hash} /> : <span className="dim small">{e.status === "failed" ? "Never sent" : "Not sent yet"}</span>}</span>
        </li>))}</ul>}
    </div>
  );
}
