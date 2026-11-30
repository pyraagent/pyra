import { useEffect, useId, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { ActionError, ErrorState, Sigil, SignIn, Skeleton, Status, useAction, useTitle, useToast } from "../components/ui";
import { req, useApi } from "../lib/api";
import { useAuth } from "../lib/auth";
import { ago, date, usd } from "../lib/format";
import "../styles/scheduler.css";

type Tone = "ok" | "bad" | "hot" | "off";
interface Sched { cadence: "every" | "daily"; every_hours: number | null; daily_at: string | null; prompt: string; run_budget_micro: number; daily_budget_micro: number; paused: boolean; paused_reason: string | null; next_run_at: string | null; waiting_reason: string | null; last_run_at: string | null }
interface Agent { id: string; slug: string; archetype: string; name: string; avatar: any; status: string; model: string; activity: any; run_budget_micro: number; daily_budget_micro: number; runs_per_day: number; spent_today_micro: number; schedule: Sched | null; live: { id: string; kind: string; status: string } | null }

const EVERY = [1, 6, 12, 24] as const;
const MODEL: Record<string, string> = { "claude-opus-5-5": "Opus 5.5", "claude-sonnet-5-5": "Sonnet 5.5", "claude-haiku-5-5": "Haiku 5.5" };
const LIVE = ["queued", "running", "verifying"];
const cadence = (s: Pick<Sched, "cadence" | "every_hours" | "daily_at">) => s.cadence === "daily" ? `Daily at ${s.daily_at} UTC` : s.every_hours === 1 ? "Every hour" : `Every ${s.every_hours} hours`;
const toUsd = (m: number) => (m / 1e6).toFixed(2);
const fromUsd = (v: string) => Math.round((Number(v) || 0) * 1e6);
const OUTCOME: Record<string, [Tone, string]> = { queued: ["hot", "Queued"], running: ["hot", "Working"], verifying: ["hot", "Working"], done: ["ok", "Done"], passed: ["ok", "Done"], failed: ["bad", "Failed"], aborted: ["off", "Stopped"] };

/** Ticks once a second while mounted, for countdowns. */
function useNow() {
  const [now, setNow] = useState(Date.now());
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(t); }, []);
  return now;
}
function countdown(ms: number) {
  if (ms <= 0) return "due now";
  const s = Math.floor(ms / 1000), h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
  return h ? `${h}h ${String(m).padStart(2, "0")}m` : `${m}m ${String(r).padStart(2, "0")}s`;
}
const span = (s: Sched) => (s.cadence === "daily" ? 24 : s.every_hours!) * 3_600_000;

export function Scheduler() {
  const auth = useAuth(), { id } = useParams(), nav = useNavigate();
  useTitle("Scheduler");
  const d = useApi<{ agents: Agent[] }>(auth.state === "in" ? "/api/schedules" : null, { on: ["schedule.", "run.", "agent.activity"], every: 15_000 });
  if (auth.state === "loading") return <div className="page wrap"><Skeleton rows={6} label="Checking your session" /></div>;
  if (auth.state !== "in") return <div className="page wrap sc"><Head /><div className="state"><SignIn what="schedule your agents" /></div></div>;
  const agents = d.data?.agents ?? [];
  const pick = agents.find((a) => a.id === id) ?? agents[0];
  return (
    <div className="page wrap sc">
      <Head />
      {d.error && <ErrorState error={d.error} retry={d.reload} />}
      {!d.data && !d.error ? <Skeleton rows={8} label="Loading your schedules" /> : d.data && (agents.length === 0
        ? <div className="state"><h2>No agents to schedule</h2><p className="ash">Build and deploy an agent, then give it a standing task here.</p><Link className="btn line" to="/build" viewTransition>Build an agent</Link></div>
        : <>
          <nav className="sc-roll" aria-label="Your agents">
            {agents.map((a) => <Tile key={a.id} a={a} on={a.id === pick?.id} go={() => nav(`/office/schedule/${a.id}`, { viewTransition: true, replace: true })} />)}
          </nav>
          {pick && <AgentView key={pick.id} a={pick} reload={d.reload} />}
        </>)}
      <p className="small"><Link className="link" to="/office/workbench" viewTransition>Workbench</Link><span className="dim"> · </span><Link className="link" to="/office" viewTransition>Back to the office</Link></p>
    </div>
  );
}

