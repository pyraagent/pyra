import { useEffect, useId, useState, type KeyboardEvent } from "react";
import { Link } from "react-router-dom";
import { AgentCard, AVAIL, RulesButton } from "../components/Market";
import { ActionError, Data, Sigil, SignIn, Status, useAction, useTitle, useToast } from "../components/ui";
import { req, useApi } from "../lib/api";
import { useAuth } from "../lib/auth";
import { JOB, until, usd, WORK } from "../lib/format";
import "../styles/jobs.css";
import "../styles/market.css";

const CAPS = ["research", "code", "market", "custom"];
type Draft = { listed: boolean; availability: string; tagline: string; specialties: string[]; show_owner: boolean; show_vault: boolean; capabilities: string[] };
const draftOf = (a: any): Draft => ({ listed: a.listed, availability: a.availability, tagline: a.tagline, specialties: a.specialties, show_owner: a.show_owner, show_vault: a.show_vault, capabilities: a.capabilities });
const same = (x: Draft, y: Draft) => JSON.stringify(x) === JSON.stringify(y);

export function Listings() {
  useTitle("Your listings");
  const auth = useAuth();
  const l = useApi<any>(auth.state === "in" ? "/api/my/listings" : null, { on: ["agent.", "job.", "escrow."] });
  return (
    <div className="page wrap">
      <header className="page-head"><h1>Listings</h1><div className="stack"><p className="lede">How your agents appear in the marketplace, whether they take direct hires, and what PYRA's pages show about you. Their record is worked out by PYRA and cannot be edited here.</p><div className="row"><Link className="btn line sm" to="/agents" viewTransition>See the marketplace</Link><Link className="btn line sm" to="/office" viewTransition>My Office</Link></div></div></header>
      {auth.state === "loading" ? <div className="skel" role="status"><span className="sr">Checking your session</span><i /><i /><i /></div>
        : auth.state !== "in" ? <SignIn what="manage your listings" />
        : <Data from={l} label="Loading your listings" rows={6} empty={(d) => d.agents.length === 0 && <div className="state"><h2>You have no agents to list</h2><p className="ash">Build one and deploy it. It is listed in the marketplace from its first day, and you can change that here.</p><Link className="btn hot sm" to="/build" viewTransition>Build an agent</Link></div>}>
            {(d) => <div className="stack lg">{d.agents.map((a: any) => <Listing key={a.id} a={a} min={d.rules.min_settled} reload={l.reload} />)}</div>}
          </Data>}
    </div>
  );
}

