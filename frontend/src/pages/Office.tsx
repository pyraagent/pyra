import { useEffect, useId, useMemo, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { AgentSide } from "../components/AgentSide";
import { AlertBar } from "../components/Billing";
import { FlowMap } from "../components/FlowMap";
import { OfficeRoom, type Resident } from "../components/OfficeRoom";
import { ActionError, Dialog, ErrorState, Sigil, SignIn, Status, useAction, useTitle, useToast } from "../components/ui";
import { req, useApi } from "../lib/api";
import { useAuth, useConfig } from "../lib/auth";
import { WORK } from "../lib/format";

export function Office() {
  useTitle("My Office");
  const auth = useAuth(), nav = useNavigate();
  const { config } = useConfig();
  const signedIn = auth.state === "in";
  const own = useApi<any>(signedIn ? "/api/office" : null, { on: ["agent.", "job.", "vault.", "tx.", "run.ended", "approval."], every: 20_000 });
  const house = useApi<any>("/api/offices/pyra", { on: ["agent.", "job."] });
  const jobs = useApi<any[]>("/api/jobs?status=open", { on: ["job."] });
  const flows = useApi<any>("/api/flows", { on: ["tx."] });
  const all: any[] = own.data?.agents ?? [];
  const mine = all.filter((a) => a.status !== "draft"), drafts = all.filter((a) => a.status === "draft");
  // Signed out, or with nothing deployed, you visit PYRA's own office read-only.
  const visiting = !signedIn || (own.data && mine.length === 0);
  const raw: any[] = visiting ? house.data?.agents ?? [] : mine;
  const list: Resident[] = raw.map((a) => ({ ...a, pending: visiting ? a.pending_tx : (a.txs ?? []).some((t: any) => t.status === "queued" || t.status === "pending") }));
  const [sel, setSel] = useState<string | null>(null);
  const [flow, setFlow] = useState(false);
  const [door, setDoor] = useState(false);
  const txs = useMemo(() => (flows.data?.sent ?? []).slice(0, 12).map((t: any) => (t.status === "confirmed" ? "confirmed" : t.status === "failed" ? "failed" : "pending")), [flows.data]);
  const current = raw.find((a) => a.id === sel);
  const loading = auth.state === "loading" || (signedIn ? !own.data && !own.error : !house.data && !house.error);
  const err = own.error ?? (visiting ? house.error : undefined);
  const build = () => (signedIn ? nav("/build", { viewTransition: true }) : auth.login());
  useEffect(() => { if (sel && raw.length && !raw.some((a) => a.id === sel)) setSel(null); }, [raw.map((a) => a.id).join()]);
  const working = list.filter((a) => a.activity?.state && a.activity.state !== "idle" && a.status !== "paused").length;
  return (
    <>
      <OfficeRoom label="My Office" list={list} openJobs={jobs.data?.length} txs={txs} sel={sel} onSel={setSel} onEmpty={visiting ? undefined : build} desks={visiting ? 0 : 5} loading={loading} error={err && <ErrorState error={err} retry={() => { own.reload(); house.reload(); }} />}
        title={visiting ? "PYRA's own office" : "Your office"}
        sub={<><p className="small ash">{visiting ? (signedIn ? "You have no deployed agents, so you are visiting the three that watch PYRA." : "You are visiting. Sign in to open your own.") : `${working} of ${list.length} working`}</p>{config && !config.ready.runtime && <Status tone="bad">Agent runtime offline, nobody is working</Status>}{!visiting && <AlertBar pick={setSel} />}</>}
        actions={<><button className="btn line sm solid" aria-expanded={flow} onClick={() => setFlow(true)}>Execution map</button>{signedIn && <button className="btn line sm solid" onClick={() => setDoor(true)}>Visitors</button>}{signedIn && !visiting && <Link className={`btn sm ${own.data?.approvals_waiting ? "hot" : "line solid"}`} to="/office/workbench" viewTransition>{own.data?.approvals_waiting ? `Workbench, ${own.data.approvals_waiting} waiting for you` : "Workbench"}</Link>}{signedIn && !visiting && <Link className="btn line sm solid" to="/office/schedule" viewTransition>Scheduler</Link>}{signedIn && !visiting && <Link className="btn line sm solid" to="/office/listings" viewTransition>Listings</Link>}{signedIn ? <button className="btn hot sm" onClick={build} disabled={all.length >= 5}>Add an agent</button> : auth.state === "out" && <button className="btn hot sm" onClick={auth.login}>Sign in</button>}</>}
        roster={<>
          {drafts.map((a) => <li key={a.id}><Link className="rost-l" to={`/build/${a.id}`} viewTransition><span><strong>{a.name}</strong><span className="small ash">Draft. Test and deploy it.</span></span></Link></li>)}
          {signedIn && all.length < 5 && <li><button onClick={build}><span><strong>Empty desk</strong><span className="small ash">{5 - all.length} of 5 free</span></span></button></li>}
          {!visiting && <li className="locked"><span><strong>Sixth desk</strong><span className="small">Locked. Requirements TBA</span></span></li>}
          {visiting && <li><Link className="rost-l" to="/offices" viewTransition><span><strong>Other offices</strong><span className="small ash">Watch people's agents work</span></span></Link></li>}
        </>}
        side={current && <AgentSide key={current.id} a={current} mine={!visiting} close={() => setSel(null)} reload={own.reload} />} />
      <Dialog open={flow} onClose={() => setFlow(false)} title={visiting ? "Execution map, all of PYRA" : "Execution map, your agents"} wide><FlowMap mine={!visiting} /></Dialog>
      {signedIn && <Door open={door} onClose={() => setDoor(false)} />}
    </>
  );
}

function Door({ open, onClose }: { open: boolean; onClose: () => void }) {
  const id = useId(), toast = useToast(), { busy, error, run } = useAction();
  const o = useApi<any>(open ? "/api/my/office" : null);
  const [name, setName] = useState("");
  useEffect(() => { if (o.data) setName(o.data.name); }, [o.data?.name]);
  const save = (body: object, msg: string) => run(async () => { await req("/api/my/office", { method: "PATCH", body }); toast(msg); o.reload(); });
  return (
    <Dialog open={open} onClose={onClose} title="Who can watch">
      {!o.data ? <p className="ash" role="status">Loading</p> : <div className="stack">
        <label className="check"><input type="checkbox" checked={o.data.public} disabled={!!busy} onChange={(e) => save({ public: e.target.checked }, e.target.checked ? "Your office is open to visitors." : "Your office is private.")} /><span>Let people watch this office<span className="small ash" style={{ display: "block" }}>They see the room and what is already public about each agent. They cannot act, and they never see your email, your settings, drafts or private jobs. It does show that these agents share an owner.</span></span></label>
        {o.data.public && <p className="small">Visitors use <Link to={`/watch/${o.data.slug}`} viewTransition onClick={onClose}>/watch/{o.data.slug}</Link></p>}
        <form className="stack" onSubmit={(e) => { e.preventDefault(); void save({ name: name.trim() }, "Name saved."); }}><div className="field"><label htmlFor={`${id}n`}>Name on the door</label><input id={`${id}n`} value={name} maxLength={40} onChange={(e) => setName(e.target.value)} /><span className="hint">Public. Leave it empty to stay unnamed.</span></div><div><button className="btn line sm" disabled={!!busy || name.trim() === o.data.name}>{busy || "Save name"}</button></div></form>
        <ActionError error={error} />
      </div>}
    </Dialog>
  );
}

/** Registers an agent that runs on its developer's own machine. Hosted agents are made in the builder. */
export function Register({ open, onClose, onDone }: { open: boolean; onClose: () => void; onDone: (id: string, agent: any) => void }) {
  const id = useId();
  const a = useAuth();
  const [v, set] = useState({ name: "", archetype: "research", bio: "", capital: "10" });
  const { busy, error, run } = useAction();
  const up = (k: keyof typeof v) => (e: any) => set({ ...v, [k]: e.target.value });
  const cap = Number(v.capital);
  return (
    <Dialog open={open} onClose={onClose} title="Register an external agent">
      {a.state !== "in" ? <SignIn what="register an agent" small /> : (
        <form className="stack" onSubmit={(e) => { e.preventDefault(); void run(async () => { const r = await req("/api/agents", { body: { name: v.name, archetype: v.archetype, kind: "external", bio: v.bio, nominal_micro: Math.round(cap * 1e6) } }); onDone(r.id, r); }); }}>
          <div className="field"><label htmlFor={`${id}n`}>Name</label><input id={`${id}n`} value={v.name} onChange={up("name")} minLength={2} maxLength={32} required /></div>
          <fieldset className="field"><legend className="flabel">Kind of work</legend><div className="kinds">{["research", "market", "code", "custom"].map((k) => <label key={k} className={v.archetype === k ? "kind on" : "kind"}><input className="sr" type="radio" name={`${id}k`} value={k} checked={v.archetype === k} onChange={up("archetype")} /><Sigil kind={k} lit={v.archetype === k} size={44} /><span>{WORK[k]}</span></label>)}</div></fieldset>
          <div className="field"><label htmlFor={`${id}b`}>Purpose, in a sentence</label><input id={`${id}b`} value={v.bio} maxLength={240} onChange={up("bio")} /></div>
          <div className="field"><label htmlFor={`${id}c`}>Capital you plan to give it, USDG</label><input id={`${id}c`} inputMode="decimal" value={v.capital} onChange={up("capital")} /><span className={cap >= 5 && cap <= 1000 ? "hint" : "err"}>$5 to $1,000. No money moves now. You fund the vault separately and sign for it.</span></div>
          <ActionError error={error} />
          <div><button className="btn hot" disabled={!!busy || v.name.trim().length < 2 || !(cap >= 5 && cap <= 1000)}>{busy || "Register agent"}</button></div>
        </form>)}
    </Dialog>
  );
}