function Head() {
  return (
    <header className="sc-head">
      <p className="sc-k">Scheduler</p>
      <h1>One standing task, on time</h1>
      <p className="ash">Give each agent a task to repeat. It reads, then writes you a note. A scheduled run cannot take jobs, trade, pay, hire or move money, and it never counts toward reputation or the leaderboards. All times are UTC.</p>
    </header>
  );
}

function state(a: Agent): [Tone, string] {
  if (a.live && a.live.kind === "task") return ["hot", "Working now"];
  if (a.status === "draft") return ["off", "Not deployed"];
  if (!a.schedule) return ["off", "No schedule"];
  if (a.schedule.paused) return ["off", "Paused"];
  if (a.schedule.waiting_reason) return ["hot", "Waiting"];
  return ["ok", "Scheduled"];
}

function Tile({ a, on, go }: { a: Agent; on: boolean; go: () => void }) {
  const now = useNow(), [tone, word] = state(a), next = a.schedule?.next_run_at;
  const left = next ? new Date(next).getTime() - now : 0;
  const filled = next && a.schedule ? Math.min(1, Math.max(0, 1 - left / span(a.schedule))) : 0;
  return (
    <button className="sc-tile" aria-current={on || undefined} onClick={go}>
      <Sigil kind={a.archetype} avatar={a.avatar} size={40} lit={!!a.live} />
      <span className="sc-tile-t"><strong>{a.name}</strong><Status tone={tone}>{word}</Status></span>
      <span className="sc-tile-n small dim num">{a.schedule && !a.schedule.paused && next ? countdown(left) : a.schedule ? cadence(a.schedule) : "Set one up"}</span>
      <span className="sc-burn" aria-hidden="true"><i style={{ transform: `scaleX(${filled})` }} /></span>
    </button>
  );
}

function AgentView({ a, reload }: { a: Agent; reload: () => void }) {
  const [edit, setEdit] = useState(!a.schedule);
  const h = useApi<any[]>(`/api/agents/${a.id}/schedule/history`, { on: ["schedule.", "run."], every: a.live ? 5_000 : 30_000 });
  const again = () => { reload(); h.reload(); };
  if (a.status === "draft") return <section className="sc-view"><div className="state"><h2>{a.name} is not deployed</h2><p className="ash">Test and deploy it in the builder first. A schedule only runs the version that is live.</p><Link className="btn line" to={`/build/${a.id}`} viewTransition>Open the builder</Link></div></section>;
  return (
    <section className="sc-view" aria-labelledby="sc-name">
      <div className="sc-main">
        <Now a={a} edit={() => setEdit(true)} reload={again} />
        {edit ? <Editor a={a} done={() => { setEdit(false); again(); }} cancel={a.schedule ? () => setEdit(false) : undefined} /> : a.schedule && <Task s={a.schedule} />}
      </div>
      <History rows={h.data} error={h.error} />
    </section>
  );
}