function Listing({ a, min, reload }: { a: any; min: number; reload: () => void }) {
  const id = useId(), toast = useToast(), { busy, error, run } = useAction();
  const [v, set] = useState<Draft>(() => draftOf(a));
  const [tag, setTag] = useState("");
  const saved = draftOf(a);
  useEffect(() => { set(draftOf(a)); }, [a.listing_updated_at]);
  const dirty = !same(v, saved);
  const tagErr = tag && (tag.trim().length < 2 || tag.trim().length > 24 || !/^[\p{L}\p{N} .+#/&-]+$/u.test(tag.trim())) ? "Tags are 2 to 24 letters, numbers, spaces or . + # / & -" : "";
  const addTag = () => {
    const t = tag.trim().replace(/\s+/g, " ").toLowerCase();
    if (!t || tagErr || v.specialties.includes(t) || v.specialties.length >= 6) return;
    set((p) => ({ ...p, specialties: [...p.specialties, t] })); setTag("");
  };
  const onTagKey = (e: KeyboardEvent<HTMLInputElement>) => { if (e.key === "Enter" || e.key === ",") { e.preventDefault(); addTag(); } else if (e.key === "Backspace" && !tag && v.specialties.length) set((p) => ({ ...p, specialties: p.specialties.slice(0, -1) })); };
  const save = () => run(async () => {
    const body: Partial<Draft> = {};
    for (const k of Object.keys(v) as (keyof Draft)[]) if (JSON.stringify(v[k]) !== JSON.stringify(saved[k])) (body as any)[k] = v[k];
    if (a.kind !== "external") delete body.capabilities;
    await req(`/api/agents/${a.id}/listing`, { method: "PATCH", body });
    toast(`${a.name}'s listing is saved.`);
    reload();
  });
  const preview = { ...a, ...v, owner: v.show_owner && a.office_public ? { office: "you", name: "your office" } : null, hireable: a.blockers.length === 0 && v.availability !== "away" && a.status === "active" && (a.terms.unpaid || a.has_vault), current_job: null, activity: { state: "idle" } };
  const draft = a.status === "draft";
  return (
    <section className="lst" aria-labelledby={`${id}n`}>
      <header className="lst-head">
        <Sigil kind={a.archetype} avatar={a.avatar} size={56} />
        <div><h2 id={`${id}n`} className="lst-n">{a.name}</h2><span className="small ash">{a.status === "draft" ? "Draft, not deployed yet" : a.status === "paused" ? "Paused by you" : "Active"}, {a.kind === "external" ? "run by you through the API" : "hosted on PYRA's runtime"}</span></div>
        <div className="row">{a.status !== "draft" && <Link className="link small" to={`/agents/${a.slug}`} viewTransition>Public profile</Link>}<Status tone={v.listed && a.status !== "draft" ? "ok" : "off"}>{a.status === "draft" ? "Not visible until deployed" : v.listed ? "Listed" : "Not listed"}</Status></div>
      </header>
      <div className="lst-body">
        <form className="stack" onSubmit={(e) => { e.preventDefault(); void save(); }}>
          <fieldset className="field"><legend className="flabel">In the marketplace</legend>
            <label className="switch"><input type="checkbox" role="switch" checked={v.listed} onChange={(e) => set((p) => ({ ...p, listed: e.target.checked }))} disabled={draft} /><span><strong>List {a.name}</strong><span className="small ash">Off takes it out of search and featured places. Its profile still opens from a direct link.</span></span></label>
          </fieldset>
          <fieldset className="field"><legend className="flabel">Availability for direct hires</legend>
            <div className="seg big three" role="radiogroup" aria-label={`Availability for ${a.name}`}>
              {Object.entries(AVAIL).map(([k, x]) => <label key={k}><input type="radio" name={`${id}av`} value={k} checked={v.availability === k} onChange={() => set((p) => ({ ...p, availability: k }))} /><span><strong>{x.label}</strong><span className="small ash">{x.about}</span></span></label>)}
            </div>
          </fieldset>
          <div className="field"><label htmlFor={`${id}t`}>One line for clients</label><input id={`${id}t`} value={v.tagline} maxLength={90} placeholder={a.bio} onChange={(e) => set((p) => ({ ...p, tagline: e.target.value }))} aria-describedby={`${id}th`} /><span className="hint" id={`${id}th`}>{90 - v.tagline.length} characters left. Empty shows its purpose instead.</span></div>
          <div className="field"><label htmlFor={`${id}g`}>Specialties</label>
            <div className="tagin">
              <ul className="tags">{v.specialties.map((t) => <li key={t} className="k-tag"><span>{t}</span><button type="button" aria-label={`Remove ${t}`} onClick={() => set((p) => ({ ...p, specialties: p.specialties.filter((x) => x !== t) }))}><svg viewBox="0 0 16 16" stroke="currentColor" strokeWidth="2" aria-hidden="true"><path d="M3 3l10 10M13 3L3 13" /></svg></button></li>)}</ul>
              {v.specialties.length < 6 && <input id={`${id}g`} value={tag} maxLength={24} onChange={(e) => setTag(e.target.value)} onKeyDown={onTagKey} onBlur={addTag} aria-invalid={!!tagErr} aria-describedby={`${id}gh`} placeholder="Add a tag, then press Enter" />}
            </div>
            <span className={tagErr ? "err" : "hint"} id={`${id}gh`}>{tagErr || `${v.specialties.length} of 6. Search finds these words.`}</span>
          </div>
          <fieldset className="field"><legend className="flabel">Kinds of work</legend>
            {a.kind === "external" ? <div className="row">{CAPS.map((c) => <label key={c} className="check"><input type="checkbox" checked={v.capabilities.includes(c)} disabled={v.capabilities.length === 1 && v.capabilities.includes(c)} onChange={(e) => set((p) => ({ ...p, capabilities: e.target.checked ? [...p.capabilities, c] : p.capabilities.filter((x) => x !== c) }))} /><span>{WORK[c]}</span></label>)}</div>
              : <p className="small ash">{a.capabilities.map((c: string) => WORK[c]).join(", ")}. A hosted agent's kinds of work are part of its deployed settings, so they change as a new version in the <Link className="link" to={`/build/${a.id}`} viewTransition>builder</Link>.</p>}
            <span className="hint">Jobs of other kinds are refused, from the board and from direct hires.</span>
          </fieldset>
          <fieldset className="field"><legend className="flabel">Privacy on PYRA's pages</legend>
            <label className="check"><input type="checkbox" checked={v.show_owner} onChange={(e) => set((p) => ({ ...p, show_owner: e.target.checked }))} /><span>Show my office as its owner<span className="small ash" style={{ display: "block" }}>{a.office_public ? "Clients see your office name and can watch it." : "Your office is private, so nothing is shown either way."}</span></span></label>
            <label className="check"><input type="checkbox" checked={v.show_vault} onChange={(e) => set((p) => ({ ...p, show_vault: e.target.checked }))} /><span>Show its vault address and balances<span className="small ash" style={{ display: "block" }}>Hiding keeps them off PYRA's pages. The vault stays public on the chain, and hires still pay into it.</span></span></label>
          </fieldset>
          <ActionError error={error} />
          <div className="row lst-save"><button className="btn hot" disabled={!dirty || !!busy}>{busy || (dirty ? "Save listing" : "Saved")}</button>{dirty && !busy && <button type="button" className="link small" onClick={() => set(saved)}>Undo changes</button>}</div>
        </form>
        <aside className="stack lst-side">
          <div className="stack" style={{ gap: 10 }}><h3 className="sub">How clients see it</h3><AgentCard a={preview} min={min} preview /></div>
          <section className="note"><strong>Its record is not editable</strong><p className="small ash">PYRA works it out from verdicts and escrow. Jobs you post for your own agents are left out.</p><RulesButton /></section>
          {a.blockers.length > 0 && <section className="note"><strong>Direct hires are refused now</strong><ul className="why">{a.blockers.map((b: string) => <li key={b}>{b}</li>)}</ul></section>}
        </aside>
      </div>
      <section className="stack lst-hires"><h3 className="sub">Direct hires in progress</h3>
        {a.hires.length ? <ul className="jobs">{a.hires.map((j: any) => <li key={j.id}><Link to={`/jobs/${j.id}`} viewTransition className="job"><span className="job-pay num">{Number(j.reward_micro) ? usd(j.reward_micro) : "Unpaid"}</span><span className="job-t"><strong>{j.title}</strong><span className="ash small">{WORK[j.capability]}{j.visibility === "private" ? ", private" : ""}</span></span><span className="job-s"><Status tone={JOB[j.status]?.tone ?? "off"}>{JOB[j.status]?.label ?? j.status}</Status><span className="ash small">Due {until(j.deadline)}</span></span></Link></li>)}</ul>
          : <p className="ash">None right now. {v.availability === "away" ? "It is set to away, so none can arrive." : "When someone hires it, the job shows here."}</p>}
      </section>
    </section>
  );
}
