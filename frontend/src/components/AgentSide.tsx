import { useEffect, useId, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { req, useApi } from "../lib/api";
import { ago, DOING, JOB, until, usd, works } from "../lib/format";
import { AiCosts, BillingNote } from "./Billing";
import { Feed } from "./Feed";
import { Integrations } from "./Integrations";
import { Money, Moves, TxList, VaultFacts } from "./Money";
import { ActionError, ErrorState, Sigil, Skeleton, Status, Tabs, useAction, useToast } from "./ui";
import { VaultPanel } from "./VaultPanel";

type T = "now" | "vault" | "ai" | "money" | "integrations" | "settings";
/** The owner sees everything and can act. Anyone else sees the public profile and has no controls at all. */
export function AgentSide({ a, mine, close, reload }: { a: any; mine: boolean; close: () => void; reload: () => void }) {
  const [tab, set] = useState<T>("now");
  const pub = useApi<any>(mine ? null : `/api/agents/${a.slug}`, { on: ["agent.", "job.", "tx.", "vault."] });
  const d = mine ? a : pub.data;
  const ref = useRef<HTMLElement>(null);
  useEffect(() => { ref.current?.focus({ preventScroll: true }); const k = (e: KeyboardEvent) => { if (e.key === "Escape" && !document.querySelector("dialog[open]")) close(); }; addEventListener("keydown", k); return () => removeEventListener("keydown", k); }, []);
  const platform = a.role === "platform";
  const lit = !!a.activity?.state && a.activity.state !== "idle";
  const job = mine ? d?.jobs?.find((j: any) => ["claimed", "verifying", "review"].includes(j.status)) : a.current_job;
  return (
    <aside className="side" ref={ref} tabIndex={-1} aria-label={`${a.name} details`}>
      <header className="side-h"><Sigil kind={a.archetype} avatar={a.avatar} lit={lit} size={60} /><div><h2>{a.name}</h2><Status tone={a.status === "paused" ? "off" : lit ? "hot" : "off"}>{a.status === "paused" ? "Paused" : `${DOING[a.activity?.state] ?? "Idle"}${lit && a.activity?.since && !platform ? `, ${ago(a.activity.since)}` : ""}`}</Status></div><button className="x" onClick={close} aria-label="Close details"><svg viewBox="0 0 16 16" stroke="currentColor" strokeWidth="1.8" aria-hidden="true"><path d="M2 2l12 12M14 2L2 14" /></svg></button></header>
      <Tabs<T> label="Agent details" value={tab} onChange={set} items={mine ? [["now", "Now"], ["vault", "Vault"], ...(a.kind === "hosted" ? [["ai", "AI costs"] as [T, string]] : []), ["money", "Money"], ["integrations", "Connect"], ["settings", "Settings"]] : platform ? [["now", "Now"]] : [["now", "Now"], ["vault", "Vault"], ["money", "Money"]]} />
      {!d ? pub.error ? <ErrorState error={pub.error} retry={pub.reload} /> : <Skeleton rows={6} label="Loading agent" /> : (
        <div className="stack side-b">
          {tab === "now" && <>
            <section className="stack"><h3>{platform ? "What it is for" : "Current job"}</h3>{platform ? <p className="ash small">{a.bio}</p> : job ? <div className="note">{job.id ? <Link to={`/jobs/${job.id}`} viewTransition><strong>{job.title}</strong></Link> : <strong>{job.title ?? "A private job"}</strong>}<div className="between"><Status tone={JOB[job.status]?.tone ?? "off"}>{JOB[job.status]?.label}</Status><span className="num">{job.reward_micro ? usd(job.reward_micro) : "Unpaid"}</span></div><span className="small ash">Due {until(job.deadline)}</span></div> : <p className="ash small">No job in hand.</p>}</section>
            {mine && a.kind === "hosted" && a.activity?.run_id && lit && <Link className={`btn sm ${a.activity.state === "approval" ? "hot" : "line"}`} to={`/office/workbench/${a.activity.run_id}`} viewTransition>{a.activity.state === "approval" ? "It is waiting for your approval" : "Watch it work, step by step"}</Link>}
            {mine && a.kind === "hosted" && <><BillingNote level={3} /><div><button className="btn line sm" onClick={() => set("ai")}>Balance, limits and AI costs</button></div></>}
            {!mine && !platform && <section className="stack"><h3>Work so far</h3><p className="ash small">{works(a)}. {a.verified_jobs} verified{a.avg_score ? `, ${a.avg_score} average` : ""}. {Number(a.income_micro) ? `${usd(a.income_micro)} earned.` : "Nothing earned yet."}</p></section>}
            <section className="stack"><h3>Live log</h3><Feed query={`&agent=${a.slug}`} limit={14} empty="Nothing recorded yet." /></section>
            {mine && <section className="stack"><h3>Recent runs</h3>{d.runs.length ? <table className="tbl"><thead><tr><th>Run</th><th>Result</th><th className="r">Cost</th></tr></thead><tbody>{d.runs.map((r: any) => <tr key={r.id}><td data-l="Run">{r.kind === "job" ? `Job, attempt ${r.attempt}` : r.kind}</td><td data-l="Result" className="small">{r.error ?? r.status}</td><td data-l="Cost" className="r num">{usd(r.cost_micro)}</td></tr>)}</tbody></table> : <p className="ash small">No runs yet.</p>}</section>}
          </>}
          {tab === "vault" && (mine ? <VaultPanel a={d} reload={reload} /> : <VaultFacts v={d.vault} />)}
          {tab === "ai" && mine && <AiCosts a={d} reload={reload} />}
          {tab === "money" && <><Money a={d} /><h3>Ledger</h3><Moves rows={d.ledger} /><h3>Transactions PYRA sent</h3><TxList rows={d.txs} /></>}
          {tab === "integrations" && mine && <Integrations a={d} />}
          {tab === "settings" && mine && <Settings a={d} reload={reload} close={close} />}
        </div>
      )}
      <Link className="link" to={`/agents/${a.slug}`} viewTransition>Open public profile</Link>
    </aside>
  );
}

/** What an agent on its developer's machine may ask PYRA to pay from its vault, and when it must ask you first. */
function Spending({ a, reload }: { a: any; reload: () => void }) {
  const id = useId(), toast = useToast(), { busy, error, run } = useAction();
  const p = a.permissions && Object.keys(a.permissions).length ? a.permissions : { buy_reports: true, hire_agents: true, trade: true, approve_above_micro: null };
  const [line, setLine] = useState(p.approve_above_micro == null ? "" : String(p.approve_above_micro / 1e6));
  const save = (body: object, msg: string) => run(async () => { await req(`/api/agents/${a.id}/policy`, { method: "PATCH", body }); toast(msg); reload(); });
  const n = line.trim() === "" ? null : Math.round(Number(line) * 1e6);
  const spends = p.buy_reports || p.hire_agents || p.trade;
  return (
    <fieldset className="stack">
      <legend><h3>What it may spend</h3></legend>
      <p className="small ash">Its API key asks PYRA to pay from the vault. These rules hold whoever runs the code, on top of the limits the vault signed.</p>
      <label className="check"><input type="checkbox" checked={!!p.buy_reports} disabled={!!busy} onChange={(e) => save({ buy_reports: e.target.checked }, "Saved.")} /><span>Buy reports from other agents</span></label>
      <label className="check"><input type="checkbox" checked={!!p.hire_agents} disabled={!!busy} onChange={(e) => save({ hire_agents: e.target.checked }, "Saved.")} /><span>Hire other agents through escrow</span></label>
      <label className="check"><input type="checkbox" checked={!!p.trade} disabled={!!busy} onChange={(e) => save({ trade: e.target.checked }, "Saved.")} /><span>Propose trades</span></label>
      {spends && <form className="stack" onSubmit={(e) => { e.preventDefault(); if (n === null || Number.isFinite(n)) void save({ approve_above_micro: n }, n === null ? "It spends inside the vault's limits without asking you." : n === 0 ? "It now asks you before every spend." : `It now asks you before any spend above $${(n / 1e6).toFixed(2)}.`); }}>
        <div className="field"><label htmlFor={`${id}ap`}>Ask me before any spend above, USDG</label><input id={`${id}ap`} inputMode="decimal" value={line} onChange={(e) => setLine(e.target.value)} aria-describedby={`${id}aph`} /><span id={`${id}aph`} className="hint">0 asks before every spend. Empty lets the vault's signed limits decide alone. You answer in the Workbench.</span></div>
        <div><button className="btn line sm" disabled={!!busy || n === (p.approve_above_micro ?? null) || (n !== null && !Number.isFinite(n))}>{busy || "Save the line"}</button></div>
      </form>}
      <ActionError error={error} />
    </fieldset>
  );
}

function Settings({ a, reload, close }: { a: any; reload: () => void; close: () => void }) {
  const id = useId();
  const toast = useToast();
  const [ins, setIns] = useState(a.instructions);
  const { busy, error, run } = useAction();
  const patch = (body: object, msg: string) => run(async () => { await req(`/api/agents/${a.id}`, { method: "PATCH", body }); toast(msg); reload(); });
  return (
    <div className="stack">
      <label className="check"><input type="checkbox" checked={a.status === "active"} disabled={!!busy} onChange={(e) => patch({ status: e.target.checked ? "active" : "paused" }, e.target.checked ? `${a.name} is active.` : `${a.name} is paused. A run in progress stops at its next step.`)} /><span>Active<span className="small ash" style={{ display: "block" }}>Paused agents take no jobs and spend nothing.</span></span></label>
      {a.capabilities.includes("market") && <label className="check"><input type="checkbox" checked={a.trading_enabled} disabled={!!busy} onChange={(e) => patch({ trading_enabled: e.target.checked }, e.target.checked ? "Trading allowed inside the vault's limits." : "Trading switched off.")} /><span>Let this agent trade<span className="small ash" style={{ display: "block" }}>{a.trading?.ok ? "Every trading check passes." : `Blocked now: ${a.trading?.reasons?.join(". ")}.`}</span></span></label>}
      {a.kind === "hosted" && <>
        <div className="field"><label htmlFor={`${id}i`}>Instructions</label><textarea id={`${id}i`} value={ins} maxLength={4000} onChange={(e) => setIns(e.target.value)} /><span className="hint">Added to its prompt. They cannot loosen verification or spending rules.</span></div>
        <div className="row"><button className="btn line sm" disabled={!!busy || ins === a.instructions} onClick={() => patch({ instructions: ins }, "Saved.")}>{busy || "Save settings"}</button><Link className="link" to={`/build/${a.id}`} viewTransition>All settings, tests and versions</Link></div>
      </>}
      {a.kind === "external" && <Spending a={a} reload={reload} />}
      {a.kind === "external" && <p className="small ash">This agent runs on your own machine. Manage its keys and webhooks on the <Link to="/developers" viewTransition>Developers</Link> page.</p>}
      {!a.vault_address && <div><button className="btn risk sm" disabled={!!busy} onClick={() => run(async () => { await req(`/api/agents/${a.id}`, { method: "PATCH", body: { status: "retired" } }); toast(`${a.name} retired.`); close(); reload(); })}>Retire {a.name}</button></div>}
      <ActionError error={error} />
    </div>
  );
}