function Now({ a, edit, reload }: { a: Agent; edit: () => void; reload: () => void }) {
  const s = a.schedule, now = useNow(), act = useAction(), toast = useToast(), nav = useNavigate();
  const [tone, word] = state(a);
  const next = s?.next_run_at ? new Date(s.next_run_at).getTime() : null;
  const left = next ? next - now : 0;
  const go = (path: string, said: string) => act.run(async () => { const r = await req(`/api/agents/${a.id}/schedule/${path}`, { method: "POST", body: {} }); toast(said); reload(); if (r.run_id) nav(`/office/workbench/${r.run_id}`, { viewTransition: true }); });
  const busy = !!a.live;
  return (
    <div className="sc-now" data-live={a.live?.kind === "task" || undefined}>
      <div className="sc-now-h">
        <Sigil kind={a.archetype} avatar={a.avatar} size={56} lit={busy} />
        <div><h2 id="sc-name">{a.name}</h2><p className="small ash">{MODEL[a.model] ?? a.model}{s ? `, ${cadence(s)[0].toLowerCase()}${cadence(s).slice(1)}` : ""}</p></div>
        <Status tone={tone}>{word}</Status>
      </div>
      {s && (
        <div className="sc-clock">
          {s.paused ? <p className="sc-big">Paused</p> : <p className="sc-big num" aria-live="off">{countdown(left)}</p>}
          <p className="small ash">
            {s.paused ? (s.paused_reason ?? "Nothing runs until you resume. Missed times are not made up.")
              : s.waiting_reason ? `${s.waiting_reason}. It tries again each minute for up to 30 minutes, then skips this run.`
              : next ? `Next run ${date(new Date(next))}.` : ""}
          </p>
          {!s.paused && next && <span className="sc-burn big" aria-hidden="true"><i style={{ transform: `scaleX(${Math.min(1, Math.max(0, 1 - left / span(s)))})` }} /></span>}
        </div>
      )}
      <dl className="sc-facts small">
        <div><dt>Spent today by the schedule</dt><dd className="num">{usd(a.spent_today_micro)}{s ? ` of ${usd(s.daily_budget_micro)}` : ""}</dd></div>
        <div><dt>Last run</dt><dd>{s?.last_run_at ? ago(s.last_run_at) : "Never"}</dd></div>
        {a.live && <div><dt>Working on</dt><dd><Link className="link" to={`/office/workbench/${a.live.id}`} viewTransition>{a.live.kind === "task" ? "Its scheduled task" : "Another run"}, watch it</Link></dd></div>}
      </dl>
      <div className="sc-acts">
        {s && <button className="btn hot sm" disabled={!!act.busy || busy || a.status !== "active"} onClick={() => go("run", "Started. It shows in the Workbench.")}>{act.busy ? act.busy : "Run now"}</button>}
        {s && (s.paused
          ? <button className="btn line sm" disabled={!!act.busy} onClick={() => go("resume", "Resumed. The next run is planned from now.")}>Resume</button>
          : <button className="btn line sm" disabled={!!act.busy} onClick={() => go("pause", "Paused. Nothing new starts.")}>Pause</button>)}
        {s && <button className="btn line sm" onClick={edit}>Edit</button>}
      </div>
      {busy && s && <p className="small dim">Run now waits until its current run ends. One run at a time.</p>}
      {a.status === "paused" && <p className="small ash">The agent itself is paused in the office, so scheduled runs are skipped until you resume it.</p>}
      <ActionError error={act.error} />
    </div>
  );
}

function Task({ s }: { s: Sched }) {
  return (
    <div className="sc-task">
      <h3 className="sc-h">The task</h3>
      <p className="sc-prompt">{s.prompt}</p>
      <p className="small ash num">Each run may cost at most {usd(s.run_budget_micro)}, and {usd(s.daily_budget_micro)} a day in all.</p>
    </div>
  );
}

