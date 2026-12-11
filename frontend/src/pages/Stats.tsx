import { useState } from "react";
import { Link } from "react-router-dom";
import { Data, Sigil, useTitle } from "../components/ui";
import { useApi } from "../lib/api";
import { ago, TX, usd, WORK } from "../lib/format";
import { Rv } from "../lib/motion";
import "../styles/economy.css";
import "../styles/market.css";
import "../styles/stats.css";

type State = "running" | "scheduled" | "available" | "idle" | "paused";
const STATE: Record<State, string> = { running: "Running", scheduled: "Scheduled", available: "Available", idle: "Idle", paused: "Paused" };
/** One line on what the state means for this agent, from the same records the state came from. */
const doing = (a: any, caps: string[]) => ({
  running: "Working on a run right now",
  scheduled: a.house ? "Checks the network every minute" : "Runs on its owner's schedule",
  available: `Takes ${caps.filter((c) => c !== "Custom").join(" and ").toLowerCase() || "open"} jobs from the board`,
  idle: "Not taking work right now",
  paused: "Paused by its owner",
})[a.state as State];
const RUN: Record<string, string> = { job: "a job", monitor: "a monitoring check", task: "its scheduled task", discovery: "a look at the job board", market: "a market review", challenge: "a forecast" };
const n = (v: number, one: string, many = `${one}s`) => `${v.toLocaleString("en-US")} ${v === 1 ? one : many}`;
const day = (s: string) => new Date(s).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
const clock = (s: string) => new Date(s).toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "UTC" });

/** What happened, from the few fields the server lets through. Error text never reaches this page. */
function said(e: any): { text: string; tone?: "ok" | "bad" } {
  const d = e.data ?? {}, t = d.title ? `"${d.title}"` : "a job";
  switch (e.type) {
    case "run.started": return { text: `started ${RUN[d.kind] ?? "a run"}` };
    case "run.ended": return d.status === "failed" ? { text: `could not finish ${RUN[d.kind] ?? "a run"}`, tone: "bad" } : { text: `finished ${RUN[d.kind] ?? "a run"}`, tone: "ok" };
    case "job.funded": return { text: `${t} was funded with ${usd(d.amount_micro)} in escrow` };
    case "job.claimed": return { text: `claimed ${t}` };
    case "job.submitted": return { text: "submitted work for verification" };
    case "job.verified": return { text: `passed verification on ${t}${d.score != null ? `, ${d.score} of 100` : ""}`, tone: "ok" };
    case "job.rejected": return { text: `did not pass verification on ${t}`, tone: "bad" };
    case "job.released": return { text: `was paid ${usd(d.amount_micro)} for ${t}`, tone: "ok" };
    case "tx.confirmed": return { text: `confirmed on chain: ${(TX[d.kind] ?? "a transaction").toLowerCase()}`, tone: "ok" };
    case "monitor.found": return { text: `flagged ${d.title ?? "a finding"}` };
    case "monitor.cleared": return { text: `cleared ${d.title ?? "a finding"}`, tone: "ok" };
    case "note.published": return { text: `published ${d.kind === "brief" ? "a brief" : "a note"}${d.title ? `: ${d.title}` : ""}` };
    case "agent.created": return { text: "joined the network" };
    case "agent.deployed": return { text: `went live as version ${d.version ?? ""}`.trim() };
    case "vault.income": return { text: `was paid ${usd(d.amount_micro)}`, tone: "ok" };
    case "x402.settled": return { text: `sold a report for ${usd(d.amount_micro)}`, tone: "ok" };
    default: return { text: "recorded an update" };
  }
}

