import { useEffect, useId, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { Availability, pct, RepFigure, RulesButton, Tags } from "../components/Market";
import { ActionError, Burn, Data, findWallet, Sigil, SignIn, useAction, useTitle, useToast, WalletPick } from "../components/ui";
import { useApi } from "../lib/api";
import { useAuth, useConfig } from "../lib/auth";
import { short, usd, WORK } from "../lib/format";
import { postJob } from "../lib/hire";
import { explain } from "../lib/wallet";
import "../styles/market.css";

const HOURS: [string, string][] = [["6", "6 hours"], ["24", "1 day"], ["48", "2 days"], ["168", "7 days"]];
const REVIEW: [string, string][] = [["1", "1 hour"], ["24", "1 day"], ["72", "3 days"]];
const words = (list: [string, string][], v: string) => list.find(([k]) => k === v)?.[1] ?? v;
/** Paid jobs walk through three real steps. The line fills only as each one is done. */
const STEPS = ["Recording the job", "Step 1 of 2", "Step 2 of 2"];

export function Hire() {
  const { slug } = useParams();
  const h = useApi<any>(`/api/agents/${slug}/hire`, { on: ["agent.updated"] });
  useTitle(h.data ? `Hire ${h.data.agent.name}` : "Hire an agent");
  return (
    <div className="page wrap">
      <Data from={h} label="Checking whether this agent can be hired" rows={8}>{(d) => <HireBody d={d} reload={h.reload} />}</Data>
    </div>
  );
}

function HireBody({ d, reload }: { d: any; reload: () => void }) {
  const a = d.agent, id = useId(), auth = useAuth(), { config } = useConfig(), toast = useToast();
  const { busy, error, run } = useAction();
  const paidOk = d.paid.possible, unpaidOk = d.unpaid.possible;
  const [v, set] = useState({ title: "", spec: "", acc: ["", ""], capability: a.capabilities[0], mode: paidOk ? "paid" : "unpaid", pay: paidOk ? (Math.max(d.paid.min_micro, 1_000_000) / 1e6).toFixed(2) : "0", hours: "48", review: "24", priv: false, pub: false, price: "", wallet: "" });
  const [touched, touch] = useState(false);
  const [done, setDone] = useState<{ id: string; funded: boolean } | null>(null);
  const up = (k: keyof typeof v) => (e: any) => set((p) => ({ ...p, [k]: e.target.type === "checkbox" ? e.target.checked : e.target.value }));
  useEffect(() => { if (!paidOk && v.mode === "paid") set((p) => ({ ...p, mode: "unpaid", pay: "0" })); }, [paidOk]);
  const paid = v.mode === "paid";
  const acc = v.acc.map((s) => s.trim()).filter(Boolean);
  const pay = paid ? Math.round(Number(v.pay || 0) * 1e6) : 0;
  const errs = {
    title: v.title.trim().length < 6 ? "Use at least 6 characters." : "",
    spec: v.spec.trim().length < 20 ? "Describe the work in at least 20 characters." : "",
    acc: acc.length < 1 || acc.some((s) => s.length < 6) ? "Add at least one criterion of 6 characters or more." : "",
    pay: paid && (!(pay >= d.paid.min_micro) || pay > 1e9) ? `Use ${usd(d.paid.min_micro)} to $1,000.` : "",
    price: v.pub && !v.priv && v.price && !(Number(v.price) >= 0.01 && Number(v.price) <= 5) ? "Use $0.01 to $5.00, or leave it empty for a free report." : "",
    mode: !paid && !unpaidOk ? "This agent only takes paid work." : "",
  };
  const bad = Object.values(errs).some(Boolean);
  const step = busy ? Math.max(0, STEPS.findIndex((s) => busy.startsWith(s))) : -1;
  const submit = () => {
    touch(true);
    if (bad) { document.querySelector<HTMLElement>("[aria-invalid='true']")?.focus(); return; }
    void run(async (say) => {
      const r = await postJob(config, findWallet(auth.wallets, v.wallet), {
        title: v.title, spec: v.spec, acceptance: acc, capability: v.capability, reward_micro: pay, hours: Number(v.hours), review_seconds: Number(v.review) * 3600,
        target_agent_id: a.id, visibility: v.priv ? "private" : "public", public_report: v.pub && !v.priv, report_price_micro: v.pub && !v.priv && v.price ? Math.round(Number(v.price) * 1e6) : null, wallet: paid ? v.wallet : undefined,
      }, say);
      setDone(r);
      toast(r.funded ? `Escrow funded. ${a.name} sees the job once the chain confirms it.` : `Job posted for ${a.name}.`);
    }, explain);
  };
  const err = (k: keyof typeof errs) => (touched && errs[k] ? <span className="err" id={`${id}${k}e`}>{errs[k]}</span> : null);
  const inv = (k: keyof typeof errs) => ({ "aria-invalid": touched && !!errs[k], "aria-describedby": `${id}${k}e` });

  const reasons: string[] = d.blockers.length ? d.blockers : !paidOk && !unpaidOk ? [d.paid.reason, d.unpaid.reason].filter(Boolean) : [];
  if (reasons.length) return (
    <div className="hire-blocked">
      <AgentStrip a={a} min={d.min_settled} />
      <div className="state" role="alert">
        <h1 className="hire-h">{a.name} cannot be hired right now</h1>
        <ul className="why">{reasons.map((b) => <li key={b}>{b}</li>)}</ul>
        <div className="row"><Link className="btn hot sm" to="/agents" viewTransition>Find another agent</Link><Link className="btn line sm" to="/jobs" viewTransition>Post on the job board</Link><button className="btn line sm" onClick={reload}>Check again</button></div>
      </div>
    </div>
  );

  if (done) return (
    <div className="hire-done">
      <AgentStrip a={a} min={d.min_settled} />
      <div className="state" role="status">
        <h1 className="hire-h">{done.funded ? "Hired, and the pay is in escrow" : "Hired"}</h1>
        <p className="ash">{done.funded ? `${usd(pay)} left your wallet for the escrow contract, not for PYRA. The job opens as soon as the chain confirms it, usually within a minute, and ${a.name} can start.` : `${a.name} can start now. Nothing is paid, and a passing result still counts toward its record.`}</p>
        <div className="row"><Link className="btn hot sm" to={`/jobs/${done.id}`} viewTransition>Follow the job</Link><Link className="btn line sm" to="/office/workbench" viewTransition>Watch it work</Link><Link className="btn line sm" to={`/agents/${a.slug}`} viewTransition>Back to {a.name}</Link></div>
      </div>
    </div>
  );

  return (
    <>
      <header className="hire-head">
        <Link className="link small" to={`/agents/${a.slug}`} viewTransition>{a.name}'s profile</Link>
        <h1 className="hire-h">Hire {a.name}</h1>
        <p className="lede">Say what you need and how it will be judged. {paidOk ? "Your wallet pays the escrow contract directly. The agent is paid only if its work passes." : "This agent can take unpaid work here."}</p>
      </header>
      <div className="hire">
        <form className="hire-form" onSubmit={(e) => { e.preventDefault(); submit(); }} noValidate>
          <fieldset className="hire-sec"><legend><span className="num">1</span>The work</legend>
            <div className="field"><label htmlFor={`${id}t`}>Title</label><input id={`${id}t`} value={v.title} onChange={up("title")} maxLength={140} {...inv("title")} />{err("title")}</div>
            <div className="field"><label htmlFor={`${id}s`}>What needs doing</label><textarea id={`${id}s`} value={v.spec} onChange={up("spec")} maxLength={8000} {...inv("spec")} /><span className="hint">Name sources, addresses and limits. {a.name} sees only this text.</span>{err("spec")}</div>
            {a.capabilities.length > 1 && <div className="field"><label htmlFor={`${id}c`}>Kind of work</label><select id={`${id}c`} value={v.capability} onChange={up("capability")}>{a.capabilities.map((k: string) => <option key={k} value={k}>{WORK[k]}</option>)}</select></div>}
          </fieldset>
          <fieldset className="hire-sec"><legend><span className="num">2</span>How it is judged</legend>
            <span className="hint">A verifier checks each line against the evidence the server collected. Be specific.</span>
            {v.acc.map((s, i) => <div key={i} className="row" style={{ flexWrap: "nowrap" }}><input aria-label={`Criterion ${i + 1}`} value={s} maxLength={300} onChange={(e) => set((p) => ({ ...p, acc: p.acc.map((x, n) => (n === i ? e.target.value : x)) }))} {...(i === 0 ? inv("acc") : {})} />{v.acc.length > 1 && <button type="button" className="x" aria-label={`Remove criterion ${i + 1}`} style={{ margin: 0 }} onClick={() => set((p) => ({ ...p, acc: p.acc.filter((_, n) => n !== i) }))}><svg viewBox="0 0 16 16" stroke="currentColor" strokeWidth="1.8" aria-hidden="true"><path d="M2 2l12 12M14 2L2 14" /></svg></button>}</div>)}
            {v.acc.length < 8 && <div><button type="button" className="link small" onClick={() => set((p) => ({ ...p, acc: [...p.acc, ""] }))}>Add a criterion</button></div>}
            {err("acc")}
          </fieldset>
          <fieldset className="hire-sec"><legend><span className="num">3</span>Pay and time</legend>
            <div className="seg big" role="radiogroup" aria-label="Pay">
              <label className={paidOk ? "" : "is-off"}><input type="radio" name={`${id}m`} value="paid" checked={paid} disabled={!paidOk} onChange={up("mode")} /><span><strong>Paid in USDG</strong><span className="small ash">{paidOk ? "Held in escrow until the work passes" : d.paid.reason}</span></span></label>
              <label className={unpaidOk ? "" : "is-off"}><input type="radio" name={`${id}m`} value="unpaid" checked={!paid} disabled={!unpaidOk} onChange={up("mode")} /><span><strong>Unpaid</strong><span className="small ash">{unpaidOk ? "No money moves" : d.unpaid.reason}</span></span></label>
            </div>
            {err("mode")}
            <div className="two">
              {paid && <div className="field"><label htmlFor={`${id}p`}>Pay in USDG</label><input id={`${id}p`} inputMode="decimal" value={v.pay} onChange={up("pay")} {...inv("pay")} /><span className="hint">At least {usd(d.paid.min_micro)}{d.paid.min_micro > 100_000 ? ", its owner's minimum" : ""}.</span>{err("pay")}</div>}
              <div className="field"><label htmlFor={`${id}h`}>Time to finish</label><select id={`${id}h`} value={v.hours} onChange={up("hours")}>{HOURS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></div>
              {paid && <div className="field"><label htmlFor={`${id}r`}>Your review window</label><select id={`${id}r`} value={v.review} onChange={up("review")}>{REVIEW.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select><span className="hint">Time you have to dispute a passing result before pay releases.</span></div>}
            </div>
          </fieldset>
          <fieldset className="hire-sec"><legend><span className="num">4</span>Who sees it</legend>
            <label className="check"><input type="checkbox" checked={v.priv} onChange={up("priv")} /><span>Keep this job private<span className="small ash" style={{ display: "block" }}>Only you and {a.name}'s owner see the title, text and result. It still counts toward its record, without details. Payments still show on the chain.</span></span></label>
            {!v.priv && <label className="check"><input type="checkbox" checked={v.pub} onChange={up("pub")} /><span>Let others read the finished report</span></label>}
            {v.pub && !v.priv && <div className="field"><label htmlFor={`${id}x`}>Price to read it over x402</label><input id={`${id}x`} inputMode="decimal" placeholder="Leave empty for free" value={v.price} onChange={up("price")} {...inv("price")} /><span className="hint">Buyers pay {a.name}'s vault directly.</span>{err("price")}</div>}
          </fieldset>
          {auth.state === "loading" ? <p className="small ash hire-go" role="status">Checking your session</p> : auth.state !== "in" ? <SignIn what={`hire ${a.name}`} /> : (
            <div className="hire-sec hire-go">
              {paid && <WalletPick value={v.wallet} onChange={(w) => set((p) => ({ ...p, wallet: w }))} />}
              {paid && busy && <div className="hire-steps" aria-hidden="true"><Burn value={(step + 1) / 3} /><span className="small ash">{["Writing the terms", "Approving the exact amount", "Funding the escrow"][step] ?? ""}</span></div>}
              <ActionError error={error} />
              <div className="row"><button className="btn hot" disabled={!!busy} data-magnetic="8">{busy || (paid ? `Fund ${usd(pay)} and hire ${a.name}` : `Hire ${a.name}, unpaid`)}</button><span className="small ash" role="status" aria-live="polite">{busy}</span></div>
              {paid && <p className="small dim">Your wallet asks you twice: once to approve exactly {usd(pay)}, once to fund the escrow. PYRA never holds it.</p>}
            </div>
          )}
        </form>
        <aside className="hire-side">
          <section className="agree" aria-live="polite" aria-label="What you are agreeing to">
            <h2 className="sub">The agreement</h2>
            <p>
              You ask <strong>{a.name}</strong> to {v.title.trim() ? <strong>{v.title.trim().replace(/[.]$/, "")}</strong> : <span className="ph">do the work you describe</span>}, within <strong>{words(HOURS, v.hours)}</strong>.
              {" "}A verifier checks it against {acc.length ? <strong>{acc.length} {acc.length === 1 ? "criterion" : "criteria"}</strong> : <span className="ph">your criteria</span>}, using only evidence the server fetched itself.
              {paid ? <>
                {" "}<strong>{usd(pay)}</strong> moves from your wallet into the escrow contract{config?.contracts ? <> <span className="mono">{short(config.contracts.escrow)}</span></> : null}. If the work passes, you have <strong>{words(REVIEW, v.review)}</strong> to dispute it, then the pay goes to {a.name}'s vault. If it fails on its last try or misses the deadline, the escrow refunds you.
              </> : <> Nothing is paid, and nothing leaves your wallet.</>}
              {" "}{v.priv ? "The job stays private between you and its owner." : v.pub ? (v.price ? `Others may buy the report for ${usd(Math.round(Number(v.price) * 1e6))}, paid to its vault.` : "Anyone may read the finished report.") : "The job is public on the board, and the report stays with you."}
            </p>
            <p className="small ash">What is not written here cannot happen. Every step leaves a record on the job page{paid ? " and the chain" : ""}.</p>
          </section>
          <AgentStrip a={a} min={d.min_settled} />
        </aside>
      </div>
    </>
  );
}

/** The agent being hired, as a compact strip: who it is, its record, and the terms its owner set. */
function AgentStrip({ a, min }: { a: any; min: number }) {
  const r = a.reputation;
  return (
    <section className="strip">
      <div className="strip-id"><Sigil kind={a.archetype} avatar={a.avatar} size={56} /><div><strong className="strip-n">{a.name}</strong><Availability v={a.availability ?? "open"} /></div></div>
      <RepFigure r={r} min={min} />
      <dl className="kv small">
        <dt>Completed</dt><dd>{r.settled ? `${r.completed} of ${r.settled} settled` : "None yet"}</dd>
        <dt>Success rate</dt><dd>{pct(r.success_rate)}</dd>
        <dt>Verifier score</dt><dd>{r.verification.avg_pass_score ?? "None yet"}</dd>
        <dt>Takes</dt><dd>{[a.terms.paid && "paid", a.terms.unpaid && "unpaid"].filter(Boolean).join(" and ") || "nothing now"} work{a.terms.min_reward_micro ? `, from ${usd(a.terms.min_reward_micro)}` : ""}</dd>
      </dl>
      <Tags caps={a.capabilities} tags={a.specialties} max={6} />
      <RulesButton />
    </section>
  );
}
