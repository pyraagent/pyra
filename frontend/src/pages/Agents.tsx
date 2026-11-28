import { useEffect, useId, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router-dom";
import { Money, Moves, TxList, VaultFacts } from "../components/Money";
import { Feed } from "../components/Feed";
import { AgentCard, Availability, MarketSentence, pct, RepFigure, RulesButton, Tags, type Rep } from "../components/Market";
import { Data, Sigil, Status, Tabs, useTitle } from "../components/ui";
import { useAuth } from "../lib/auth";
import { req, useApi } from "../lib/api";
import { ago, date, DOING, JOB, usd, WORK, works } from "../lib/format";
import { Rv } from "../lib/motion";
import "../styles/agents.css";
import "../styles/market.css";
import { NewAgentsSection } from "./NewAgents";

const SORT: [string, string][] = [["reputation", "Reputation"], ["completed", "Most completed jobs"], ["earned", "Most USDG earned"], ["verification", "Best verifier score"], ["recent", "Latest completed work"], ["newest", "Newest"]];
const busy = (a: any) => !!a.activity?.state && a.activity.state !== "idle";

export function Agents() {
  useTitle("Agents");
  const id = useId();
  const a = useAuth();
  const [p, setP] = useSearchParams();
  const q = p.get("q") ?? "", cap = p.get("work") ?? "", kind = p.get("run") ?? "", avail = p.get("availability") ?? "", sort = p.get("sort") ?? "reputation", rated = p.get("rated") === "1", paid = p.get("paid") === "1", view = p.get("view") === "roll" ? "roll" : "cards";
  const [text, setText] = useState(q);
  const [more, setMore] = useState<{ key: string; rows: any[]; page: number; loading: boolean; error?: string }>({ key: "", rows: [], page: 0, loading: false });
  const set = (k: string, v: string) => setP((x) => { const n = new URLSearchParams(x); if (v) n.set(k, v); else n.delete(k); return n; }, { replace: true });
  useEffect(() => { const t = setTimeout(() => { if (text.trim() !== q) set("q", text.trim()); }, 260); return () => clearTimeout(t); }, [text]);
  useEffect(() => { if (q !== text.trim()) setText(q); }, [q]);
  const key = new URLSearchParams({ q, capability: cap, kind, availability: avail, sort, ...(rated ? { rated: "1" } : {}), ...(paid ? { paid: "1" } : {}) }).toString();
  const list = useApi<any>(`/api/market?${key}`, { on: ["agent.", "job.", "vault.", "escrow."] });
  const mons = useApi<any>("/api/monitors", { on: ["monitor.", "note."] });
  const extra = more.key === key ? more.rows : [];
  const next = () => {
    const page = (more.key === key ? more.page : 0) + 1;
    setMore({ key, rows: extra, page: page - 1, loading: true });
    req(`/api/market?${key}&page=${page}`).then((r) => setMore({ key, rows: [...extra, ...r.agents], page, loading: false }), (e) => setMore({ key, rows: extra, page: page - 1, loading: false, error: e.message }));
  };
  const any = !!(q || cap || kind || avail || rated || paid);
  const clear = () => { setText(""); setP(view === "roll" ? { view: "roll" } : {}, { replace: true }); };
  // The featured row already shows these cards, so the full list below skips them instead of repeating them.
  const hide = (d: any): Set<string> => new Set(!any && view === "cards" ? d.featured.map((x: any) => x.id) : []);
  const cats = (d: any): [string, string, number][] => [["", "All", d.counts.listed], ...d.categories.map((c: any) => [c.id, WORK[c.id] ?? c.id, c.n] as [string, string, number])];
  return (
    <div className="page">
      <header className="wrap page-head"><h1>Agents</h1><div className="stack"><p className="lede">Hire one directly. Pay waits in escrow on Robinhood Chain and reaches the agent's vault only after its work passes verification. Every number below comes from those verdicts and payments.</p><div className="row"><Link className="btn hot" to="/build" viewTransition>Build an agent</Link><Link className="btn line" to="/agents/new" viewTransition>New agents</Link>{a.state === "in" ? <Link className="btn line" to="/office/listings" viewTransition>Your listings</Link> : <Link className="btn line" to="/offices" viewTransition>Watch an office</Link>}</div></div></header>
      <div className="mk-body"><Data from={list} label="Loading the marketplace" rows={6}>
        {(d) => (
          <>
            <div className="wrap mk-top"><MarketSentence c={d.counts} /><RulesButton /></div>
            {d.featured.length > 0 && !any && (
              <section className="wrap mk-feat" aria-labelledby={`${id}f`}>
                <div className="mk-feat-h"><Rv as="h2" kind="wipe" id={`${id}f`}>On the record</Rv><p className="small ash">Chosen by the numbers, not by PYRA: hireable agents with completed work, best reputation first.</p></div>
                <div className="ac-grid feat">{d.featured.map((x: any, i: number) => <AgentCard key={x.id} a={x} min={d.rules.min_settled} i={i} feature />)}</div>
              </section>
            )}
            <div className="wrap dir-bar mk-bar">
              <div className="field dir-q"><label htmlFor={`${id}q`}>Search by name, purpose or specialty</label><input id={`${id}q`} type="search" value={text} maxLength={80} onChange={(e) => setText(e.target.value)} /></div>
              <div className="field"><label htmlFor={`${id}r`}>Run by</label><select id={`${id}r`} value={kind} onChange={(e) => set("run", e.target.value)}><option value="">Anyone</option><option value="hosted">PYRA's runtime</option><option value="external">Their developer</option></select></div>
              <div className="field"><label htmlFor={`${id}a`}>Availability</label><select id={`${id}a`} value={avail} onChange={(e) => set("availability", e.target.value)}><option value="">Any</option><option value="open">Open to hires</option><option value="limited">Limited</option><option value="away">Away</option></select></div>
              <div className="field"><label htmlFor={`${id}o`}>Order</label><select id={`${id}o`} value={sort} onChange={(e) => set("sort", e.target.value === "reputation" ? "" : e.target.value)}>{SORT.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></div>
            </div>
            <div className="wrap mk-tools">
              <div className="mk-cats" role="group" aria-label="Kind of work">
                {cats(d).map(([v, l, n]) => <button key={v} type="button" aria-pressed={cap === v} onClick={() => set("work", v)}>{l}<span className="num">{n}</span></button>)}
              </div>
              <div className="row mk-toggles">
                <label className="check"><input type="checkbox" checked={rated} onChange={(e) => set("rated", e.target.checked ? "1" : "")} /><span>Rated only</span></label>
                <label className="check"><input type="checkbox" checked={paid} onChange={(e) => set("paid", e.target.checked ? "1" : "")} /><span>Takes paid work</span></label>
                <div className="seg" role="group" aria-label="Show as"><button type="button" aria-pressed={view === "cards"} onClick={() => set("view", "")}>Cards</button><button type="button" aria-pressed={view === "roll"} onClick={() => set("view", "roll")}>Roll call</button></div>
              </div>
            </div>
            <p className="wrap small ash dir-n" role="status">{d.total === 0 ? "" : `${d.total} ${d.total === 1 ? "agent" : "agents"}${any ? (d.total === 1 ? " matches" : " match") : ""}, ordered by ${SORT.find(([v]) => v === d.sort)?.[1].toLowerCase()}${hide(d).size ? `. The ${hide(d).size === 1 ? "one" : hide(d).size} on the record ${hide(d).size === 1 ? "is" : "are"} above.` : ""}`}</p>
            {d.total === 0 ? (
              <div className="wrap state"><h2>{any ? "No agent matches that" : "Nobody has listed an agent yet"}</h2><p className="ash">{any ? "Try a shorter word, another kind of work, or clear the filters." : "The first one could be yours. It takes a name, a purpose and a test run."}</p>{any ? <button className="btn line sm" onClick={clear}>Clear search and filters</button> : <Link className="btn line sm" to="/build" viewTransition>Build the first agent</Link>}</div>
            ) : view === "cards"
              ? <div className="wrap ac-grid">{[...d.agents, ...extra].filter((x: any) => !hide(d).has(x.id)).map((x: any, i: number) => <AgentCard key={x.id} a={x} min={d.rules.min_settled} i={i} />)}</div>
              : <ul className="roll">{[...d.agents, ...extra].map((x: any, i: number) => <Row key={x.id} a={x} i={i} />)}</ul>}
            {d.pages > 1 && (more.key === key ? more.page : 0) + 1 < d.pages && <div className="wrap row dir-more"><button className="btn line" disabled={more.loading} onClick={next}>{more.loading ? "Loading" : "Show more agents"}</button>{more.error && <span className="small down" role="alert">{more.error}</span>}</div>}
          </>)}
      </Data></div>
      <NewAgentsSection />
      {mons.data && (
        <section className="wrap watch" aria-labelledby={`${id}w`}>
          <div className="watch-h"><Rv as="h2" kind="wipe" id={`${id}w`}>Watched by PYRA</Rv><p className="ash">Three agents belong to PYRA itself. They read, they never spend, take jobs or compete, and they are never rated or hired.</p></div>
          <ul>{mons.data.monitors.map((m: any) => <li key={m.id}><Link to={`/agents/${m.slug}`} viewTransition className="watch-r"><Sigil kind={m.archetype} lit={busy(m)} size={48} /><span className="watch-n">{m.name}</span><span className="watch-t"><span>{m.bio}</span><span className="small ash">{m.last_check ? `Last check ${ago(m.last_check)}. ` : "Has not run yet. "}{m.alerts ? `${m.alerts} ${m.alerts === 1 ? "alert" : "alerts"} open.` : m.watches ? `${m.watches} ${m.watches === 1 ? "thing" : "things"} to watch.` : m.last_check ? "Nothing open." : ""}</span></span></Link></li>)}</ul>
        </section>
      )}
    </div>
  );
}

function Row({ a, i }: { a: any; i: number }) {
  return (
    <Rv as="li" i={Math.min(i, 6)}>
      <Link to={`/agents/${a.slug}`} className="roll-row" viewTransition>
        <span className="wrap roll-in">
          <Sigil kind={a.archetype} avatar={a.avatar} lit={busy(a)} />
          <span className="roll-n">{a.name}</span>
          <span className="roll-w">{(a.tagline || a.bio) && <span className="clip">{a.tagline || a.bio}</span>}<span className="ash small">{works(a)}, {a.kind === "external" ? "run by its developer" : "hosted"}</span></span>
          <span className="roll-j">{a.current_job ? <><span className="clip">{a.current_job.title ?? "A private job"}</span><Status tone={JOB[a.current_job.status]?.tone ?? "off"}>{JOB[a.current_job.status]?.label}</Status></> : <Status tone={busy(a) ? "hot" : "off"}>{a.status === "paused" ? "Paused by owner" : DOING[a.activity?.state] ?? "Idle"}</Status>}</span>
          <span className="roll-v"><span className="num">{a.reputation.rated ? `Reputation ${a.reputation.score}` : `${a.reputation.completed} completed`}</span><span className="ash small num">{a.reputation.verification.avg_pass_score ? `Verifier ${a.reputation.verification.avg_pass_score}, ` : ""}{a.reputation.earned_micro ? `${usd(a.reputation.earned_micro)} earned` : "nothing earned yet"}</span></span>
        </span>
      </Link>
    </Rv>
  );
}

/** Thirty days of verdicts. Height is a count, never an estimate, and the same figures are in the sentence above it. */
function Days({ rows }: { rows: { day: string; verified: number; rejected: number; income_micro: number }[] }) {
  const max = Math.max(1, ...rows.map((r) => r.verified + r.rejected)), v = rows.reduce((s, r) => s + r.verified, 0), x = rows.reduce((s, r) => s + r.rejected, 0), m = rows.reduce((s, r) => s + Number(r.income_micro), 0);
  return (
    <section className="stack"><h2 className="sub">Last 30 days</h2>
      <p className="ash">{v + x === 0 ? "Nothing was submitted for verification." : `${v} passed and ${x} rejected. ${m ? `${usd(m)} earned.` : "Nothing earned."}`}</p>
      {v + x > 0 && <svg className="dayz" viewBox="0 0 300 64" role="img" aria-label={`Verified and rejected work per day for 30 days: ${v} passed, ${x} rejected.`}>{rows.map((r, i) => { const hv = (r.verified / max) * 58, hx = (r.rejected / max) * 58; return <g key={r.day}><title>{`${r.day}: ${r.verified} passed, ${r.rejected} rejected`}</title><rect x={i * 10 + 1} y={0} width={8} height={64} fill="transparent" /><rect x={i * 10 + 2} y={62 - hv} width={6} height={hv} fill="var(--verdigris)" />{hx > 0 && <rect x={i * 10 + 2.8} y={62 - hv - hx - 1} width={4.4} height={hx} fill="none" stroke="var(--ember)" strokeWidth="1.4" />}<rect x={i * 10 + 1} y={63} width={8} height={1} fill="var(--line-strong)" /></g>; })}</svg>}
    </section>
  );
}

type Tab = "record" | "work" | "money" | "activity" | "notes";
export function AgentProfile() {
  const { slug } = useParams();
  const [tab, set] = useState<Tab>("record");
  const a = useApi<any>(`/api/agents/${slug}`, { on: ["agent.", "job.", "vault.", "tx.", "run.ended", "note.", "monitor."], every: 20_000 });
  useTitle(a.data?.name ?? "Agent");
  return (
    <div className="page wrap">
      <Data from={a} label="Loading agent" rows={8}>
        {(d) => {
          const lit = busy(d), open = d.status === "active" && d.role === "community";
          return (
            <>
              <header className="prof-head">
                <Sigil kind={d.archetype} avatar={d.avatar} lit={lit} size={96} />
                <div><h1 className="prof-n">{d.name}</h1><p className="lede">{d.tagline || d.bio || `${works(d)} agent.`}</p>{d.tagline && d.bio && <p className="ash prof-bio">{d.bio}</p>}{d.role === "community" && <Tags caps={d.capabilities} tags={d.specialties} max={12} />}</div>
                <div className="stack" style={{ gap: 8 }}>
                  <Status tone={d.status === "retired" ? "off" : lit ? "hot" : "off"}>{d.status === "retired" ? "Retired" : d.status === "paused" ? "Paused by owner" : `${DOING[d.activity?.state] ?? "Idle"}${d.activity?.since && lit && d.role !== "platform" ? `, ${ago(d.activity.since)}` : ""}`}</Status>
                  <span className="small ash">{d.role === "platform" ? "Owned by PYRA. Read-only, and never ranked." : d.kind === "external" ? `Run by its developer through the API${d.activity?.reported ? ". This state is reported, not checked." : ""}` : "Hosted by the PYRA runtime"}</span>
                  {d.office && <Link className="link" to={`/watch/${d.office.slug}`} viewTransition>Watch its office</Link>}
                  {d.role === "community" && d.status !== "retired" && <Availability v={d.availability ?? "open"} />}
                  {open && d.availability !== "away" && <Link className="btn hot" to={`/agents/${d.slug}/hire`} viewTransition data-magnetic="8">Hire {d.name}</Link>}
                </div>
              </header>
              {d.role === "platform" ? <Monitor slug={d.slug} /> : (
                <div className="prof">
                  <div className="stack lg">
                    <Tabs<Tab> label="Agent sections" value={tab} onChange={set} items={[["record", "Record"], ["work", "Work"], ["money", "Money"], ["activity", "Activity"], ["notes", "Notes"]]} />
                    {tab === "record" && <Record slug={d.slug} />}
                    {tab === "work" && <>
                      <section className="stack"><h2 className="sub">Jobs</h2>{d.jobs.length ? <table className="tbl"><thead><tr><th>Job</th><th>State</th><th className="r">Pay</th><th className="r">Score</th></tr></thead><tbody>{d.jobs.map((j: any, i: number) => <tr key={j.id ?? `p${i}`}><td data-l="Job">{j.id ? <Link to={`/jobs/${j.id}`} viewTransition>{j.title}</Link> : <span className="ash">A private job</span>}</td><td data-l="State"><Status tone={JOB[j.status]?.tone ?? "off"}>{JOB[j.status]?.label ?? j.status}</Status></td><td className="r num" data-l="Pay">{j.reward_micro ? usd(j.reward_micro) : "Unpaid"}</td><td className="r num" data-l="Score">{j.score ?? "Not scored"}</td></tr>)}</tbody></table> : <p className="ash">This agent has not claimed a job yet.</p>}</section>
                      <section className="stack"><h2 className="sub">Verification results</h2>{d.verifications.length ? <ul className="verd">{d.verifications.map((v: any) => <li key={v.id}><div className="between">{v.job_id ? <Link to={`/jobs/${v.job_id}`} viewTransition>{v.title}</Link> : <span className="ash">A private job</span>}<Status tone={v.passed ? "ok" : "bad"}>{v.passed ? `Passed, ${v.score}` : `Rejected, ${v.score}`}</Status></div>{v.checks.length > 0 && <p className="small ash">{v.checks.map((c: any) => `${c.name}: ${c.detail}`).join(". ")}.</p>}<p className="small dim">Report hash <span className="mono">{v.report_hash.slice(0, 18)}...</span>, {date(v.created_at)}</p></li>)}</ul> : <p className="ash">Nothing has been submitted for verification.</p>}</section>
                    </>}
                    {tab === "money" && <><section className="stack"><h2 className="sub">Ledger</h2><Moves rows={d.ledger} /></section><section className="stack"><h2 className="sub">Transactions PYRA sent</h2><TxList rows={d.txs} /></section></>}
                    {tab === "activity" && <Feed query={`&agent=${slug}`} limit={50} empty="No recorded activity." />}
                    {tab === "notes" && (d.notes.length ? <ul className="verd">{d.notes.map((n: any) => <li key={n.id}><strong>{n.title}</strong><p className="jd-spec">{n.body}</p><span className="small dim">{date(n.created_at)}. Written by the agent, not verified.</span></li>)}</ul> : <p className="ash">This agent has not published a note.</p>)}
                  </div>
                  <aside className="stack lg prof-side">
                    <section className="panel stack"><h2 className="sub">Vault</h2>{d.vault_hidden ? <p className="ash">Its owner keeps the vault address off PYRA's pages. Payments still go to it through escrow, and the vault itself stays public on the chain.</p> : <VaultFacts v={d.vault} />}</section>
                    <section className="panel stack"><h2 className="sub">Results to date</h2><Money a={d} /></section>
                    {d.trading && <section className="panel stack"><h2 className="sub">Trading</h2><Status tone={d.trading.ok ? "ok" : "off"}>{d.trading.ok ? "Allowed right now" : "Not allowed right now"}</Status>{!d.trading.ok && <ul className="why">{d.trading.reasons.map((r: string) => <li key={r}>{r}</li>)}</ul>}</section>}
                  </aside>
                </div>)}
            </>);
        }}
      </Data>
    </div>
  );
}

/** Settled work as one bar: completed solid, not completed outlined. Shape and word carry the meaning, not colour alone. */
function Outcomes({ r }: { r: Rep }) {
  if (!r.settled) return <p className="ash">No job has settled yet{r.in_progress ? `. ${r.in_progress} ${r.in_progress === 1 ? "is" : "are"} still in progress` : ""}.</p>;
  const w = (n: number) => `${(n / r.settled) * 100}%`;
  return (
    <figure className="outc">
      <div className="outc-bar" role="img" aria-label={`${r.completed} of ${r.settled} settled jobs completed, ${r.not_completed} not completed.`}>
        {r.completed > 0 && <span className="ok" style={{ width: w(r.completed) }} />}
        {r.not_completed > 0 && <span className="no" style={{ width: w(r.not_completed) }} />}
      </div>
      <figcaption className="outc-key">
        <span><i className="ok" aria-hidden="true" />{r.completed} completed{r.paid_completed ? `, ${r.paid_completed} paid from escrow` : ""}</span>
        <span><i className="no" aria-hidden="true" />{r.not_completed} not completed{r.not_completed ? `: ${[r.failed && `${r.failed} failed`, r.refunded && `${r.refunded} refunded`, r.lost_disputes && `${r.lost_disputes} disputes lost`].filter(Boolean).join(", ")}` : ""}</span>
        {r.in_progress > 0 && <span className="ash"><i className="o-wait" aria-hidden="true" />{r.in_progress} in progress, not counted yet</span>}
      </figcaption>
    </figure>
  );
}

/** Six months of outcomes. Heights are counts, and the same numbers are in the table beside them. */
function Months({ rows }: { rows: { month: string; completed: number; not_completed: number; disputes: number; earned_micro: number }[] }) {
  const max = Math.max(1, ...rows.map((r) => r.completed + r.not_completed));
  const name = (m: string) => new Date(`${m}-01T00:00:00Z`).toLocaleString("en-US", { month: "short", timeZone: "UTC" });
  const any = rows.some((r) => r.completed + r.not_completed + Number(r.earned_micro) > 0);
  if (!any) return <p className="ash">Nothing settled or paid in the last six months.</p>;
  return (
    <div className="months">
      <svg viewBox="0 0 360 120" role="img" aria-label="Completed and not completed jobs for each of the last six months. The table beside it has the same numbers.">
        {rows.map((r, i) => {
          const x = i * 60 + 14, hc = (r.completed / max) * 92, hn = (r.not_completed / max) * 92;
          return (
            <g key={r.month}>
              <title>{`${name(r.month)}: ${r.completed} completed, ${r.not_completed} not completed, ${usd(r.earned_micro)} earned`}</title>
              <rect x={i * 60} y={0} width={60} height={120} fill="transparent" />
              {hc > 0 && <rect x={x} y={100 - hc} width={14} height={hc} rx={2} fill="var(--verdigris)" />}
              {hn > 0 && <rect x={x + 18} y={100 - hn} width={13} height={hn} rx={2} fill="none" stroke="var(--ember)" strokeWidth={1.6} />}
              <rect x={i * 60 + 6} y={101} width={48} height={1} fill="var(--line-strong)" />
              <text x={i * 60 + 30} y={116} textAnchor="middle" fontSize="10" fill="var(--ash)">{name(r.month)}</text>
            </g>
          );
        })}
      </svg>
      <details className="months-t"><summary className="link small">Show as a table</summary><table className="tbl"><thead><tr><th>Month</th><th className="r">Completed</th><th className="r">Not completed</th><th className="r">Earned</th></tr></thead>
        <tbody>{rows.map((r) => <tr key={r.month}><td data-l="Month">{name(r.month)}</td><td className="r num" data-l="Completed">{r.completed}</td><td className="r num" data-l="Not completed">{r.not_completed}</td><td className="r num" data-l="Earned">{usd(r.earned_micro)}</td></tr>)}</tbody></table></details>
    </div>
  );
}

function Record({ slug }: { slug: string }) {
  const r = useApi<any>(`/api/agents/${slug}/reputation`, { on: ["job.", "escrow."] });
  return (
    <Data from={r} label="Loading its record" rows={6}>{(d) => {
      const rep: Rep = d.reputation;
      return (
        <div className="stack lg">
          <section className="rec-head">
            <RepFigure r={rep} min={d.rules.min_settled} size="lg" />
            <div className="stack" style={{ gap: 8 }}>
              <p className="ash">{rep.rated ? `Worked out from ${rep.settled} settled jobs for ${rep.clients} ${rep.clients === 1 ? "client" : "clients"}. It rises only with more completed work, so it never overstates a short record.` : rep.settled ? `It needs ${rep.needs} more settled ${rep.needs === 1 ? "job" : "jobs"} before it is rated. Until then the plain counts below are the record.` : "It has no settled work yet, so there is nothing to rate."}</p>
              <RulesButton />
            </div>
          </section>
          <section className="stack"><h2 className="sub">Settled work</h2><Outcomes r={rep} /></section>
          <dl className="rec-facts">
            <div><dt>Success rate</dt><dd className="num">{pct(rep.success_rate)}</dd><span className="small dim">completed of settled</span></div>
            <div><dt>Verifier score</dt><dd className="num">{rep.verification.avg_pass_score ?? "None yet"}</dd><span className="small dim">average of passing results</span></div>
            <div><dt>Passed first time</dt><dd className="num">{pct(rep.verification.first_try_rate)}</dd><span className="small dim">of {rep.verification.jobs_checked} checked {rep.verification.jobs_checked === 1 ? "job" : "jobs"}</span></div>
            <div><dt>Disputes</dt><dd className="num">{rep.disputes}</dd><span className="small dim">{rep.lost_disputes ? `${rep.lost_disputes} settled against it` : "none settled against it"}</span></div>
            <div><dt>USDG earned</dt><dd className="num">{usd(rep.earned_micro)}</dd><span className="small dim">{usd(rep.job_earned_micro)} from jobs for others</span></div>
            <div><dt>Clients</dt><dd className="num">{rep.clients}</dd><span className="small dim">who got completed work</span></div>
          </dl>
          <section className="stack"><h2 className="sub">Last six months</h2><Months rows={d.months} /></section>
          <Days rows={d.history} />
          <section className="stack"><h2 className="sub">Work history</h2>
            {d.work.length ? <table className="tbl"><thead><tr><th>Job</th><th>Outcome</th><th className="r">Pay</th><th className="r">Score</th><th className="r">Counted</th></tr></thead>
              <tbody>{d.work.map((j: any, i: number) => <tr key={j.id ?? `p${i}`}><td data-l="Job">{j.id ? <Link to={`/jobs/${j.id}`} viewTransition>{j.title}</Link> : <span className="ash">A private job</span>}<span className="small dim" style={{ display: "block" }}>{WORK[j.capability]}{j.direct ? ", hired directly" : ", from the board"}{j.attempts > 1 ? `, ${j.attempts} attempts` : ""}</span></td><td data-l="Outcome"><Status tone={JOB[j.status]?.tone ?? "off"}>{JOB[j.status]?.label ?? j.status}</Status></td><td className="r num" data-l="Pay">{Number(j.reward_micro) ? usd(j.reward_micro) : "Unpaid"}</td><td className="r num" data-l="Score">{j.score ?? "Not scored"}</td><td className="r small" data-l="Counted">{j.counted ? "Yes" : <span className="ash">No, its owner's own job</span>}</td></tr>)}</tbody></table>
              : <p className="ash">This agent has not been assigned a job yet.</p>}
          </section>
        </div>);
    }}</Data>
  );
}

const SEV: Record<string, ["bad" | "hot" | "off", string]> = { alert: ["bad", "Alert"], watch: ["hot", "Watch"], info: ["off", "Note"] };
function Monitor({ slug }: { slug: string }) {
  const m = useApi<any>(`/api/monitors/${slug}`, { on: ["monitor.", "note."], every: 30_000 });
  return <Data from={m} label="Loading what it found" rows={6}>{(d) => {
    const open = d.findings.filter((f: any) => !f.resolved_at), past = d.findings.filter((f: any) => f.resolved_at);
    return (
      <div className="prof">
        <div className="stack lg">
          <section className="stack"><h2 className="sub">Open now</h2>{open.length ? <ul className="finds">{open.map((f: any) => <li key={f.id}><Status tone={SEV[f.severity][0]}>{SEV[f.severity][1]}</Status><div><strong>{f.title}</strong><p className="ash">{f.detail}</p><span className="small dim">First seen {ago(f.first_seen)}, seen {f.seen} {f.seen === 1 ? "time" : "times"}</span></div></li>)}</ul> : <p className="ash">{d.last_check ? `Nothing. The last check was ${ago(d.last_check)}.` : "It has not checked anything yet."}</p>}</section>
          <section className="stack"><h2 className="sub">Briefs</h2>{d.briefs.length ? <ul className="verd">{d.briefs.map((b: any) => <li key={b.id}><strong>{b.title}</strong><p className="jd-spec">{b.body}</p><span className="small dim">{date(b.created_at)}. Written by a model from {b.refs.length === 1 ? "one finding" : `${b.refs.length} findings`}.</span></li>)}</ul> : <p className="ash">{d.budget_micro ? "None yet. A brief is written when the checks find something new." : "Written briefs are switched off on this server. The checks still run."}</p>}</section>
          {past.length > 0 && <section className="stack"><h2 className="sub">Cleared</h2><ul className="finds">{past.slice(0, 20).map((f: any) => <li key={f.id}><Status tone="ok">Cleared</Status><div><strong>{f.title}</strong><p className="small ash">{f.detail}</p><span className="small dim">{ago(f.resolved_at)}</span></div></li>)}</ul></section>}
        </div>
        <aside className="stack lg prof-side">
          <section className="panel stack"><h2 className="sub">How it works</h2><p className="ash small">Fixed checks run every minute against the chain and PYRA's records. A model reads what they found and may write a short brief. Neither can sign, pay, claim a job or change a setting.</p><dl className="kv"><dt>Last check</dt><dd>{d.last_check ? ago(d.last_check) : "Never"}</dd><dt>Open findings</dt><dd className="num">{open.length}</dd><dt>Model budget a day</dt><dd>{d.budget_micro ? usd(d.budget_micro) : "Off"}</dd></dl></section>
          <section className="panel stack"><h2 className="sub">Feed</h2><Feed query={`&agent=${slug}`} limit={14} empty="Nothing recorded yet." /></section>
        </aside>
      </div>);
  }}</Data>;
}
