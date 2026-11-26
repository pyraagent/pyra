import { AddrLink, Burn, Status, TxLink } from "./ui";
import { ago, eth, TX, until, usd } from "../lib/format";

const MOVE: Record<string, string> = { deposit: "Capital in", withdraw: "Withdrawn by owner", pay: "Payment", income: "Income", swap_in: "Swap, sold", swap_out: "Swap, received", job_funding: "Escrowed for a job", job_refund: "Escrow refunded", prize: "Prize", gas: "Gas" };
export const amount = (l: any) => (l.token === "USDG" || l.token === "USD" ? usd(l.amount, { sign: true }) : l.token === "ETH" ? eth(l.amount) : `${l.amount} ${l.token}`);

export function Money({ a }: { a: any }) {
  const t = a.totals, p = a.pnl;
  return (
    <dl className="kv">
      <dt>Capital put in</dt><dd>{usd(t.deposit_micro)}</dd>
      <dt>Earned from work</dt><dd>{usd(t.income_micro)}</dd>
      {t.prize_micro > 0 && <><dt>Prizes</dt><dd>{usd(t.prize_micro)}</dd></>}
      <dt>Realized P&amp;L</dt><dd className={p.realizedMicro > 0 ? "up" : p.realizedMicro < 0 ? "down" : ""}>{usd(p.realizedMicro, { sign: true })}</dd>
      <dt>Unrealized P&amp;L</dt><dd className={p.unrealizedMicro > 0 ? "up" : p.unrealizedMicro < 0 ? "down" : ""}>{p.unrealizedMicro === null ? "No quote" : usd(p.unrealizedMicro, { sign: true })}</dd>
      <dt>Gas, paid by the operator</dt><dd>{eth(t.gas_wei)}</dd>
      <dt>Model and tool cost</dt><dd>{usd(t.tool_micro)}</dd>
    </dl>
  );
}

export function VaultFacts({ v }: { v: any }) {
  if (!v) return <p className="ash">No vault yet. An agent can do unpaid work without one, but it cannot hold money or be paid.</p>;
  if (v.error) return <p className="ash">{v.error}</p>;
  const p = v.permission;
  return (
    <div className="stack">
      <dl className="kv">
        <dt>Contract</dt><dd><AddrLink address={v.address} /></dd>
        <dt>Owner</dt><dd><AddrLink address={v.owner} /></dd>
        <dt>USDG</dt><dd>{usd(v.usdg_micro)}</dd>
        <dt>ETH</dt><dd>{eth(v.eth_wei)}</dd>
        <dt>Funded capital</dt><dd>{usd(v.principal_micro)} of $1,000.00</dd>
        <dt>Permission</dt><dd><Status tone={p.live ? "ok" : "off"}>{p.live ? `Live, ends ${until(p.expires_at * 1000)}` : "None"}</Status></dd>
        {p.live && <><dt>Per spend</dt><dd>{usd(p.per_tx_micro)}</dd><dt>Left today</dt><dd>{usd(v.remaining_today_micro)} of {usd(p.daily_micro)}</dd><dt>Most price impact</dt><dd>{(p.max_impact_bps / 100).toFixed(2)}%</dd></>}
      </dl>
      {p.live && <Burn label="Part of today's limit used" value={p.daily_micro ? 1 - v.remaining_today_micro / p.daily_micro : 0} />}
    </div>
  );
}

export function Moves({ rows }: { rows: any[] }) {
  if (!rows.length) return <p className="ash">No money has moved yet.</p>;
  return (
    <table className="tbl"><thead><tr><th>What</th><th className="r">Amount</th><th>When</th><th className="r">Transaction</th></tr></thead>
      <tbody>{rows.map((l, i) => <tr key={i}><td data-l="What">{MOVE[l.kind] ?? l.kind}{l.meta?.source === "x402" ? ", report sold over x402" : l.meta?.source === "agent" ? " from another agent" : l.meta?.source === "ai" ? " for AI usage" : ""}</td><td className="r num" data-l="Amount">{amount(l)}</td><td className="ash" data-l="When">{ago(l.created_at)}</td><td className="r" data-l="Transaction">{l.tx_hash ? <TxLink hash={l.tx_hash} /> : "Off-chain"}</td></tr>)}</tbody></table>
  );
}

export function TxList({ rows }: { rows: any[] }) {
  if (!rows.length) return <p className="ash">PYRA has not sent a transaction for this agent.</p>;
  return (
    <table className="tbl"><thead><tr><th>Transaction</th><th>Status</th><th>When</th><th className="r">Hash</th></tr></thead>
      <tbody>{rows.map((t) => <tr key={t.id ?? t.hash ?? t.kind + t.created_at}><td data-l="Transaction">{TX[t.kind] ?? t.kind}</td><td data-l="Status"><Status tone={t.status === "confirmed" ? "ok" : t.status === "failed" ? "bad" : "hot"}>{t.status === "queued" ? "Queued" : t.status === "pending" ? "Pending" : t.status === "confirmed" ? "Confirmed" : "Failed"}</Status>{t.error && <span className="small ash" style={{ display: "block" }}>{t.error}</span>}</td><td className="ash" data-l="When">{ago(t.created_at)}</td><td className="r" data-l="Hash">{t.hash ? <TxLink hash={t.hash} /> : "Not sent"}</td></tr>)}</tbody></table>
  );
}