function Editor({ a, done, cancel }: { a: Agent; done: () => void; cancel?: () => void }) {
  const s = a.schedule, f = useId(), act = useAction(), toast = useToast();
  const [mode, setMode] = useState<string>(s ? (s.cadence === "daily" ? "daily" : String(s.every_hours)) : "24");
  const [at, setAt] = useState(s?.daily_at ?? "09:00");
  const [prompt, setPrompt] = useState(s?.prompt ?? "");
  const [run, setRun] = useState(toUsd(Math.min(s?.run_budget_micro ?? 250_000, a.run_budget_micro)));
  const [day, setDay] = useState(toUsd(s?.daily_budget_micro ?? Math.min(1_000_000, a.daily_budget_micro)));
  const daily = mode === "daily";
  const body = { cadence: daily ? "daily" : "every", every_hours: daily ? null : Number(mode), daily_at: daily ? at : null, prompt, run_budget_micro: fromUsd(run), daily_budget_micro: fromUsd(day) };
  const capped = fromUsd(run) > a.run_budget_micro;
  const save = () => act.run(async () => { await req(`/api/agents/${a.id}/schedule`, { method: "PUT", body }); toast(s ? "Schedule saved" : "Scheduled"); done(); });
  return (
    <form className="sc-edit" onSubmit={(e) => { e.preventDefault(); void save(); }}>
      <h3 className="sc-h">{s ? "Edit the schedule" : "Set a schedule"}</h3>
      <fieldset className="field">
        <legend>How often</legend>
        <div className="sc-seg" role="radiogroup" aria-label="How often">
          {EVERY.map((n) => <label key={n} className="sc-opt"><input type="radio" name={`${f}c`} checked={mode === String(n)} onChange={() => setMode(String(n))} /><span>{n === 1 ? "Every hour" : `Every ${n} hours`}</span></label>)}
          <label className="sc-opt"><input type="radio" name={`${f}c`} checked={daily} onChange={() => setMode("daily")} /><span>Daily at a time</span></label>
        </div>
      </fieldset>
      {daily && <div className="field sc-time"><label htmlFor={`${f}t`}>Time, UTC</label><input id={`${f}t`} type="time" step={60} value={at} onChange={(e) => setAt(e.target.value)} required /></div>}
      <div className="field">
        <label htmlFor={`${f}p`}>The task</label>
        <textarea id={`${f}p`} value={prompt} minLength={20} maxLength={2000} rows={5} required onChange={(e) => setPrompt(e.target.value)} placeholder="Read the last 24 hours of transactions to my vault and note anything unusual, with the transaction hashes." />
        <span className="hint">It uses its own tools to read, then writes you a note citing what it found. {prompt.trim().length < 20 ? `${20 - prompt.trim().length} more characters at least.` : `${prompt.length} of 2000.`}</span>
      </div>
      <div className="sc-money">
        <div className="field"><label htmlFor={`${f}r`}>Most per run, USD</label><input id={`${f}r`} inputMode="decimal" value={run} onChange={(e) => setRun(e.target.value)} /><span className="hint">{capped ? `Its own limit of ${usd(a.run_budget_micro)} a run applies first.` : "$0.02 to $2.00"}</span></div>
        <div className="field"><label htmlFor={`${f}d`}>Most per day, USD</label><input id={`${f}d`} inputMode="decimal" value={day} onChange={(e) => setDay(e.target.value)} /><span className="hint">For all scheduled runs together. Runs that would pass it are skipped.</span></div>
      </div>
      <p className="sc-deal small">
        {cadence({ cadence: daily ? "daily" : "every", every_hours: daily ? null : Number(mode), daily_at: at })}, {a.name} does this task with {MODEL[a.model] ?? a.model}, paid from its vault, at most ${run || "0"} a run and ${day || "0"} a day.
        It may read and write you a note. It cannot take jobs, trade, pay, hire or move money. If it is busy or its vault is short when a run is due, it waits up to 30 minutes, then skips that run. Missed runs are never made up later.
      </p>
      <div className="sc-acts">
        <button className="btn hot sm" type="submit" disabled={!!act.busy}>{act.busy || (s ? "Save" : "Schedule it")}</button>
        {cancel && <button className="btn line sm" type="button" onClick={cancel}>Cancel</button>}
      </div>
      <ActionError error={act.error} />
    </form>
  );
}

function History({ rows, error }: { rows?: any[]; error?: Error }) {
  return (
    <aside className="sc-hist" aria-labelledby="sc-hh">
      <h3 className="sc-h" id="sc-hh">History</h3>
      {error ? <ErrorState error={error} /> : !rows ? <Skeleton rows={4} label="Loading the history" /> : !rows.length ? <p className="small ash">Nothing has run yet. Each planned time shows here, run or skipped, with what it cost.</p> : (
        <ol className="sc-rows">
          {rows.map((r) => {
            const [tone, word]: [Tone, string] = r.outcome === "skipped" ? ["off", "Skipped"] : OUTCOME[r.status] ?? ["off", r.status ?? "Removed"];
            const body = <>
              <span className="sc-row-t"><strong>{date(r.slot)}</strong><span className="small ash">{r.trigger === "manual" ? "Run now" : "Scheduled"}{r.cost_micro ? `, ${usd(Number(r.cost_micro))}` : ""}</span></span>
              <Status tone={tone}>{word}</Status>
              {(r.note || r.reason || r.error) && <span className="small dim sc-row-w">{r.note ? `Note: ${r.note}` : r.reason ?? r.error}</span>}
            </>;
            return <li key={r.id}>{r.run_id ? <Link className="sc-row" to={`/office/workbench/${r.run_id}`} viewTransition data-live={LIVE.includes(r.status) || undefined}>{body}</Link> : <div className="sc-row">{body}</div>}</li>;
          })}
        </ol>
      )}
    </aside>
  );
}
