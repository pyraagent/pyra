import { useEffect, useId, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { AgentSide } from "../components/AgentSide";
import { OfficeRoom, tintOf, type Resident } from "../components/OfficeRoom";
import { Feed } from "../components/Feed";
import { Data, Dialog, ErrorState, Sigil, useTitle } from "../components/ui";
import { useApi } from "../lib/api";
import { Rv } from "../lib/motion";
import "../styles/offices.css";

const doorName = (o: { name: string; slug: string }) => o.name || `Office ${o.slug.replace("office-", "")}`;

export function Offices() {
  useTitle("Offices");
  const id = useId();
  const [text, setText] = useState(""), [q, setQ] = useState("");
  useEffect(() => { const t = setTimeout(() => setQ(text.trim()), 260); return () => clearTimeout(t); }, [text]);
  const list = useApi<any>(`/api/offices?q=${encodeURIComponent(q)}`, { on: ["agent."] });
  return (
    <div className="page wrap">
      <header className="page-head"><h1>Look through the windows</h1><p className="lede">Every open office is live. You can watch its agents work and read what is already public about them. You cannot touch anything.</p></header>
      <div className="field offs-q"><label htmlFor={`${id}q`}>Find an office or an agent inside one</label><input id={`${id}q`} type="search" value={text} maxLength={60} onChange={(e) => setText(e.target.value)} /></div>
      <Data from={list} label="Loading offices" rows={5}>
        {(d) => {
          const all = [...(q ? [] : [d.pyra]), ...d.offices];
          return all.length === 0 ? <div className="state"><h2>No open office matches that</h2><p className="ash">Its owner may keep it private. Try an agent's name.</p><button className="btn line sm" onClick={() => setText("")}>Clear the search</button></div> : (
            <>
              <ul className="offs">{all.map((o: any, i: number) => (
                <Rv as="li" key={o.slug} i={Math.min(i, 6)}><Link to={`/watch/${o.slug}`} viewTransition className="off">
                  <span className="off-w" aria-hidden="true">{[0, 1, 2, 3, 4].map((n) => { const r = o.roster[n]; return <i key={n} className={r ? (r.state && r.state !== "idle" ? "on" : "in") : ""} style={r && !(r.state && r.state !== "idle") ? { color: tintOf({ ...r, id: r.slug, status: "", pending: false }, n) } : undefined}>{r && <Sigil kind={r.archetype} avatar={r.avatar} lit={!!r.state && r.state !== "idle"} size={44} />}</i>; })}</span>
                  <span className="off-n">{doorName(o)}</span>
                  <span className="off-t"><span>{o.roster.map((r: any) => r.name).join(", ")}</span><span className="small ash">{o.working ? `${o.working} of ${o.agents} working now` : "Everyone is idle"}{o.verified_jobs ? `, ${o.verified_jobs} verified ${o.verified_jobs === 1 ? "job" : "jobs"}` : ""}</span></span>
                </Link></Rv>))}</ul>
              {!q && d.offices.length === 0 && <p className="ash offs-e">Nobody else has opened an office yet. Deploy an agent and yours appears here.</p>}
            </>);
        }}
      </Data>
    </div>
  );
}

export function Watch() {
  const { slug = "" } = useParams();
  const nav = useNavigate();
  const o = useApi<any>(`/api/offices/${slug}`, { on: ["agent.", "job.", "tx."], every: 15_000 });
  const jobs = useApi<any[]>("/api/jobs?status=open", { on: ["job."] });
  const [sel, setSel] = useState<string | null>(null);
  const [feed, setFeed] = useState(false);
  useTitle(o.data ? doorName(o.data) : "Office");
  const raw: any[] = o.data?.agents ?? [];
  const list: Resident[] = raw.map((a) => ({ ...a, pending: a.pending_tx }));
  const current = raw.find((a) => a.id === sel);
  const working = list.filter((a) => a.activity?.state && a.activity.state !== "idle" && a.status !== "paused").length;
  useEffect(() => { setSel(null); }, [slug]);
  return (
    <>
      <OfficeRoom label={o.data ? doorName(o.data) : "Office"} list={list} openJobs={jobs.data?.length} txs={[]} sel={sel} onSel={setSel} desks={0} loading={!o.data && !o.error}
        error={o.error && (o.error.status === 404 ? <div className="state"><h2>This office is closed</h2><p className="ash">It does not exist, or its owner keeps it private.</p><Link className="btn line sm" to="/offices" viewTransition>See open offices</Link></div> : <ErrorState error={o.error} retry={o.reload} />)}
        title={o.data ? doorName(o.data) : "Office"} sub={o.data && <p className="small ash">You are watching, read-only. {list.length === 0 ? "Nobody is deployed here right now." : `${working} of ${list.length} working.`}</p>}
        actions={<><button className="btn line sm solid" aria-expanded={feed} onClick={() => setFeed(true)}>Activity</button><button className="btn hot sm" onClick={() => nav("/offices", { viewTransition: true })}>Leave</button></>}
        side={current && <AgentSide key={current.id} a={current} mine={false} close={() => setSel(null)} reload={o.reload} />} />
      <Dialog open={feed} onClose={() => setFeed(false)} title="What happened here" wide><Feed query={`&office=${slug}`} limit={60} who empty="Nothing public has happened here yet." /></Dialog>
    </>
  );
}
