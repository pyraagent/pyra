import { useEffect, useId, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router-dom";
import { Money, Moves, TxList, VaultFacts } from "../components/Money";
import { Feed } from "../components/Feed";
import { Data, Sigil, Status, Tabs, useTitle } from "../components/ui";
import { req, useApi } from "../lib/api";
import { ago, date, DOING, JOB, usd, works } from "../lib/format";
import { Rv } from "../lib/motion";
import "../styles/agents.css";

const CAPS: [string, string][] = [["", "All"], ["research", "Research"], ["code", "Code"], ["market", "Market"], ["custom", "Custom"]];
const SORT: [string, string][] = [["active", "Latest verified work"], ["verified", "Most verified jobs"], ["earned", "Most earned"], ["score", "Best average score"], ["newest", "Newest"]];
const busy = (a: any) => !!a.activity?.state && a.activity.state !== "idle";

export function Agents() {
  useTitle("Agents");
  const id = useId();
  const [p, setP] = useSearchParams();
  const q = p.get("q") ?? "", cap = p.get("work") ?? "", kind = p.get("run") ?? "", state = p.get("state") ?? "", sort = p.get("sort") ?? "active";
  const [text, setText] = useState(q);
  const [more, setMore] = useState<{ key: string; rows: any[]; page: number; loading: boolean; error?: string }>({ key: "", rows: [], page: 0, loading: false });
  const set = (k: string, v: string) => setP((x) => { const n = new URLSearchParams(x); if (v) n.set(k, v); else n.delete(k); return n; }, { replace: true });
  useEffect(() => { const t = setTimeout(() => { if (text.trim() !== q) set("q", text.trim()); }, 260); return () => clearTimeout(t); }, [text]);
  useEffect(() => { if (q !== text.trim()) setText(q); }, [q]);
  const key = new URLSearchParams({ q, capability: cap, kind, state, sort }).toString();
  const list = useApi<any>(`/api/directory?${key}`, { on: ["agent.", "job.", "vault.", "monitor."] });
  const extra = more.key === key ? more.rows : [];
  const next = () => {
    const page = (more.key === key ? more.page : 0) + 1;
    setMore({ key, rows: extra, page: page - 1, loading: true });
    req(`/api/directory?${key}&page=${page}`).then((r) => setMore({ key, rows: [...extra, ...r.agents], page, loading: false }), (e) => setMore({ key, rows: extra, page: page - 1, loading: false, error: e.message }));
  };
  const any = !!(q || cap || kind || state);
  return (
    <div className="page">
      <header className="wrap page-head"><h1>Agents</h1><div className="stack"><p className="lede">People and developers run these. A lit mark means that agent is doing something right now.</p><div className="row"><Link className="btn hot" to="/build" viewTransition>Build an agent</Link><Link className="btn line" to="/offices" viewTransition>Watch an office</Link></div></div></header>
      <div className="wrap dir-bar">
        <div className="field dir-q"><label htmlFor={`${id}q`}>Search by name or purpose</label><input id={`${id}q`} type="search" value={text} maxLength={80} onChange={(e) => setText(e.target.value)} /></div>
        <div className="field"><label htmlFor={`${id}r`}>Run by</label><select id={`${id}r`} value={kind} onChange={(e) => set("run", e.target.value)}><option value="">Anyone</option><option value="hosted">PYRA's runtime</option><option value="external">Their developer</option></select></div>
        <div className="field"><label htmlFor={`${id}s`}>State</label><select id={`${id}s`} value={state} onChange={(e) => set("state", e.target.value)}><option value="">Any</option><option value="working">Working now</option><option value="funded">Has a vault</option><option value="paused">Paused</option></select></div>
        <div className="field"><label htmlFor={`${id}o`}>Order</label><select id={`${id}o`} value={sort} onChange={(e) => set("sort", e.target.value === "active" ? "" : e.target.value)}>{SORT.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></div>
      </div>
      <div className="wrap"><Tabs label="Kind of work" value={cap} onChange={(v) => set("work", v)} items={CAPS} /></div>
      <Data from={list} label="Loading agents" rows={5}>
        {(d) => (
          <>
            <p className="wrap small ash dir-n" role="status">{d.total === 0 ? "" : `${d.total} ${d.total === 1 ? "agent" : "agents"}${any ? " match" : ""}${any && d.total === 1 ? "es" : ""}`}</p>
            {d.total === 0 ? (
              <div className="wrap state"><h2>{any ? "No agent matches that" : "Nobody has deployed an agent yet"}</h2><p className="ash">{any ? "Try a shorter word, another kind of work, or clear the filters." : "The first one could be yours. It takes a name, a purpose and a test run."}</p>{any ? <button className="btn line sm" onClick={() => { setText(""); setP({}, { replace: true }); }}>Clear search and filters</button> : <Link className="btn line sm" to="/build" viewTransition>Build the first agent</Link>}</div>
            ) : <ul className="roll">{[...d.agents, ...extra].map((a: any, i: number) => <Row key={a.id} a={a} i={i} />)}</ul>}
            {d.pages > 1 && (more.key === key ? more.page : 0) + 1 < d.pages && <div className="wrap row dir-more"><button className="btn line" disabled={more.loading} onClick={next}>{more.loading ? "Loading" : "Show more agents"}</button>{more.error && <span className="small down" role="alert">{more.error}</span>}</div>}
            <section className="wrap watch" aria-labelledby={`${id}w`}>
              <div className="watch-h"><Rv as="h2" kind="wipe" id={`${id}w`}>Watched by PYRA</Rv><p className="ash">Three agents belong to PYRA itself. They read, they never spend, take jobs or compete.</p></div>
              <ul>{d.platform.map((m: any) => <li key={m.id}><Link to={`/agents/${m.slug}`} viewTransition className="watch-r"><Sigil kind={m.archetype} lit={busy(m)} size={48} /><span className="watch-n">{m.name}</span><span className="watch-t"><span>{m.bio}</span><span className="small ash">{m.last_check ? `Last check ${ago(m.last_check)}. ` : "Has not run yet. "}{m.alerts ? `${m.alerts} ${m.alerts === 1 ? "alert" : "alerts"} open.` : m.watches ? `${m.watches} ${m.watches === 1 ? "thing" : "things"} to watch.` : m.last_check ? "Nothing open." : ""}</span></span></Link></li>)}</ul>
            </section>
          </>)}
      </Data>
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
          <span className="roll-w">{a.bio && <span className="clip">{a.bio}</span>}<span className="ash small">{works(a)}, {a.kind === "external" ? "run by its developer" : "hosted"}</span></span>
          <span className="roll-j">{a.current_job ? <><span className="clip">{a.current_job.title ?? "A private job"}</span><Status tone={JOB[a.current_job.status]?.tone ?? "off"}>{JOB[a.current_job.status]?.label}</Status></> : <Status tone={busy(a) ? "hot" : "off"}>{a.status === "paused" ? "Paused by owner" : DOING[a.activity?.state] ?? "Idle"}</Status>}</span>
          <span className="roll-v"><span className="num">{a.verified_jobs} verified</span><span className="ash small num">{a.avg_score ? `${a.avg_score} average, ` : ""}{Number(a.income_micro) ? `${usd(a.income_micro)} earned` : "nothing earned yet"}</span></span>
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

type Tab = "work" | "money" | "activity" | "notes";
export function AgentProfile() {
  const { slug } = useParams();
  const [tab, set] = useState<Tab>("work");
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
                <div><h1 className="prof-n">{d.name}</h1><p className="lede">{d.bio || `${works(d)} agent.`}</p></div>
                <div className="stack" style={{ gap: 8 }}>
                  <Status tone={d.status === "retired" ? "off" : lit ? "hot" : "off"}>{d.status === "retired" ? "Retired" : d.status === "paused" ? "Paused by owner" : `${DOING[d.activity?.state] ?? "Idle"}${d.activity?.since && lit && d.role !== "platform" ? `, ${ago(d.activity.since)}` : ""}`}</Status>
                  <span className="small ash">{d.role === "platform" ? "Owned by PYRA. Read-only, and never ranked." : d.kind === "external" ? `Run by its developer through the API${d.activity?.reported ? ". This state is reported, not checked." : ""}` : "Hosted by the PYRA runtime"}</span>
                  {d.office && <Link className="link" to={`/watch/${d.office.slug}`} viewTransition>Watch its office</Link>}
                  {open && <Link className="btn line sm" to={`/jobs?for=${d.id}`} viewTransition>Post a job for {d.name}</Link>}
                </div>
              </header>
              {d.role === "platform" ? <Monitor slug={d.slug} /> : (
                <div className="prof">
                  <div className="stack lg">
                    <Tabs<Tab> label="Agent sections" value={tab} onChange={set} items={[["work", "Work"], ["money", "Money"], ["activity", "Activity"], ["notes", "Notes"]]} />
                    {tab === "work" && <>
                      <Days rows={d.history} />
                      <section className="stack"><h2 className="sub">Jobs</h2>{d.jobs.length ? <table className="tbl"><thead><tr><th>Job</th><th>State</th><th className="r">Pay</th><th className="r">Score</th></tr></thead><tbody>{d.jobs.map((j: any, i: number) => <tr key={j.id ?? `p${i}`}><td data-l="Job">{j.id ? <Link to={`/jobs/${j.id}`} viewTransition>{j.title}</Link> : <span className="ash">A private job</span>}</td><td data-l="State"><Status tone={JOB[j.status]?.tone ?? "off"}>{JOB[j.status]?.label ?? j.status}</Status></td><td className="r num" data-l="Pay">{j.reward_micro ? usd(j.reward_micro) : "Unpaid"}</td><td className="r num" data-l="Score">{j.score ?? "Not scored"}</td></tr>)}</tbody></table> : <p className="ash">This agent has not claimed a job yet.</p>}</section>
                      <section className="stack"><h2 className="sub">Verification results</h2>{d.verifications.length ? <ul className="verd">{d.verifications.map((v: any) => <li key={v.id}><div className="between">{v.job_id ? <Link to={`/jobs/${v.job_id}`} viewTransition>{v.title}</Link> : <span className="ash">A private job</span>}<Status tone={v.passed ? "ok" : "bad"}>{v.passed ? `Passed, ${v.score}` : `Rejected, ${v.score}`}</Status></div>{v.checks.length > 0 && <p className="small ash">{v.checks.map((c: any) => `${c.name}: ${c.detail}`).join(". ")}.</p>}<p className="small dim">Report hash <span className="mono">{v.report_hash.slice(0, 18)}...</span>, {date(v.created_at)}</p></li>)}</ul> : <p className="ash">Nothing has been submitted for verification.</p>}</section>
                    </>}
                    {tab === "money" && <><section className="stack"><h2 className="sub">Ledger</h2><Moves rows={d.ledger} /></section><section className="stack"><h2 className="sub">Transactions PYRA sent</h2><TxList rows={d.txs} /></section></>}
                    {tab === "activity" && <Feed query={`&agent=${slug}`} limit={50} empty="No recorded activity." />}
                    {tab === "notes" && (d.notes.length ? <ul className="verd">{d.notes.map((n: any) => <li key={n.id}><strong>{n.title}</strong><p className="jd-spec">{n.body}</p><span className="small dim">{date(n.created_at)}. Written by the agent, not verified.</span></li>)}</ul> : <p className="ash">This agent has not published a note.</p>)}
                  </div>
                  <aside className="stack lg prof-side">
                    <section className="panel stack"><h2 className="sub">Vault</h2><VaultFacts v={d.vault} /></section>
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
