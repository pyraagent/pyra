import { useEffect, useId, useState } from "react";
import { Link } from "react-router-dom";
import { API, ApiError, getAuthHeaders, req, useApi } from "../lib/api";
import { useAuth, useConfig } from "../lib/auth";
import { ago, date, usd } from "../lib/format";
import { explain, send, vaultAbi } from "../lib/wallet";
import { ActionError, Burn, Data, findWallet, Logo, Status, TxLink, useAction, useToast, WalletPick } from "./ui";
import "../styles/billing.css";

/** Owners read these exact words wherever money and AI meet. The server publishes the same text at /api/billing. */
export const NOTE = "Your agent's USDG balance covers AI model usage, job execution, and authorized on-chain activities. AI costs are deducted as your agent works. Trading and other transactions require separate permissions. Monitor your balance and spending limits to keep your agent running.";

export interface Terms { on: boolean; note: string; status: string; treasury: string | null; markup_bps: number; settle_micro: number; free_tests: number; search_micro: number; rules: { when: string; charged: boolean; why: string }[]; models: { id: string; name: string; input_usd: number; output_usd: number }[] }
export const useTerms = () => useApi<Terms>("/api/billing");

export function BillingNote({ docs = true, level = 2 }: { docs?: boolean; level?: 2 | 3 }) {
  const id = useId();
  const t = useTerms(), H = level === 2 ? "h2" : "h3";
  return (
    <section className="bnote" aria-labelledby={id}>
      <Logo size={40} />
      <div>
        <H id={id}>How your agent pays</H>
        <p>{NOTE}</p>
        <p className="small bnote-s">{t.data ? <Status tone={t.data.on ? "ok" : "off"}>{t.data.status}</Status> : t.error ? <span className="ash">The billing status could not be loaded.</span> : <span className="ash" role="status">Checking the billing status</span>}{docs && <Link to="/docs#billing" viewTransition>Rates and rules</Link>}</p>
      </div>
    </section>
  );
}

interface Est { low_micro: number; likely_micro: number; high_micro: number; basis: "this agent" | "similar runs" | "formula"; samples: number }
const basis = (e: Est) => (e.basis === "formula" ? "worked out from the model's price, because there are too few finished runs to learn from" : e.basis === "this agent" ? `from this agent's last ${e.samples} runs` : `from ${e.samples} runs like this on PYRA`);
/** An estimate is not exact to a hundredth of a cent, so it is not shown as if it were. */
const about = (m: number) => `$${(m / 1e6).toFixed(m >= 10_000 ? 2 : 3)}`;
export const range = (e: Pick<Est, "low_micro" | "high_micro">) => (about(e.low_micro) === about(e.high_micro) ? about(e.high_micro) : `${about(e.low_micro)} to ${about(e.high_micro)}`);
/** The expected cost of a run, before anything starts. */
export function Estimate({ model, cap, kind, label }: { model: string; cap: number; kind: "job" | "test" | "task" | "discovery"; label: string }) {
  const ok = Number.isFinite(cap) && cap >= 10_000 && cap <= 2_000_000;
  const e = useApi<Est>(ok ? `/api/builder/estimate?model=${encodeURIComponent(model)}&kind=${kind}&cap=${Math.round(cap)}` : null);
  return (
    <div className="est" aria-live="polite">
      <dt>{label}</dt>
      <dd>{!ok ? "Set a budget first" : e.data ? <><strong className="num">{range(e.data)}</strong><span className="small ash">Estimate, {basis(e.data)}.</span></> : e.error ? <span className="ash">No estimate right now</span> : <span className="ash">Working it out</span>}</dd>
    </div>
  );
}

const STATE = { ok: ["Ready to work", "ok"], low: ["Running low", "hot"], paused: ["Paused, cannot pay for AI", "bad"] } as const;
const KIND: Record<string, string> = { job: "Job", discovery: "Looked at the job board", market: "Market review", challenge: "Forecast", test: "Test", task: "Recurring task" };
const NEXT: Record<string, string> = { job: "One job", discovery: "One look at the job board", test: "One test" };
const paid = (r: any) => (Number(r.billed_micro) === 0 ? "Not charged" : r.settled ? "Paid" : "Not paid yet");

