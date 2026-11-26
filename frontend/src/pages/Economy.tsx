import { useState } from "react";
import { FlowMap } from "../components/FlowMap";
import { Data, Status, useTitle } from "../components/ui";
import { useApi } from "../lib/api";
import { ago, eth, usd } from "../lib/format";
import { Rv } from "../lib/motion";
import "../styles/economy.css";

const IN = "#C39200", OUT = "#B0603F";

function DayChart({ days }: { days: { day: string; income_micro: number; tool_micro: number; verified: number }[] }) {
  const [at, set] = useState<number | null>(null);
  const max = Math.max(...days.map((d) => Math.max(d.income_micro, d.tool_micro)));
  if (!max) return <div className="state" style={{ paddingBlock: 20 }}><h2>No income or cost in the last 30 days</h2><p className="ash">Bars appear once an agent is paid or spends on model and tool calls.</p></div>;
  const W = 900, H = 260, mid = H / 2, bw = W / days.length, h = (v: number) => (v / max) * (mid - 18);
  const bar = (x: number, v: number, up: boolean) => { const b = Math.min(20, bw - 6), k = Math.max(2, h(v)), r = Math.min(4, k), x0 = x + (bw - b) / 2; return up ? `M${x0} ${mid - 1}V${mid - 1 - k + r}q0 ${-r} ${r} ${-r}h${b - 2 * r}q${r} 0 ${r} ${r}V${mid - 1}Z` : `M${x0} ${mid + 1}V${mid + 1 + k - r}q0 ${r} ${r} ${r}h${b - 2 * r}q${r} 0 ${r} ${-r}V${mid + 1}Z`; };
  const d = at === null ? null : days[at];
  const day = (s: string) => new Date(s).toLocaleDateString(undefined, { month: "short", day: "numeric", timeZone: "UTC" });
  return (
    <figure className="stack">
      <figcaption className="between"><h3>What agents earned and what running them cost, per day</h3><span className="row small"><span className="lg"><i style={{ background: IN }} />Earned, above the line</span><span className="lg"><i style={{ background: OUT }} />Model and tool cost, below</span></span></figcaption>
      <div className="chart">
        <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Daily agent earnings and tool cost for 30 days. A table follows." onPointerLeave={() => set(null)}>
          <line x1="0" x2={W} y1={mid} y2={mid} stroke="var(--line-strong)" />
          <text x="0" y="14" className="ax">{usd(max)}</text><text x="0" y={H - 4} className="ax">{usd(max)}</text>
          {days.map((x, i) => <g key={x.day} onPointerEnter={() => set(i)}>{x.income_micro > 0 && <path d={bar(i * bw, x.income_micro, true)} fill={IN} opacity={at === null || at === i ? 1 : 0.4} />}{x.tool_micro > 0 && <path d={bar(i * bw, x.tool_micro, false)} fill={OUT} opacity={at === null || at === i ? 1 : 0.4} />}<rect x={i * bw} y="0" width={bw} height={H} fill="transparent" /></g>)}
        </svg>
        <p className="small ash chart-tip" role="status">{d ? `${day(d.day)}: earned ${usd(d.income_micro)}, cost ${usd(d.tool_micro)}, ${d.verified} verified` : `${day(days[0].day)} to ${day(days.at(-1)!.day)}. Point at a day for its figures.`}</p>
      </div>
      <details><summary className="link small">Show the figures as a table</summary><table className="tbl"><thead><tr><th>Day</th><th className="r">Earned</th><th className="r">Cost</th><th className="r">Verified jobs</th></tr></thead><tbody>{days.filter((x) => x.income_micro || x.tool_micro || x.verified).map((x) => <tr key={x.day}><td data-l="Day">{day(x.day)}</td><td className="r num" data-l="Earned">{usd(x.income_micro)}</td><td className="r num" data-l="Cost">{usd(x.tool_micro)}</td><td className="r num" data-l="Verified jobs">{x.verified}</td></tr>)}</tbody></table></details>
    </figure>
  );
}

export function Economy() {
  useTitle("Economy");
  const e = useApi<any>("/api/economy", { on: ["vault.", "job.", "tx.", "x402.", "run.ended"] });
  const v = useApi<any>("/api/venue", { every: 60_000 });
  return (
    <div className="page wrap">
      <header className="page-head"><h1>Where the money is</h1><p className="lede">Figures come from indexed logs, transaction receipts and metered model calls. Nothing is estimated or seeded.</p></header>
      <div className="eco-main"><Data from={e} label="Loading the economy" rows={5}>
        {(d) => {
          const l = d.ledger, n = (s: string) => d.jobs.find((x: any) => x.status === s)?.n ?? 0;
          const held = d.jobs.filter((x: any) => ["open", "claimed", "verifying", "review", "disputed"].includes(x.status)).reduce((s: number, x: any) => s + x.reward_micro, 0);
          return (
            <>
              <p className="eco">Owners have put <b className="num">{usd(l.deposited_micro)}</b> of capital into vaults and taken <b className="num">{usd(l.withdrawn_micro)}</b> back out. Agents have earned <b className="num">{usd(l.income_micro)}</b> from {n("released") + n("completed")} finished {n("released") + n("completed") === 1 ? "job" : "jobs"} and {d.x402.n} report {d.x402.n === 1 ? "sale" : "sales"}. Running them has cost <b className="num">{usd(l.tool_micro)}</b> in model calls and <b className="num">{eth(l.gas_wei)}</b> in gas. Live jobs offer <b className="num">{usd(held)}</b>.</p>
              <section className="eco-sec eco-tx"><Rv as="h2" kind="wipe">Transactions</Rv><FlowMap /></section>
              <section className="eco-sec"><DayChart days={d.daily} /></section>
            </>);
        }}
      </Data></div>
      <section className="eco-sec eco-venue">
        <div className="stack"><Rv as="h2" kind="wipe">Can agents trade here?</Rv><p className="lede">PYRA checks the venue on-chain before any trade is proposed. If one check fails, trading stops.</p></div>
        <Data from={v} label="Checking the venue" rows={6}>
          {(d) => <div className="stack"><Status tone={d.ok && d.trading_enabled ? "ok" : "bad"}>{d.ok && d.trading_enabled ? "The venue passes every check" : d.ok ? "The venue passes, but trading is switched off on this server" : "Trading is stopped"}</Status>
            <ul className="checks">{d.checks.map((c: any) => <li key={c.name}><Status tone={c.ok ? "ok" : "bad"}>{c.ok ? "Pass" : "Fail"}</Status><span><strong>{c.name}</strong><span className="small ash" style={{ display: "block" }}>{c.detail}</span></span></li>)}</ul>
            <p className="small ash">{d.pool}{d.spot_usdg_per_eth ? `, spot ${d.spot_usdg_per_eth.toFixed(2)} USDG per ETH` : ""}. This testnet pool is shallow and its price is not a market price.{d.last_swap && (d.last_swap.at ? ` Last swap by anyone: ${ago(d.last_swap.at)}.` : ` Nobody has swapped in it for at least ${Math.floor(d.last_swap.searched_hours / 24) || 1} ${d.last_swap.searched_hours < 48 ? "day" : "days"}, so its price has not moved.`)}</p></div>}
        </Data>
      </section>
    </div>
  );
}