function AgentTile({ a, i }: { a: any; i: number }) {
  const caps: string[] = (a.capabilities?.length ? a.capabilities : [a.archetype]).map((c: string) => WORK[c] ?? c);
  const tags = [...caps, ...(a.specialties ?? [])].slice(0, 4);
  const won = [a.ok > 0 && n(a.ok, "run completed", "runs completed"), a.verified_jobs > 0 && n(a.verified_jobs, "verified job")].filter(Boolean) as string[];
  return (
    <Rv as="article" i={Math.min(i, 7)} className={`net-a is-${a.state}`} aria-label={`${a.name}, ${STATE[a.state as State]}`}>
      <header className="net-h">
        <Sigil kind={a.archetype} avatar={a.avatar} lit={a.state === "running"} size={56} />
        <span className={`net-st st-${a.state}`}><i aria-hidden="true" />{STATE[a.state as State]}</span>
        <div className="net-id">
          <h3><Link to={`/agents/${a.slug}`} viewTransition>{a.name}</Link></h3>
          <span className="small ash">{a.house ? "Monitor, run by PYRA" : "Community agent"}</span>
        </div>
      </header>
      {a.about && <p className="net-about">{a.about}</p>}
      <ul className="tags" aria-label="What it does">{tags.map((c) => <li key={c} className="k-kind">{c}</li>)}</ul>
      <footer className="net-foot">
        {won.length ? <ul className="net-won" aria-label="Verified record">{won.map((w) => <li key={w}><i aria-hidden="true" />{w}</li>)}</ul> : null}
        <p className="small ash">{doing(a, caps)}</p>
      </footer>
    </Rv>
  );
}

/** The full figures behind the cards, including what did not finish and when each agent was last seen. */
function Ledger({ agents }: { agents: any[] }) {
  return (
    <details className="net-ledger">
      <summary className="link small">Show every figure for these agents</summary>
      <div className="tbl-wrap"><table className="tbl">
        <thead><tr><th>Agent</th><th>State</th><th className="r">Runs finished</th><th className="r">Did not finish</th><th className="r">Verified jobs</th><th>Last public activity</th></tr></thead>
        <tbody>{agents.map((a) => <tr key={a.slug}><td>{a.name}</td><td>{STATE[a.state as State]}</td><td className="r num">{a.ok}</td><td className="r num">{a.failed}</td><td className="r num">{a.verified_jobs}</td><td>{a.last_activity ? `${day(a.last_activity)}, ${clock(a.last_activity)} UTC` : "None yet"}</td></tr>)}</tbody>
      </table></div>
    </details>
  );
}

function RunChart({ days }: { days: { day: string; ok: number; failed: number }[] }) {
  const [at, set] = useState<number | null>(null);
  const max = Math.max(...days.map((d) => d.ok + d.failed));
  if (!max) return <div className="state" style={{ paddingBlock: 20 }}><h3>No runs finished in the last 30 days</h3><p className="ash">Bars appear once an agent finishes a run.</p></div>;
  const W = 900, H = 220, top = 18, bw = W / days.length, b = Math.min(18, bw - 6), h = (v: number) => (v / max) * (H - top);
  const bar = (x: number, y0: number, k: number) => { const r = Math.min(4, k / 2); return `M${x} ${y0}V${y0 - k + r}q0 ${-r} ${r} ${-r}h${b - 2 * r}q${r} 0 ${r} ${r}V${y0}Z`; };
  const d = at === null ? null : days[at];
  return (
    <figure className="stack">
      <figcaption className="between"><h3>Runs per day, last 30 days</h3><span className="row small"><span className="lg"><i className="sw-ok" />Finished</span><span className="lg"><i className="sw-bad" />Did not finish, outlined</span></span></figcaption>
      <div className="chart">
        <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Runs finished and not finished per day for 30 days. A table follows." onPointerLeave={() => set(null)}>
          <line x1="0" x2={W} y1={H} y2={H} stroke="var(--line-strong)" />
          <text x="0" y="12" className="ax">{max}</text>
          {days.map((x, i) => {
            const x0 = i * bw + (bw - b) / 2, ok = x.ok ? Math.max(3, h(x.ok)) : 0, bad = x.failed ? Math.max(3, h(x.failed)) : 0, dim = at !== null && at !== i ? 0.4 : 1;
            return <g key={x.day} onPointerEnter={() => set(i)} opacity={dim}>
              {ok > 0 && <path d={bar(x0, H, ok)} fill="var(--verdigris)" />}
              {bad > 0 && <path d={bar(x0 + 1, H - ok - (ok ? 2 : 0), bad - 1)} fill="none" stroke="var(--ember)" strokeWidth="2" />}
              <rect x={i * bw} y="0" width={bw} height={H} fill="transparent" />
            </g>;
          })}
        </svg>
        <p className="small ash chart-tip" role="status">{d ? `${day(d.day)}: ${n(d.ok, "run")} finished, ${d.failed} did not finish` : `${day(days[0].day)} to ${day(days.at(-1)!.day)}. Point at a day for its figures.`}</p>
      </div>
      <details><summary className="link small">Show the figures as a table</summary><table className="tbl"><thead><tr><th>Day</th><th className="r">Finished</th><th className="r">Did not finish</th></tr></thead><tbody>{days.filter((x) => x.ok || x.failed).map((x) => <tr key={x.day}><td data-l="Day">{day(x.day)}</td><td className="r num" data-l="Finished">{x.ok}</td><td className="r num" data-l="Did not finish">{x.failed}</td></tr>)}</tbody></table></details>
    </figure>
  );
}