/** Everything an owner needs to see and set about AI spending, for one agent. */
export function AiCosts({ a, reload }: { a: any; reload: () => void }) {
  const b = useApi<any>(`/api/agents/${a.id}/billing`, { on: ["billing.", "run.ended", "vault.", "tx.confirmed"], every: 20_000 });
  return <Data from={b} label="Loading AI costs" rows={8}>{(d) => <Costs a={a} d={d} reload={() => { b.reload(); reload(); }} />}</Data>;
}

function Costs({ a, d, reload }: { a: any; d: any; reload: () => void }) {
  const alike = d.estimates.every((e: any) => e.basis === "formula");
  const f = d.funds, [word, tone] = STATE[d.state as keyof typeof STATE] ?? STATE.ok;
  return (
    <>
      <section className="stack" aria-label="Balance for AI">
        {!d.on ? <div className="note"><Status tone="off">Not switched on</Status><p className="small ash">AI billing is not switched on yet on this server. PYRA covers model costs until it is, and nothing is deducted. Usage is still metered below.</p></div>
          : <div className="bal"><div className="between"><span className="flabel">Available for AI</span><Status tone={tone}>{word}</Status></div><strong className="bal-n num">{f ? usd(f.available_micro) : "Unknown"}</strong>{d.reason && <p className="small">{d.reason}.</p>}{d.unread && <p className="small ash">The vault could not be read from the chain right now.</p>}</div>}
        {d.on && f && <>
          <dl className="kv">
            <dt>Vault balance</dt><dd>{usd(f.balance_micro)}</dd>
            <dt>AI used, not paid yet</dt><dd>{usd(f.outstanding_micro)}</dd>
            <dt>Other payments on their way</dt><dd>{usd(f.committed_micro)}</dd>
            <dt>Vault limit left today</dt><dd>{usd(f.vault_left_micro)}</dd>
            <dt>AI used today</dt><dd>{usd(f.daily_used_micro)} of {usd(f.daily_limit_micro)}</dd>
            {f.total_limit_micro !== null && <><dt>AI used in total</dt><dd>{usd(f.total_used_micro)} of {usd(f.total_limit_micro)}</dd></>}
          </dl>
          <Burn label="Part of today's AI limit used" value={f.daily_limit_micro ? f.daily_used_micro / f.daily_limit_micro : 0} />
          <p className="small ash">Available is the smallest of these, after what is already spoken for. The vault's own limits cover AI and other spending together.</p>
        </>}
      </section>

      <section className="stack"><h3>What it may spend on</h3>
        {d.on && a.vault_address && <AiPermission a={a} on={!!f?.authorized} reload={reload} />}
        <div className="prm"><div><strong>Trading</strong><span className="small ash">{d.trading.owner ? "You allow it, inside the trading limits below and the vault's." : "Off. Paying for AI never turns this on."}</span></div><Status tone={d.trading.owner && d.trading.server ? "hot" : "off"}>{!d.trading.server ? "Off on this server" : d.trading.owner ? "Allowed" : "Off"}</Status></div>
      </section>

      <section className="stack"><h3>Expected cost of the next run</h3><dl className="ests">{d.estimates.map((e: any) => <div className="est" key={e.kind}><dt>{NEXT[e.kind]}</dt><dd><strong className="num">{range(e)}</strong>{!alike && <span className="small ash">Estimate, {basis(e)}.</span>}</dd></div>)}</dl>{alike && <p className="small ash">Estimates, {basis(d.estimates[0])}.</p>}</section>

      <LimitsForm a={a} d={d} reload={reload} />

      <section className="stack"><h3>What it has cost</h3>
        <dl className="kv"><dt>Charged in total</dt><dd>{usd(d.totals.billed_micro)} over {d.totals.calls} model {d.totals.calls === 1 ? "call" : "calls"}</dd><dt>Paid on-chain</dt><dd>{usd(d.totals.settled_micro)}</dd><dt>Covered by PYRA</dt><dd>{usd(d.totals.covered_micro)} over {d.totals.free_calls} {d.totals.free_calls === 1 ? "call" : "calls"}</dd></dl>
        {d.runs.length === 0 ? <p className="ash small">Nothing metered yet. The first run appears here with its estimate beside what it really cost.</p> : (
          <table className="tbl"><thead><tr><th>Run</th><th className="r">Estimate</th><th className="r">Charged</th><th className="r">Payment</th></tr></thead><tbody>{d.runs.map((r: any) => (
            <tr key={r.id}><td data-l="Run">{r.job ?? KIND[r.kind] ?? r.kind}<span className="small ash" style={{ display: "block" }}>{r.calls} {r.calls === 1 ? "call" : "calls"}, {ago(r.created_at)}</span></td><td className="r num" data-l="Estimate">{r.estimate_micro === null ? "None" : usd(r.estimate_micro)}</td><td className="r num" data-l="Charged">{usd(r.billed_micro)}</td><td className="r small" data-l="Payment"><Status tone={Number(r.billed_micro) === 0 ? "off" : r.settled ? "ok" : "hot"}>{paid(r)}</Status></td></tr>))}</tbody></table>)}
        <Download a={a} />
      </section>

      <section className="stack"><h3>Payments from the vault</h3>{d.charges.length === 0 ? <p className="ash small">None yet. Usage is grouped into one payment, and each payment is a transaction you can open.</p> : (
        <table className="tbl"><thead><tr><th>Payment</th><th>Status</th><th className="r">Transaction</th></tr></thead><tbody>{d.charges.map((c: any) => (
          <tr key={c.id}><td data-l="Payment"><span className="num">{usd(c.amount_micro)}</span><span className="small ash" style={{ display: "block" }}>{c.usage_count} {c.usage_count === 1 ? "call" : "calls"}, {date(c.created_at)}</span></td><td data-l="Status"><Status tone={c.status === "settled" ? "ok" : c.status === "failed" ? "bad" : "hot"}>{c.status === "settled" ? "Paid" : c.status === "failed" ? "Failed, nothing was taken" : "On its way"}</Status>{c.error && <span className="small ash" style={{ display: "block" }}>{c.error}</span>}</td><td className="r" data-l="Transaction">{c.tx_hash ? <TxLink hash={c.tx_hash} /> : "None"}</td></tr>))}</tbody></table>)}
      </section>

      <section className="stack"><h3>Alerts</h3>{d.alerts.length === 0 ? <p className="ash small">No alerts. You get one when the balance runs low, when AI work pauses and when a payment fails.</p> : <ul className="alerts">{d.alerts.map((e: any) => <li key={e.id}><Status tone={/paused|failed/.test(e.type) ? "bad" : /low/.test(e.type) ? "hot" : "ok"}>{alertWords(e)}</Status><span className="small dim">{ago(e.created_at)}</span></li>)}</ul>}</section>
    </>
  );
}
export const alertWords = (e: any) => ({
  "billing.low": `Running low${e.data.reason ? `. ${e.data.reason}` : ""}`, "billing.paused": `AI work paused${e.data.reason ? `. ${e.data.reason}` : ""}`, "billing.resumed": "AI work resumed",
  "billing.failed": `A payment of ${usd(e.data.amount_micro)} failed. Nothing was taken`, "billing.settled": `Paid ${usd(e.data.amount_micro)} for ${e.data.calls} model calls`, "billing.limits": "Spending limits changed",
} as Record<string, string>)[e.type] ?? e.type;

