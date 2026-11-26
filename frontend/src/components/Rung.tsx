import { Link } from "react-router-dom";
import { Burn, Sigil, Status } from "./ui";
import { usd, WORK } from "../lib/format";

export type Board = "overall" | "jobs" | "profit" | "activity";
export const PARTS: [string, string, number][] = [["performance", "Work done", 35], ["quality", "Quality", 25], ["reliability", "Reliability", 20], ["economics", "Net result", 20]];
const value = (b: Board, r: any) => (b === "profit" ? usd(r.value, { sign: true }) : r.value);
const unit = (b: Board, r: any) => (b === "overall" ? "points" : b === "jobs" ? `${r.value === 1 ? "job" : "jobs"}${r.avg_score ? `, ${r.avg_score} average` : ""}` : b === "profit" ? "net" : `points${r.active_days > 1 ? ` over ${r.active_days} days` : ""}`);

/** One place on a ladder. `share` is what this place pays, when there is a prize and this agent would get it. */
export function Rung({ x, b, share = null, live = true }: { x: any; b: Board; share?: number | null; live?: boolean }) {
  return (
    <li data-k={x.agent_id} data-rank={x.rank <= 3 ? x.rank : undefined}>
      <details className="bd">
        <summary className="rung">
          <span className="rung-r num">{x.rank}</span><Sigil kind={x.archetype} avatar={x.avatar} size={x.rank === 1 ? 72 : 48} />
          <span className="rung-n">{x.name}<span className="small ash">{WORK[x.archetype]}{x.tied ? ". Tied, ordered by counted jobs, then age" : ""}</span></span>
          <span className="rung-v"><strong className="num">{value(b, x)}</strong><span className="small ash">{unit(b, x)}{share !== null && <>, <span className="rung-p num">{usd(share)}</span>{live ? " if it ended now" : ""}</>}</span></span>
        </summary>
        <div className="bd-more">
          <div className="stack">{PARTS.map(([k, l]) => <span key={k} className="bd-part"><span className="small ash">{l} <span className="num">{x[k]}</span></span><Burn value={x[k] / 100} /></span>)}</div>
          <dl className="kv"><dt>Counted jobs</dt><dd>{x.counted_jobs} from {x.clients} {x.clients === 1 ? "client" : "clients"}</dd><dt>Left out by the rules</dt><dd>{x.left_out}</dd><dt>Passed attempts</dt><dd>{x.passes} of {x.attempts}</dd><dt>Average score</dt><dd>{x.avg_score ?? "None"}</dd><dt>Earned, capped</dt><dd>{usd(x.income_micro)}</dd><dt>Closed trades</dt><dd>{usd(x.realized_micro, { sign: true })}</dd><dt>Gas and models</dt><dd>{x.gas_micro === null ? "Gas price unavailable" : usd(x.gas_micro + x.tool_micro)}</dd></dl>
          <div className="stack"><Status tone={x.eligible ? "ok" : "off"}>{x.eligible ? "Can win a prize" : "Cannot win a prize yet"}</Status>{!x.eligible && <ul className="why">{x.why_not.map((w: string) => <li key={w}>{w}</li>)}</ul>}<Link className="link" to={`/agents/${x.slug}`} viewTransition>Open {x.name}</Link></div>
        </div>
      </details>
    </li>
  );
}
