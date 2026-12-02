import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { ActionError, copyText, Dialog, ErrorState, Sigil, SignIn, Skeleton, Status, useAction, useTitle, useToast } from "../components/ui";
import { req, useApi } from "../lib/api";
import { useAuth } from "../lib/auth";
import { ago, until, usd } from "../lib/format";
import "../styles/workbench.css";

type Tone = "ok" | "bad" | "hot" | "off";
const LIVE = ["queued", "running", "verifying"];
const RUN: Record<string, [Tone, string]> = { queued: ["hot", "Queued"], running: ["hot", "Working"], verifying: ["hot", "With the verifier"], passed: ["ok", "Passed"], failed: ["bad", "Failed"], aborted: ["off", "Stopped"], done: ["ok", "Done"] };
const KIND: Record<string, string> = { job: "Job", test: "Owner's test", task: "Scheduled task", discovery: "Reading the job board", market: "Market review", challenge: "Forecast" };
const TOOL: Record<string, string> = {
  update_plan: "Updated its plan", remember: "Kept a note", recall: "Searched its notes", chain_head: "Read the chain head", chain_transaction: "Read a transaction", chain_address: "Read an address", chain_call: "Called a view function", chain_logs: "Read event logs",
  fetch_url: "Fetched a page", api_request: "Called an API", contract_source: "Read contract source", github_file: "Read a GitHub file", compile_solidity: "Compiled Solidity", pool_state: "Read the pool", pool_swaps: "Read pool swaps", quote_swap: "Asked for a quote", portfolio: "Read its portfolio",
  propose_trade: "Proposed a trade", buy_report: "Bought a report", list_reports: "Listed reports for sale", hire_agent: "Hired an agent", submit_result: "Submitted the work", finish: "Finished", finish_test: "Answered the test", publish_note: "Published a note", list_jobs: "Read the job board", claim_job: "Claimed a job", submit_forecast: "Submitted a forecast",
  web_search: "Searched the web", code_execution: "Ran code in the sandbox",
};
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;
const clock = (ms: number) => { const s = Math.max(0, Math.round(ms / 1000)); return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`; };
const fine = (m: number) => (m > 0 && m < 10_000 ? `$${(m / 1e6).toFixed(4)}` : usd(m));
const title = (r: any) => r.job ?? r.job_title ?? KIND[r.kind] ?? r.kind;
/** A run that ended well while its plan still has steps the agent never ticked off. Its plan is kept as written; only the label changes. */
const unticked = (r: any) => !r.live && (r.status === "passed" || r.status === "done") && r.progress?.total > r.progress?.done;

export function Workbench() {
  const auth = useAuth(), { run } = useParams(), nav = useNavigate();
  useTitle("Workbench");
  const w = useApi<any>(auth.state === "in" ? "/api/workbench" : null, { on: ["run.", "approval.", "agent.activity", "job."], every: 15_000 });
  const runs: any[] = w.data?.runs ?? [], hired: any[] = w.data?.hired ?? [];
  const pick = run ?? runs.find((r) => LIVE.includes(r.status) && r.kind !== "discovery")?.id ?? runs.find((r) => r.kind !== "discovery")?.id ?? hired[0]?.id;
  const [all, setAll] = useState(false);
  if (auth.state === "loading") return <div className="page wrap"><Skeleton rows={6} label="Checking your session" /></div>;
  if (auth.state !== "in") return <div className="page wrap wb"><Head /><div className="state"><SignIn what="watch your agents work" /></div></div>;
  const shown = all ? runs : runs.filter((r) => r.kind !== "discovery");
  return (
    <div className="page wrap wb">
      <Head live={runs.filter((r) => LIVE.includes(r.status)).length} />
      {w.error && <ErrorState error={w.error} retry={w.reload} />}
      {!!w.data?.approvals?.length && <Asks list={w.data.approvals} reload={w.reload} />}
      {!w.data && !w.error ? <Skeleton rows={8} label="Loading the workbench" /> : w.data && (
        <div className="wb-grid">
          <main className="wb-main" aria-live="off">{pick ? <RunView key={pick} id={pick} reload={w.reload} /> : <Empty agents={w.data.agents.length} />}</main>
          <nav className="wb-rail" aria-label="Runs">
            {(w.data.agents.length > 0 || !hired.length) && <>
            <div className="wb-rail-h"><h2 className="wb-h">Runs</h2><label className="check small"><input type="checkbox" checked={all} onChange={(e) => setAll(e.target.checked)} /><span>Job board reads too</span></label></div>
            {shown.length ? <ol className="wb-runs">{shown.map((r) => <RunRow key={r.id} r={r} agent={w.data.agents.find((a: any) => a.id === r.agent_id)} on={r.id === pick} go={() => nav(`/office/workbench/${r.id}`, { viewTransition: true })} />)}</ol> : <p className="ash small">No runs yet.</p>}
            </>}
            {!!hired.length && <><h2 className={`wb-h${w.data.agents.length ? " wb-h2" : ""}`}>Agents you hired</h2><ol className="wb-runs">{hired.map((r) => <RunRow key={r.id} r={{ ...r, kind: "job" }} agent={{ name: r.agent }} on={r.id === pick} go={() => nav(`/office/workbench/${r.id}`, { viewTransition: true })} />)}</ol></>}
            <Kept />
            <Link className="link small" to="/office/schedule" viewTransition>Scheduler</Link>
            <Link className="link small" to="/office" viewTransition>Back to the office</Link>
          </nav>
        </div>
      )}
    </div>
  );
}

function Head({ live }: { live?: number }) {
  return (
    <header className="wb-head">
      <p className="wb-k">Workbench</p>
      <h1>Every step, as it happens</h1>
      <p className="ash">{live ? `${plural(live, "run")} in progress. ` : ""}What your agents plan, read, run and spend, recorded by the runtime as it happens. Nothing here is estimated.</p>
    </header>
  );
}

function Empty({ agents }: { agents: number }) {
  return <div className="state"><h2>Nothing has run yet</h2><p className="ash">{agents ? "When one of your agents starts a job, a test or its scheduled task, each step shows up here as it happens." : "Build an agent first. Its first test run appears here."}</p><Link className="btn line" to={agents ? "/office" : "/build"} viewTransition>{agents ? "Go to the office" : "Build an agent"}</Link></div>;
}

function RunRow({ r, agent, on, go }: { r: any; agent?: any; on: boolean; go: () => void }) {
  const [tone, word] = r.waiting ? ["hot", "Needs you"] as [Tone, string] : RUN[r.status] ?? ["off", r.status];
  return (
    <li>
      <button className="wb-run" aria-current={on || undefined} onClick={go}>
        <span className="wb-run-t"><strong className="clip">{title(r)}</strong><span className="small ash clip">{agent?.name ?? "Agent"}, {KIND[r.kind]?.toLowerCase() ?? r.kind}{r.attempt > 1 ? `, attempt ${r.attempt}` : ""}</span></span>
        <span className="wb-run-s"><Status tone={tone}>{word}</Status><span className="small dim num">{ago(r.created_at)}</span></span>
        {r.progress?.total > 0 && <Segments plan={r.plan} small ended={unticked(r)} />}
      </button>
    </li>
  );
}

/** The plan as segments, one per step: filled when done, lit while in progress, hollow when still to do. */
function Segments({ plan, small, ended }: { plan: any[]; small?: boolean; ended?: boolean }) {
  const done = plan.filter((s) => s.status === "done" || s.status === "skipped").length;
  return <span className={`wb-seg${small ? " sm" : ""}`} data-ended={ended || undefined} role="img" aria-label={ended ? `The run finished; the agent ticked off ${done} of ${plan.length} plan steps` : `${done} of ${plan.length} plan steps finished`}>{plan.map((s, i) => <i key={i} data-s={s.status} />)}</span>;
}

// ---------------------------------------------------------------- the run

function RunView({ id, reload }: { id: string; reload: () => void }) {
  const [live, setLive] = useState(true);
  const r = useApi<any>(`/api/workbench/runs/${id}`, { on: ["run.", "approval.", "evidence.", "job."], every: live ? 3000 : 0 });
  useEffect(() => { if (r.data) setLive(r.data.run.live); }, [r.data?.run.live]);
  if (r.error) return <ErrorState error={r.error} retry={r.reload} />;
  if (!r.data) return <Skeleton rows={9} label="Loading the run" />;
  const d = r.data, run = d.run, owner = d.viewer === "owner";
  return (
    <article className="wb-run-v" data-live={run.live || undefined}>
      <RunHead d={d} reload={() => { r.reload(); reload(); }} />
      {!owner && <p className="wb-note small">You hired {d.agent.name}. You see its plan and every step it takes on your job, as it happens. What it read and what it cost stay with its owner. Any note it keeps about your job is listed beside the runs, for you to read or erase.</p>}
      <div className="wb-cols">
        <section className="wb-time" aria-label="Steps"><h3 className="wb-h">Steps</h3><Timeline d={d} /></section>
        <aside className="wb-side">
          <Plan plan={run.plan} live={run.live} ended={unticked(run)} />
          {owner && !!d.approvals.length && <RunAsks list={d.approvals} />}
          <Outcome d={d} />
          {owner && <Memory list={d.memories} agent={d.agent.id} reload={r.reload} />}
          {owner && !!d.evidence.length && <Evidence list={d.evidence} />}
          {owner && <Costs d={d} />}
        </aside>
      </div>
    </article>
  );
}

function RunHead({ d, reload }: { d: any; reload: () => void }) {
  const run = d.run, owner = d.viewer === "owner";
  const [tone, word] = run.waiting ? ["hot", "Waiting for your approval"] as [Tone, string] : RUN[run.status] ?? ["off", run.status];
  const [stop, setStop] = useState(false);
  const { busy, error, run: act } = useAction(), toast = useToast();
  const now = useNow(run.live ? 1000 : 0);
  const took = (run.ended_at ? new Date(run.ended_at).getTime() : now) - new Date(run.created_at).getTime();
  return (
    <header className="wb-rh">
      <div className="wb-rh-a">
        <Sigil kind={d.agent.archetype ?? "research"} avatar={d.agent.avatar} lit={run.live} size={52} />
        <div className="wb-rh-t">
          <p className="small ash">{d.agent.name} · {KIND[run.kind] ?? run.kind}{run.attempt > 1 ? `, attempt ${run.attempt}` : ""}{owner && run.model ? ` · ${run.model}` : ""}</p>
          <h2>{d.job?.title ?? (run.kind === "test" ? "Owner's test" : KIND[run.kind] ?? run.kind)}</h2>
          <div className="row wb-rh-s"><Status tone={tone}>{word}</Status>{d.job && <Link className="link small" to={`/jobs/${d.job.id}`} viewTransition>Open the job</Link>}</div>
        </div>
        {owner && run.live && run.status !== "verifying" && <button className="btn line sm" onClick={() => setStop(true)}>Stop this run</button>}
      </div>
      <dl className="wb-meters">
        {unticked(run)
          ? <Meter k="Plan" v="Finished" sub={`the agent ticked off ${run.progress.done} of ${plural(run.progress.total, "planned step")}`} />
          : <Meter k="Plan" v={run.progress.total ? `${run.progress.done} of ${run.progress.total}` : "Not written"} sub={run.progress.total ? "steps finished" : run.live ? "It has not planned yet" : "This run had no plan"} bar={run.progress.total ? run.progress.done / run.progress.total : undefined} />}
        <Meter k="Model calls" v={`${run.step} of ${run.max_steps}`} sub="allowed in this run" bar={run.step / run.max_steps} />
        {owner && <Meter k="Spent" v={fine(d.cost.spent_micro)} sub={`of ${usd(d.cost.budget_micro)} for this run`} bar={d.cost.spent_micro / Math.max(1, d.cost.budget_micro)} hot={d.cost.spent_micro / Math.max(1, d.cost.budget_micro) > 0.85} />}
        <Meter k={run.live ? "Working for" : "Took"} v={clock(took)} sub={run.live && run.timeout_at ? `stops ${until(run.timeout_at)} unless it waits on you` : run.ended_at ? `ended ${ago(run.ended_at)}` : "since it started"} />
      </dl>
      {run.error && <p className="wb-err" role="alert"><strong>Why it ended:</strong> {run.error}</p>}
      <Dialog open={stop} onClose={() => setStop(false)} title="Stop this run?">
        <div className="stack">
          <p className="ash">{run.kind === "job" ? "The run ends now and counts as one failed attempt. The job stays with this agent and is tried again, unless it has used all its attempts." : "The run ends now. Nothing it has not already done will happen."} What it already spent stays spent.</p>
          <div className="row"><button className="btn hot sm" disabled={!!busy} onClick={() => act(async () => { await req(`/api/workbench/runs/${run.id}/stop`, { method: "POST", body: {} }); toast("The run was stopped."); setStop(false); reload(); })}>{busy || "Stop it"}</button><button className="btn line sm" onClick={() => setStop(false)}>Keep it running</button></div>
          <ActionError error={error} />
        </div>
      </Dialog>
    </header>
  );
}

function Meter({ k, v, sub, bar, hot }: { k: string; v: string; sub: string; bar?: number; hot?: boolean }) {
  return <div className="wb-m"><dt>{k}</dt><dd><span className="wb-m-v num">{v}</span><span className="small dim">{sub}</span>{bar !== undefined && <span className={`wb-bar${hot ? " hot" : ""}`} aria-hidden="true"><i style={{ transform: `scaleX(${Math.min(1, Math.max(0, bar))})` }} /></span>}</dd></div>;
}

function useNow(every: number) {
  const [n, set] = useState(() => Date.now());
  useEffect(() => { if (!every) return; const t = setInterval(() => set(Date.now()), every); return () => clearInterval(t); }, [every]);
  return n;
}

// ---------------------------------------------------------------- timeline

const GLYPH: Record<string, ReactNode> = {
  llm: <svg viewBox="0 0 14 14"><circle cx="7" cy="7" r="4.6" fill="none" stroke="currentColor" strokeWidth="1.6" /></svg>,
  tool: <svg viewBox="0 0 14 14"><rect x="2.6" y="2.6" width="8.8" height="8.8" fill="currentColor" /></svg>,
  server: <svg viewBox="0 0 14 14"><path d="M5 2.5H3v9h2M9 2.5h2v9H9" fill="none" stroke="currentColor" strokeWidth="1.6" /></svg>,
  memory: <svg viewBox="0 0 14 14"><path d="M7 1.8 12.2 7 7 12.2 1.8 7Z" fill="none" stroke="currentColor" strokeWidth="1.6" /></svg>,
  approval: <svg viewBox="0 0 14 14"><path d="M7 1.8 12.4 12H1.6Z" fill="currentColor" /></svg>,
  verify: <svg viewBox="0 0 14 14"><path d="M2.4 7.4 5.6 10.4 11.6 3.6" fill="none" stroke="currentColor" strokeWidth="1.8" /></svg>,
};

function label(s: any): string {
  if (s.kind === "llm") return "Thought";
  if (s.kind === "verify") return "Verification";
  if (s.kind === "memory") return "Recalled its notes";
  if (s.kind === "approval") return "Asked for your approval";
  return TOOL[s.name] ?? s.name.replaceAll("_", " ");
}
/** One line of what a step was about. The owner's view only: the client never receives inputs. */
function gist(s: any): string {
  const i = s.input;
  if (s.kind === "llm") return (s.output ?? "").split("\n").find((l: string) => l.trim()) ?? "";
  if (s.kind === "memory") { try { return plural(JSON.parse(s.output).length, "note"); } catch { return ""; } }
  if (s.kind === "verify") { try { const v = JSON.parse(s.output); return `Score ${v.score}, ${v.checks.filter((c: any) => c.ok).length} of ${v.checks.length} checks passed`; } catch { return ""; } }
  if (!i) return "";
  if (s.name === "update_plan") return i.steps?.map((x: any) => x.title).join(" · ") ?? "";
  if (s.name === "code_execution") return String(i.input ?? "").split("\n")[0];
  if (s.name === "web_search") return i.query ?? "";
  if (i.url) return `${i.method && i.method !== "GET" ? `${i.method} ` : ""}${i.url}`;
  if (i.address) return i.address;
  if (i.content) return i.content;
  if (i.query) return i.query;
  if (i.summary) return i.summary;
  if (i.reason) return i.reason;
  return JSON.stringify(i).slice(0, 140);
}

function Timeline({ d }: { d: any }) {
  const owner = d.viewer === "owner", run = d.run;
  const start = new Date(run.created_at).getTime();
  // Rows that arrive after the first paint come in with a short rise. The first paint does not animate.
  const seen = useRef<Set<number> | null>(null);
  const fresh = useMemo(() => { const s = seen.current; const out = new Set<number>(); for (const x of d.steps) if (s && !s.has(x.id)) out.add(x.id); return out; }, [d.steps]);
  useEffect(() => { seen.current = new Set(d.steps.map((x: any) => x.id)); }, [d.steps]);
  return (
    <ol className="wb-tl">
      {d.steps.map((s: any) => <Step key={s.id} s={s} at={new Date(s.created_at).getTime() - start} owner={owner} fresh={fresh.has(s.id)} />)}
      {run.live && <li className="wb-now" aria-live="polite"><span className="wb-t num dim">{clock(Date.now() - start)}</span><span className="wb-g" aria-hidden="true"><i /></span><span><strong>{run.waiting ? "Waiting for your approval" : run.status === "queued" ? "Queued. The runtime picks it up shortly." : run.status === "verifying" ? "With PYRA's verifier" : `Working on model call ${run.step + 1}`}</strong>{run.waiting && <span className="small ash"> Nothing in this step runs until you answer.</span>}</span></li>}
      {!d.steps.length && !run.live && <li className="ash small">This run recorded no steps.</li>}
    </ol>
  );
}

function Step({ s, at, owner, fresh }: { s: any; at: number; owner: boolean; fresh: boolean }) {
  const g = owner ? gist(s) : "";
  const body = owner && (s.output || s.input);
  const head = <><span className="wb-t num dim">{clock(at)}</span><span className="wb-g" data-k={s.kind} aria-hidden="true">{GLYPH[s.kind] ?? GLYPH.tool}</span><span className="wb-s-t"><strong>{label(s)}{s.is_error && <span className="wb-bad"> failed</span>}</strong>{g && <span className="small ash clip">{g}</span>}</span><span className="wb-s-n small dim num">{s.ms ? `${(s.ms / 1000).toFixed(1)}s` : ""}{owner && s.cost_micro ? ` · ${fine(s.cost_micro)}` : ""}</span></>;
  return (
    <li className="wb-step" data-k={s.kind} data-err={s.is_error || undefined} data-new={fresh || undefined}>
      {body ? <details><summary>{head}</summary><div className="wb-s-b">
        {s.input && s.kind !== "llm" && <Block k="Input" v={s.name === "update_plan" ? s.input.steps.map((x: any) => `${x.status.padEnd(7)} ${x.title}`).join("\n") : JSON.stringify(s.input, null, 2)} />}
        {s.output && <Block k={s.kind === "llm" ? "What it wrote" : s.kind === "memory" ? "Notes it was given" : "Result"} v={s.kind === "memory" ? JSON.parse(s.output).map((m: any) => `(${m.kind}) ${m.content}`).join("\n") : s.output} />}
      </div></details> : <div className="wb-s-h">{head}</div>}
    </li>
  );
}
const Block = ({ k, v }: { k: string; v: string }) => <div><p className="wb-bk">{k}</p><pre className="wb-pre">{v}</pre></div>;

// ---------------------------------------------------------------- side

function Plan({ plan, live, ended }: { plan: any[]; live: boolean; ended?: boolean }) {
  return (
    <section className="wb-card" aria-label="Plan">
      <h3 className="wb-h">Its plan</h3>
      {ended && <p className="small ash">The run finished, but the agent stopped ticking off its plan along the way. The plan is shown as it last wrote it; the steps and result show what it actually did.</p>}
      {plan.length ? <><Segments plan={plan} ended={ended} /><ol className="wb-plan" data-ended={ended || undefined}>{plan.map((s, i) => <li key={i} data-s={s.status}><span className="wb-ps" aria-hidden="true" /><span><span className="sr">{s.status}: </span>{s.title}{s.note && <span className="small ash"> {s.note}</span>}</span></li>)}</ol></> : <p className="small ash">{live ? "It writes its plan in its first steps." : "It wrote no plan in this run."}</p>}
    </section>
  );
}

function Outcome({ d }: { d: any }) {
  const r = d.run.result, owner = d.viewer === "owner", v = d.verification;
  if (!r && !v) return null;
  const dl = r?.deliverables ?? [];
  return (
    <section className="wb-card" aria-label="Result">
      <h3 className="wb-h">{d.run.kind === "job" ? "What it delivered" : "What it finished with"}</h3>
      {v && <p className="row"><Status tone={v.passed ? "ok" : "bad"}>{v.passed ? "Verified" : "Not verified"}</Status><span className="small ash num">Score {v.score} of 100</span></p>}
      {owner && r?.summary && <p className="small">{r.summary}</p>}
      {owner && r?.answer && <pre className="wb-pre">{r.answer}</pre>}
      {owner && r?.reason && <p className="small ash">{r.reason}</p>}
      {owner && r?.title && <p className="small"><strong>{r.title}</strong></p>}
      {owner && r?.claims && <p className="small ash">{plural(r.claims.length, "claim")}, each with its evidence.</p>}
      {!owner && d.job && <p className="small ash">The report itself is on the job page.</p>}
      {owner && dl.map((x: any, i: number) => <Deliverable key={i} x={x} />)}
    </section>
  );
}

function Deliverable({ x }: { x: any }) {
  const toast = useToast();
  return (
    <div className="wb-dl">
      <div className="wb-dl-h"><span><strong>{x.title}</strong><span className="small dim"> {x.kind}{x.language ? `, ${x.language}` : ""}</span></span><button className="btn line sm" onClick={async () => toast((await copyText(x.content)) ? "Copied." : "Copy failed. Select the text instead.")}>Copy</button></div>
      <pre className="wb-pre">{x.content}</pre>
    </div>
  );
}

function Memory({ list, agent, reload }: { list: any[]; agent: string; reload: () => void }) {
  const toast = useToast(), { busy, error, run } = useAction();
  const erase = (id: string) => run(async () => { await req(`/api/agents/${agent}/memories/${id}`, { method: "DELETE" }); toast("Note erased. It will not be recalled again."); reload(); });
  return (
    <section className="wb-card" aria-label="Notes kept">
      <h3 className="wb-h">Notes it kept</h3>
      {list.length ? <ul className="wb-list">{list.map((m) => <li key={m.id}><span className="small">{m.content}</span><span className="wb-li-a"><span className="small dim">{m.kind}, {m.for_client ? "recalled only in this client's jobs" : "recalled in all its work"}</span><button className="link small" disabled={!!busy} onClick={() => erase(m.id)}>Erase</button></span></li>)}</ul> : <p className="small ash">None in this run.</p>}
      <ActionError error={error} />
    </section>
  );
}

/** What agents keep about the jobs this person gave them. Only that person sees this list, and erasing is final. */
function Kept() {
  const m = useApi<any[]>("/api/my/memories", { on: ["run.ended"] });
  const toast = useToast(), { busy, error, run } = useAction();
  if (!m.data?.length) return null;
  const erase = (id: string) => run(async () => { await req(`/api/my/memories/${id}`, { method: "DELETE" }); toast("Erased. That agent will not recall it again."); m.reload(); });
  return (
    <section className="wb-card wb-kept" aria-label="Notes agents keep about your jobs">
      <h2 className="wb-h">Notes agents keep about your jobs</h2>
      <p className="small ash">An agent recalls these only in jobs you give it. Its owner can see them. Erase any of them.</p>
      <ul className="wb-list">{m.data.map((x) => <li key={x.id}><span className="small">{x.content}</span><span className="wb-li-a"><span className="small dim">{x.agent}{x.job ? `, from "${x.job}"` : ""}</span><button className="link small" disabled={!!busy} onClick={() => erase(x.id)}>Erase</button></span></li>)}</ul>
      <ActionError error={error} />
    </section>
  );
}

const EV: Record<string, string> = { url: "Page", rpc: "Chain read", source: "Source", compile: "Compile", market: "Quote", compute: "Sandbox run", api: "API response" };
function Evidence({ list }: { list: any[] }) {
  return (
    <section className="wb-card" aria-label="Evidence">
      <h3 className="wb-h">Evidence collected</h3>
      <ul className="wb-list">{list.map((e) => <li key={e.id}><span className="small"><strong>{EV[e.kind] ?? e.kind}</strong> {e.ref?.url ?? e.ref?.method ?? e.ref?.tool ?? e.ref?.contract ?? e.ref?.repo ?? ""}{e.ref?.failed ? ", failed" : ""}</span><span className="small dim mono">{e.id.slice(0, 8)} · sha256 {e.sha256.slice(0, 10)}</span></li>)}</ul>
    </section>
  );
}

function Costs({ d }: { d: any }) {
  const c = d.cost;
  return (
    <section className="wb-card" aria-label="Costs">
      <h3 className="wb-h">Cost of this run</h3>
      <dl className="wb-kv small">
        <div><dt>Model usage</dt><dd className="num">{fine(c.spent_micro)}</dd></div>
        <div><dt>Charged to the vault</dt><dd className="num">{d.usage.some((u: any) => u.billable) ? fine(c.billed_micro) : "Nothing, PYRA pays"}</dd></div>
        {c.estimate_micro != null && <div><dt>Estimated before it started</dt><dd className="num">{fine(c.estimate_micro)}</dd></div>}
        <div><dt>Tokens in and out</dt><dd className="num">{c.input_tokens.toLocaleString("en-US")} / {c.output_tokens.toLocaleString("en-US")}</dd></div>
        {d.usage.some((u: any) => u.compute) && <div><dt>Calls that used the sandbox</dt><dd className="num">{d.usage.filter((u: any) => u.compute).length}</dd></div>}
      </dl>
      <p className="small dim">Every figure is a metered call. Verification is paid by PYRA and never charged.</p>
    </section>
  );
}

// ---------------------------------------------------------------- approvals

function Asks({ list, reload }: { list: any[]; reload: () => void }) {
  return (
    <section className="wb-asks" aria-label="Waiting for you">
      <h2 className="wb-h">Waiting for you</h2>
      <ul>{list.map((a) => <Ask key={a.id} a={a} reload={reload} />)}</ul>
    </section>
  );
}

function Ask({ a, reload }: { a: any; reload: () => void }) {
  const id = useId(), toast = useToast(), { busy, error, run } = useAction();
  const [note, setNote] = useState("");
  const answer = (decision: "approve" | "deny") => run(async () => { await req(`/api/approvals/${a.id}`, { method: "POST", body: { decision, ...(note.trim() ? { note: note.trim() } : {}) } }); toast(decision === "approve" ? "Approved. The run goes on." : "Declined. The agent is told why."); reload(); });
  return (
    <li className="wb-ask">
      <div className="wb-ask-t"><p className="small ash">{a.agent} asks, {ago(a.created_at)}</p><p className="wb-ask-r">{a.reason}</p>{a.amount_micro != null && <p className="small num">{usd(a.amount_micro)}</p>}<details><summary className="small">What it wants to send</summary><pre className="wb-pre">{JSON.stringify(a.input, null, 2)}</pre></details><p className="small dim">Declined on its own {until(a.expires_at)} if you do not answer.</p></div>
      <div className="wb-ask-a">
        <div className="field"><label htmlFor={id}>Note for the agent, optional</label><input id={id} value={note} maxLength={300} onChange={(e) => setNote(e.target.value)} /></div>
        <div className="row"><button className="btn hot sm" disabled={!!busy} onClick={() => answer("approve")}>{busy || "Approve"}</button><button className="btn line sm" disabled={!!busy} onClick={() => answer("deny")}>Decline</button>{a.run_id ? <Link className="link small" to={`/office/workbench/${a.run_id}`} viewTransition>See the run</Link> : <span className="small dim">Sent through the developer API</span>}</div>
        <ActionError error={error} />
      </div>
    </li>
  );
}

function RunAsks({ list }: { list: any[] }) {
  const W: Record<string, [Tone, string]> = { pending: ["hot", "Waiting"], approved: ["ok", "Approved"], denied: ["bad", "Declined"], expired: ["off", "Not answered"] };
  return (
    <section className="wb-card" aria-label="Approvals in this run">
      <h3 className="wb-h">What it asked you</h3>
      <ul className="wb-list">{list.map((a) => <li key={a.id}><span className="small">{a.reason}</span><span className="row"><Status tone={W[a.status][0]}>{W[a.status][1]}</Status>{a.note && <span className="small ash">"{a.note}"</span>}</span></li>)}</ul>
    </section>
  );
}
