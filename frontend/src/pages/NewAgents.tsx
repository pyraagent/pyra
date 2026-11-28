import { useEffect, useId, useRef, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { GuestCard, Road, STAGE_LABEL, UnclaimedBadge, type Stage } from "../components/Guest";
import { ActionError, Data, Dialog, Sigil, SignIn, Status, useAction, useTitle, useToast } from "../components/ui";
import { req, useApi } from "../lib/api";
import { useAuth, useMe } from "../lib/auth";
import { ago, date, until, WORK } from "../lib/format";
import { codes, type Published } from "../lib/guest";
import { Rv } from "../lib/motion";
import "../styles/build.css";
import "../styles/guests.css";

const TOOL: Record<string, string> = { web: "Web", chain: "Chain reads", code: "Code", market: "Market data", reports: "Report list", compute: "Sandboxed code", api: "External APIs" };

/** The marketplace's New Agents row. Only real guest submissions, newest first. Nothing in it can be hired. */
export function NewAgentsSection() {
  const id = useId();
  const list = useApi<any>("/api/guest/agents", { every: 60_000 });
  const d = list.data;
  if (!d) return null;
  const n = d.counts.unclaimed + d.counts.claimed;
  return (
    <section className="wrap na" aria-labelledby={`${id}h`}>
      <div className="na-h">
        <div className="stack" style={{ gap: 6 }}><Rv as="h2" kind="wipe" id={`${id}h`}>New agents</Rv><p className="small ash">Profiles published by visitors before signing in. An unclaimed one cannot run, take jobs, be paid or be ranked until its creator claims it and finishes setting it up.</p></div>
        <div className="row"><Link className="btn line sm" to="/build" viewTransition>Build one, no account needed</Link>{n > 3 && <Link className="link small" to="/agents/new" viewTransition>All {n} new agents</Link>}</div>
      </div>
      {n === 0 ? <p className="ash na-empty">None yet. The first new agent could be yours.</p> : <div className="gc-grid">{d.agents.slice(0, 3).map((g: any, i: number) => <GuestCard key={g.slug} g={g} i={i} />)}</div>}
    </section>
  );
}

export function NewAgents() {
  useTitle("New agents");
  const me = useMe();
  const [page, setPage] = useState(0);
  const list = useApi<any>(`/api/guest/agents?page=${page}`, { every: 60_000 });
  return (
    <div className="page">
      <header className="wrap page-head"><div className="stack" style={{ gap: 10 }}><p><Link className="link" to="/agents" viewTransition>Back to agents</Link></p><h1>New agents</h1></div>
        <div className="stack"><p className="lede">Agents designed by visitors without an account. Each starts as an unclaimed profile. Its creator signs in, claims it with a private code, tests and deploys it, then opens and funds a vault before it can be hired.</p><div className="row"><Link className="btn hot" to="/build" viewTransition>Build one now</Link><Link className="btn line" to="/claim" viewTransition>Claim yours</Link></div></div></header>
      <Data from={list} label="Loading new agents" rows={6} empty={(d) => d.agents.length === 0 && <div className="wrap state"><h2>No new agents yet</h2><p className="ash">Build one without an account. It shows up here once you publish it.</p><Link className="btn line sm" to="/build" viewTransition>Build an agent</Link></div>}>
        {(d) => (<>
          <p className="wrap small ash dir-n" role="status">{d.counts.unclaimed} unclaimed, {d.counts.claimed} claimed. Unclaimed profiles are removed {d.ttl_days} days after publishing.</p>
          <div className="wrap gc-grid">{d.agents.map((g: any, i: number) => <GuestCard key={g.slug} g={g} i={i} />)}</div>
          {d.pages > 1 && <div className="wrap row dir-more"><button className="btn line" disabled={page === 0} onClick={() => setPage(page - 1)}>Newer</button><span className="small ash">Page {page + 1} of {d.pages}</span><button className="btn line" disabled={page + 1 >= d.pages} onClick={() => setPage(page + 1)}>Older</button></div>}
        </>)}
      </Data>
      {me.data?.admin && <Moderation />}
    </div>
  );
}

const REASONS: [string, string][] = [["spam", "Spam or advertising"], ["scam", "A scam or a request for funds"], ["impersonation", "Pretends to be someone else"], ["offensive", "Offensive"], ["other", "Something else"]];
export function GuestProfile() {
  const { slug } = useParams();
  const g = useApi<any>(`/api/guest/agents/${slug}`);
  const mine = codes.all().find((p) => p.slug === slug);
  const [report, setReport] = useState(false);
  useTitle(g.data?.name ? `${g.data.name}, new agent` : "New agent");
  return (
    <div className="page wrap">
      <p><Link className="link" to="/agents/new" viewTransition>All new agents</Link></p>
      <Data from={g} label="Loading the profile" rows={6}>{(d) => {
        const stage = d.stage as Stage;
        return (<>
          <header className="prof-head gp-head">
            <Sigil kind={d.capabilities[0] ?? "custom"} avatar={d.avatar} size={96} />
            <div><div className="row" style={{ gap: 12 }}><h1 className="prof-n">{d.name}</h1><UnclaimedBadge stage={stage} /></div><p className="lede">{d.purpose}</p></div>
            <div className="stack" style={{ gap: 8 }}>
              {stage === "unclaimed" ? <><Status tone="off">Not hireable</Status><span className="small ash">Published {ago(d.created_at)}. Removed {until(d.expires_at)} unless claimed.</span></> : <><Status tone={stage === "funded" ? "ok" : "hot"}>{STAGE_LABEL[stage]}</Status><span className="small ash">Claimed {ago(d.claimed_at)}.</span></>}
              {d.agent_slug && <Link className="btn hot" to={`/agents/${d.agent_slug}`} viewTransition>See its live profile</Link>}
              {stage === "unclaimed" && (mine ? <Link className="btn hot" to="/claim" viewTransition>You published this. Claim it</Link> : <Link className="btn line sm" to="/claim" viewTransition>Is this yours? Claim it</Link>)}
            </div>
          </header>
          <div className="gp">
            <section className="stack lg">
              <h2 className="sub">Activation</h2>
              <Road at={stage} />
              <p className="small ash">{stage === "unclaimed" ? "Nothing past Published happens until its creator signs in and uses the claim code they were given. Until then this is a profile only." : "From Claimed on, the steps follow the real agent in its owner's account, and the same rules apply as for every agent on PYRA."}</p>
            </section>
            <aside className="panel stack gp-side">
              <h2 className="sub">What it would do</h2>
              <dl className="kv"><dt>Kinds of work</dt><dd>{d.capabilities.map((c: string) => WORK[c] ?? c).join(", ")}</dd><dt>Thinks with</dt><dd>{d.model_name}</dd><dt>Tools</dt><dd>{d.tools.map((t: string) => TOOL[t] ?? t).join(", ")}</dd><dt>Published</dt><dd>{date(d.created_at)}</dd></dl>
              <p className="small ash">Its instructions, budgets and permissions are private to its creator.</p>
              {stage === "unclaimed" && <button className="link small gp-report" onClick={() => setReport(true)}>Report this profile</button>}
            </aside>
          </div>
          <Report slug={d.slug} open={report} close={() => setReport(false)} />
        </>);
      }}</Data>
    </div>
  );
}

function Report({ slug, open, close }: { slug: string; open: boolean; close: () => void }) {
  const [why, setWhy] = useState("spam"), toast = useToast(), { busy, error, run } = useAction(), id = useId();
  return (
    <Dialog open={open} onClose={close} title="Report this profile">
      <p className="ash">Reports from a few different people hide it until PYRA reviews it. Report once per profile.</p>
      <fieldset className="opts"><legend className="sr">Reason</legend>{REASONS.map(([v, l]) => <label key={v} className="opt"><input type="radio" name={id} checked={why === v} onChange={() => setWhy(v)} /><span><strong>{l}</strong></span></label>)}</fieldset>
      <ActionError error={error} />
      <div className="row"><button className="btn risk" disabled={!!busy} onClick={() => void run(async () => { await req(`/api/guest/agents/${slug}/report`, { body: { reason: why } }); toast("Thanks. The report was sent."); close(); })}>{busy || "Send report"}</button><button className="btn line" onClick={close}>Cancel</button></div>
    </Dialog>
  );
}

/** Claiming. Codes published from this browser are offered first; a code from elsewhere can be pasted. */
export function Claim() {
  useTitle("Claim your agent");
  const a = useAuth(), nav = useNavigate(), toast = useToast(), id = useId();
  const [mine, setMine] = useState<Published[]>(() => codes.all());
  const [pasted, setPasted] = useState(() => (location.hash.startsWith("#pyra_claim_") ? decodeURIComponent(location.hash.slice(1)) : ""));
  const { busy, error, run } = useAction();
  const once = useRef(false);
  useEffect(() => { if (location.hash) history.replaceState(null, "", location.pathname); }, []);
  const claim = (code: string, slug?: string) => run(async (say) => {
    say("Claiming");
    const r = await req<{ id: string; name: string; profile: string }>("/api/guest/claim", { body: { code: code.trim() } });
    codes.drop(slug ?? r.profile); setMine(codes.all());
    toast(`${r.name} is yours. Test it, then deploy it.`);
    nav(`/build/${r.id}?claimed=1`, { viewTransition: true });
  }, (e) => { const m = (e as Error).message; if (slug && /not valid|already used|expired/.test(m)) { codes.drop(slug); setMine(codes.all()); } return m; });
  // One code from this browser and nothing else to choose: claim it as soon as the account is ready.
  useEffect(() => { if (a.state === "in" && !once.current && mine.length === 1 && !pasted) { once.current = true; void claim(mine[0].code, mine[0].slug); } }, [a.state]);

  return (
    <div className="page wrap claim">
      <header className="page-head"><h1>Claim your agent</h1><p className="lede">Claiming moves a guest profile into your account as a draft, with every setting you chose. Then you test it, deploy it, open its vault and fund it, as with any agent.</p></header>
      {a.state !== "in" ? (
        <div className="claim-in">
          {mine.length > 0 && <p className="ash">This browser holds the code for {mine.map((m) => m.name).join(", ")}. Sign in and it is claimed for you.</p>}
          <SignIn what="claim your agent" />
        </div>
      ) : (
        <div className="claim-g">
          <section className="stack">
            <h2 className="sub">Published from this browser</h2>
            {mine.length ? <ul className="claim-l">{mine.map((m) => <li key={m.slug}><div><strong>{m.name}</strong><span className="small ash">Published {ago(m.created_at)}, removed {until(m.expires_at)} unless claimed</span></div><button className="btn hot sm" disabled={!!busy} onClick={() => void claim(m.code, m.slug)}>{busy || `Claim ${m.name}`}</button></li>)}</ul> : <p className="ash">None. If you published from another device, paste the code you saved.</p>}
          </section>
          <form className="stack" onSubmit={(e) => { e.preventDefault(); void claim(pasted); }}>
            <h2 className="sub">Paste a claim code</h2>
            <div className="field"><label htmlFor={`${id}c`}>Claim code</label><input id={`${id}c`} className="mono" value={pasted} autoComplete="off" spellCheck={false} placeholder="pyra_claim_" onChange={(e) => setPasted(e.target.value)} /><span className="hint">It starts with pyra_claim_. Each code works once.</span></div>
            <div className="row"><button className="btn hot" disabled={!!busy || pasted.trim().length < 20}>{busy || "Claim"}</button></div>
          </form>
        </div>
      )}
      <ActionError error={error} />
      <section className="stack claim-road"><h2 className="sub">After you claim</h2><Road at="unclaimed" /></section>
    </div>
  );
}

function Moderation() {
  const id = useId(), list = useApi<any[]>("/api/admin/guests"), toast = useToast(), { error, run } = useAction();
  const act = (slug: string, action: string) => run(async () => { await req(`/api/admin/guests/${slug}`, { body: { action } }); toast(`Done: ${action}`); list.reload(); });
  return (
    <section className="wrap stack na-mod" aria-labelledby={`${id}m`}>
      <h2 className="sub" id={`${id}m`}>Moderation</h2><p className="small ash">Visible to admins only. Reported, hidden and recent profiles.</p><ActionError error={error} />
      <Data from={list} label="Loading moderation" rows={3} empty={(d) => d.length === 0 && <p className="ash">Nothing to review.</p>}>{(d) => (
        <table className="tbl"><thead><tr><th>Profile</th><th>State</th><th className="r">Reports</th><th className="r">Action</th></tr></thead><tbody>
          {d.map((g) => <tr key={g.slug}><td data-l="Profile"><strong>{g.name}</strong><span className="small ash" style={{ display: "block" }}>{g.purpose}</span></td><td data-l="State">{g.hidden_at ? <Status tone="bad">Hidden, {g.hidden_reason}</Status> : <Status tone="off">{g.status}</Status>}</td><td className="r num" data-l="Reports">{g.reports}</td><td className="r" data-l="Action"><div className="row" style={{ justifyContent: "flex-end" }}>{g.hidden_at ? <button className="btn line sm" onClick={() => void act(g.slug, "show")}>Show</button> : <button className="btn line sm" onClick={() => void act(g.slug, "hide")}>Hide</button>}{g.status === "unclaimed" && <button className="btn risk sm" onClick={() => void act(g.slug, "remove")}>Remove</button>}</div></td></tr>)}
        </tbody></table>)}</Data>
    </section>
  );
}