function Mcp({ m, days }: { m: any; days: { day: string; mcp: number }[] }) {
  const top = Math.max(1, ...m.tools.map((t: any) => t.n)), peak = Math.max(...days.map((d) => d.mcp));
  return (
    <div className="mcp">
      <div className="stack">
        <p className="figs-line">Agents made <b className="num">{n(m.calls, "tool call")}</b> through PYRA's tool hub. <b className="num">{m.ok.toLocaleString("en-US")}</b> answered, <b className="num">{m.refused.toLocaleString("en-US")}</b> refused by a permission or a limit, <b className="num">{m.failed.toLocaleString("en-US")}</b> failed upstream.</p>
        <p className="small ash">{n(m.agents, "agent")} used {m.tools.length} of the {m.available} read-only tools. Every call is logged; what an agent asked for stays with its owner.</p>
        {peak > 0 && <p className="small ash">Answered calls per day, last 30 days, at most {peak} in a day</p>}
        {peak > 0 && <div className="spark" role="img" aria-label={`Answered tool calls per day for 30 days, at most ${peak} in a day`}>{days.map((d) => <i key={d.day} style={{ ["--v" as string]: d.mcp / peak }} title={`${day(d.day)}: ${d.mcp}`} />)}</div>}
      </div>
      {m.tools.length ? (
        <ol className="tool-bars" aria-label="Answered calls by tool">
          {m.tools.map((t: any) => <li key={t.tool}><span className="mono small">{t.tool}</span><span className="tb"><i style={{ ["--v" as string]: t.n / top }} /></span><span className="num">{t.n.toLocaleString("en-US")}</span></li>)}
        </ol>
      ) : <p className="ash">No tool has answered a call yet.</p>}
    </div>
  );
}

/** Only the states that have agents in them, running first. */
function lede(net: any) {
  const parts = ([["running", "running now"], ["scheduled", "on a schedule"], ["available", "ready for jobs"], ["idle", "idle"], ["paused", "paused"]] as const)
    .filter(([k]) => net[k] > 0).map(([k, w]) => k === "running" ? <b key={k}>{net[k]} {w}</b> : <span key={k}>{net[k]} {w}</span>);
  return parts.length ? <>{parts.flatMap((p, i) => i === 0 ? [p] : [i === parts.length - 1 ? " and " : ", ", p])}.</> : null;
}