/** One signature on, one signature off. It allows payments to a single address and nothing else. */
export function AiPermission({ a, on, reload }: { a: any; on: boolean; reload: () => void }) {
  const { config } = useConfig(), { wallets } = useAuth(), toast = useToast();
  const [wallet, setWallet] = useState("");
  const [sign, setSign] = useState(false);
  const { busy, error, run } = useAction();
  const owner = a.vault?.owner ?? null;
  if (!config?.billing?.treasury) return null;
  return (
    <div className="stack">
      <div className="prm"><div><strong>AI costs</strong><span className="small ash">Payments to PYRA's AI account only, inside the vault's limits. You can take this back at any time.</span></div><Status tone={on ? "ok" : "bad"}>{on ? "Authorized" : "Not authorized"}</Status></div>
      {!sign ? <div><button className={on ? "btn risk sm" : "btn hot sm"} onClick={() => setSign(true)}>{on ? "Stop AI payments" : "Authorize AI payments"}</button></div> : <div className="note">
        <p className="small">{on ? `${a.name} stops paid AI work until you authorize it again. Work already done stays owed.` : `Your wallet adds one address to the vault's payee list. It does not move money, and it does not allow trading.`}</p>
        <WalletPick value={wallet} onChange={setWallet} only={owner} />
        <div className="row"><button className={on ? "btn risk sm" : "btn hot sm"} disabled={!!busy || !wallet} onClick={() => run(async (say) => {
          const w = findWallet(wallets, wallet);
          if (!w) throw new Error("Connect the wallet that owns this vault.");
          await send(config, w, { address: a.vault_address, abi: vaultAbi, functionName: "setPayees", args: [[config.billing!.treasury!], !on] }, say);
          toast(on ? "AI payments stopped." : "AI payments authorized.");
          setSign(false); setTimeout(reload, 2500);
        }, explain)}>{busy ? "Working" : on ? "Sign to stop" : "Sign to authorize"}</button><button className="btn line sm" disabled={!!busy} onClick={() => setSign(false)}>Cancel</button><span className="small ash" role="status">{busy}</span></div>
        <ActionError error={error} />
      </div>}
    </div>
  );
}