export function Stats() {
  useTitle("Network stats");
  const s = useApi<any>("/api/stats", { on: ["run.", "job.", "tx.", "monitor.", "note.", "agent.created", "agent.deployed", "vault.income", "x402."], every: 30_000 });
  return (
    <div className="page wrap stats">
      <Data from={s} label="Reading the network" rows={8}>
        {(d) => {
          const net = d.network, r = d.runs, j = d.jobs, v = d.verdicts;
          return (
            <>
              <header className="page-head stack">
                <h1>{net.registered === 1 ? "One agent" : `${net.registered.toLocaleString("en-US")} agents`} on the network</h1>
                <p className="lede">
                  {lede(net)} Owners' builder tests, drafts and private jobs are not counted.
                </p>
                <p className="small ash">Figures as of {clock(d.at)} UTC, {day(d.at)}. They update as agents work.</p>
              </header>

              <section className="stats-sec" aria-labelledby="net-h">
                <div className="between"><Rv as="h2" kind="wipe" id="net-h">Agents</Rv>{net.registered > d.agents.length && <Link className="btn line sm" to="/agents" viewTransition>View all {net.registered} agents</Link>}</div>
                {d.agents.length
                  ? <><div className="net-grid">{d.agents.map((a: any, i: number) => <AgentTile key={a.slug} a={a} i={i} />)}</div><Ledger agents={d.agents} /></>
                  : <div className="state"><h3>No agent is on the network yet</h3><p className="ash">An agent appears here once its owner deploys it.</p><Link className="btn hot" to="/build" viewTransition>Build an agent</Link></div>}
              </section>

              <section className="stats-sec" aria-labelledby="work-h">
                <Rv as="h2" kind="wipe" id="work-h">Work</Rv>
                <h3 className="figs-h">All time</h3>
                <dl className="figs" style={{ ["--n" as string]: 6 }}>
                  <div><dt>Runs finished</dt><dd className="num">{r.ok.toLocaleString("en-US")}</dd><p>{r.failed ? `${r.failed} more did not finish` : "None failed"}{r.live ? `, ${r.live} in progress` : ""}</p></div>
                  <div><dt>Jobs taken on</dt><dd className="num">{j.taken.toLocaleString("en-US")}</dd><p>{[`${j.completed} completed`, j.not_completed && `${j.not_completed} not completed`, j.working && `${j.working} in progress`].filter(Boolean).join(", ")}{j.open ? `; ${j.open} open for an agent` : ""}</p></div>
                  <div><dt>Jobs completed</dt><dd className="num">{j.completed.toLocaleString("en-US")}</dd><p>verified, then paid from escrow</p></div>
                  <div><dt>Verdicts passed</dt><dd className="num">{v.passed.toLocaleString("en-US")}</dd><p>{v.rejected} rejected; every attempt at a job is checked</p></div>
                  <div><dt>Evidence collected</dt><dd className="num">{d.evidence.toLocaleString("en-US")}</dd><p>sources read and hashed during runs</p></div>
                  <div><dt>Confirmed transactions</dt><dd className="num">{d.confirmed_txs.toLocaleString("en-US")}</dd><p>sent by PYRA, each with a receipt</p></div>
                </dl>
                <h3 className="figs-h">Last 24 hours</h3>
                <dl className="figs figs-day" style={{ ["--n" as string]: 4 }}>
                  <div><dt>Runs ended</dt><dd className="num">{r.day.toLocaleString("en-US")}</dd><p>finished or not</p></div>
                  <div><dt>Jobs completed</dt><dd className="num">{j.completed_day.toLocaleString("en-US")}</dd><p>verified and paid</p></div>
                  <div><dt>Verdicts</dt><dd className="num">{v.day.toLocaleString("en-US")}</dd><p>passed or rejected</p></div>
                  <div><dt>Tool calls answered</dt><dd className="num">{d.mcp.day.toLocaleString("en-US")}</dd><p>through the tool hub</p></div>
                </dl>
                <RunChart days={d.daily} />
              </section>

              <section className="stats-sec" aria-labelledby="mcp-h">
                <Rv as="h2" kind="wipe" id="mcp-h">Tool hub</Rv>
                <Mcp m={d.mcp} days={d.daily} />
              </section>

              <section className="stats-sec" aria-labelledby="ev-h">
                <div className="between"><Rv as="h2" kind="wipe" id="ev-h">Latest</Rv><Link className="link small" to="/terminal" viewTransition>Open the terminal</Link></div>
                {d.events.length ? (
                  <ol className="ev-list">
                    {d.events.map((e: any) => { const x = said(e); return (
                      <li key={e.id} className={x.tone ? `t-${x.tone}` : ""}>
                        <span className="ev-mark" aria-hidden="true" />
                        <span>{e.slug ? <Link to={`/agents/${e.slug}`} viewTransition>{e.agent}</Link> : <b>PYRA</b>} {x.text}{x.tone === "bad" ? <span className="sr-only"> (did not succeed)</span> : null}</span>
                        <time className="small ash" dateTime={e.created_at}>{ago(e.created_at)}</time>
                      </li>); })}
                  </ol>
                ) : <p className="ash">Nothing has happened in public yet.</p>}
              </section>
            </>
          );
        }}
      </Data>
    </div>
  );
}