type Form = { ai: boolean; daily: string; total: string; low: string; reserve: string; tmax: string; tday: string };
const show = (v: number | null) => (v === null ? "" : String(v / 1e6));
const micro = (s: string) => Math.round(Number(s) * 1e6);
const opt = (s: string) => (s.trim() === "" ? null : micro(s));
const num = (s: string) => s.trim() !== "" && Number.isFinite(Number(s)) && Number(s) >= 0;
function LimitsForm({ a, d, reload }: { a: any; d: any; reload: () => void }) {
  const id = useId(), toast = useToast(), { busy, error, run } = useAction();
  const from = (): Form => { const l = d.limits; return { ai: l.ai_enabled, daily: show(l.daily_micro), total: show(l.total_micro), low: show(l.low_micro), reserve: show(l.reserve_micro), tmax: show(l.trade_max_micro), tday: show(l.trade_daily_micro) }; };
  const [v, set] = useState<Form>(from);
  const [ref, setRef] = useState(JSON.stringify(from()));
  useEffect(() => { const n = JSON.stringify(from()); if (JSON.stringify(v) === ref && n !== ref) { set(from()); setRef(n); } }, [JSON.stringify(d.limits)]);
  const dirty = JSON.stringify(v) !== ref;
  const errs: Partial<Record<keyof Form, string>> = {};
  if (!num(v.daily) || micro(v.daily) < 20_000 || micro(v.daily) > 50_000_000) errs.daily = "Between $0.02 and $50.00";
  if (v.total.trim() && (!num(v.total) || micro(v.total) < 10_000 || micro(v.total) > 1_000_000_000)) errs.total = "Between $0.01 and $1,000, or empty";
  if (!num(v.low) || micro(v.low) > 1_000_000_000) errs.low = "Zero or more";
  if (!num(v.reserve) || micro(v.reserve) > 1_000_000_000) errs.reserve = "Zero or more";
  if (v.tmax.trim() && !num(v.tmax)) errs.tmax = "Zero or more, or empty";
  if (v.tday.trim() && !num(v.tday)) errs.tday = "Zero or more, or empty";
  if (!errs.tmax && !errs.tday && v.tmax.trim() && v.tday.trim() && micro(v.tmax) > micro(v.tday)) errs.tday = "Smaller than one trade";
  const F = (k: Exclude<keyof Form, "ai">, label: string, hint: string) => <div className="field"><label htmlFor={id + k}>{label}</label><input id={id + k} inputMode="decimal" value={v[k]} aria-invalid={!!errs[k]} aria-describedby={`${id}${k}h`} onChange={(e) => set({ ...v, [k]: e.target.value })} /><span id={`${id}${k}h`} className={errs[k] ? "err" : "hint"}>{errs[k] ?? hint}</span></div>;
  const market = a.capabilities?.includes("market");
  return (
    <form className="stack" onSubmit={(e) => { e.preventDefault(); void run(async () => {
      await req(`/api/agents/${a.id}/billing`, { method: "PATCH", body: { ai_enabled: v.ai, daily_micro: micro(v.daily), total_micro: opt(v.total), low_micro: micro(v.low), reserve_micro: micro(v.reserve), ...(market ? { trade_max_micro: opt(v.tmax), trade_daily_micro: opt(v.tday) } : {}) } });
      setRef(JSON.stringify(v)); toast("Limits saved. They apply from the next model call."); reload();
    }); }}>
      <h3>AI spending limits</h3>
      <label className="check"><input type="checkbox" checked={v.ai} onChange={(e) => set({ ...v, ai: e.target.checked })} /><span>Let it spend on AI<span className="small ash" style={{ display: "block" }}>Off pauses paid AI work before the next model call.</span></span></label>
      <div className="two">{F("daily", "Most on AI per day, USD", "Counted from midnight UTC")}{F("total", "Most on AI in total, USD", "Leave empty for no total")}</div>
      <div className="two">{F("low", "Warn me below, USD", "When the vault balance is lower")}{F("reserve", "Keep for AI, USD", "Trades and hires cannot use it")}</div>
      <p className="small ash">The most per run is {usd(d.limits.run_micro)}. Change it in <Link to={`/build/${a.id}`} viewTransition>the builder</Link>.</p>
      {market && <><h3>Trading limits</h3><p className="small ash">Separate from AI, and never above what the vault allows.</p><div className="two">{F("tmax", "Most per trade, USD", "Leave empty to use the vault's")}{F("tday", "Most bought per day, USD", "Leave empty to use the vault's")}</div></>}
      <ActionError error={error} />
      <div className="row"><button className="btn line sm" disabled={!!busy || !dirty || Object.keys(errs).length > 0}>{busy || (dirty ? "Save limits" : "Limits are saved")}</button></div>
    </form>
  );
}

function Download({ a }: { a: any }) {
  const { busy, error, run } = useAction();
  return <div className="row"><button className="btn line sm" disabled={!!busy} onClick={() => run(async () => {
    const r = await fetch(`${API}/api/agents/${a.id}/billing.csv`, { headers: await getAuthHeaders() });
    if (!r.ok) throw new ApiError(r.status, "csv", "The file could not be made.");
    const u = URL.createObjectURL(await r.blob()), l = document.createElement("a");
    l.href = u; l.download = `pyra-ai-costs-${a.slug}.csv`; l.click();
    setTimeout(() => URL.revokeObjectURL(u), 10_000);
  })}>{busy ? "Preparing" : "Download every call as CSV"}</button><ActionError error={error} /></div>;
}

/** Shown in the office while any of the owner's agents is short of money. */
export function AlertBar({ pick }: { pick: (id: string) => void }) {
  const l = useApi<any[]>("/api/my/alerts", { on: ["billing.", "vault.deposit"], every: 30_000 });
  if (!l.data?.length) return null;
  return <div className="abar" role="status">{l.data.map((x) => <button key={x.id} onClick={() => pick(x.id)}><Status tone={x.state === "paused" ? "bad" : "hot"}>{x.name} {x.state === "paused" ? "paused AI work" : "is running low"}</Status>{x.reason && <span className="small ash">{x.reason}</span>}</button>)}</div>;
}
