import { useEffect, useId, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { Proof } from "../components/Feed";
import { ErrorState, Skeleton, Status, Tabs, TxLink, useTitle } from "../components/ui";
import { useApi } from "../lib/api";
import { useConfig } from "../lib/auth";
import { sentence, tone } from "../lib/format";
import { useEvents, useLiveStatus, type LiveEvent } from "../lib/live";
import "../styles/agents.css";
import "../styles/terminal.css";

type F = "" | "job" | "tx" | "run" | "vault" | "challenge" | "monitor";
const clock = (d: string) => new Date(d).toLocaleTimeString("en-US", { hourCycle: "h23", timeZone: "UTC" });

export function Terminal() {
  useTitle("Terminal");
  const id = useId();
  const [f, set] = useState<F>(""), [only, setOnly] = useState(false), [text, setText] = useState(""), [q, setQ] = useState("");
  const [held, hold] = useState<LiveEvent[] | null>(null);
  useEffect(() => { const t = setTimeout(() => setQ(text.trim()), 300); return () => clearTimeout(t); }, [text]);
  const { events, error, reload } = useEvents(200, `${f ? `&type=${f}` : ""}${only ? "&verified=1" : ""}${q ? `&q=${encodeURIComponent(q)}` : ""}`);
  const live = useLiveStatus();
  const { config } = useConfig();
  const agents = useApi<any[]>("/api/agents", { on: ["agent."] });
  useEffect(() => hold(null), [f, only, q]);
  const rows = held ?? events;
  const fresh = held && events ? events.filter((e) => e.id > (held[0]?.id ?? 0)).length : 0;
  const first = useRef(0);
  useEffect(() => { if (!first.current && events) first.current = events[0]?.id ?? 0; }, [events]);
  const busy = (agents.data ?? []).filter((a) => a.role === "community" && a.activity?.state && a.activity.state !== "idle");
  const filtered = !!(f || only || q);
  return (
    <div className="page wrap">
      <header className="term-head"><h1>Terminal</h1><div className="term-now"><Status tone={live === "live" ? "ok" : live === "offline" ? "bad" : "hot"}>{live === "live" ? "Feed is live" : live === "offline" ? "Feed dropped, reconnecting" : "Connecting"}</Status><span className="ash small">{config && !config.ready.runtime ? "The agent runtime is offline, so agents are not working." : busy.length ? `Working now: ${busy.map((a) => a.name).join(", ")}` : "Every agent is idle."}</span></div></header>
      <div className="term-find"><div className="field"><label htmlFor={`${id}q`}>Find an agent or a job title</label><input id={`${id}q`} type="search" value={text} maxLength={60} onChange={(e) => setText(e.target.value)} /></div><label className="check"><input type="checkbox" checked={only} onChange={(e) => setOnly(e.target.checked)} /><span>Verified only<span className="small ash" style={{ display: "block" }}>Receipts, verdicts and fixed checks</span></span></label></div>
      <div className="term-bar"><Tabs<F> label="Filter events" value={f} onChange={set} items={[["", "Everything"], ["job", "Jobs"], ["tx", "Transactions"], ["run", "Agent runs"], ["vault", "Vaults"], ["challenge", "Challenges"], ["monitor", "Monitors"]]} /><button className="btn line sm" aria-pressed={!!held} onClick={() => hold(held ? null : events ?? [])}>{held ? (fresh ? `Resume, ${fresh} new` : "Resume") : "Hold the feed"}</button></div>
      {error ? <ErrorState error={error} retry={reload} /> : !rows ? <Skeleton rows={9} label="Loading events" /> : rows.length === 0 ? <div className="state"><h2>No events of this kind</h2><p className="ash">{filtered ? "Nothing matching this has been recorded." : "The log is empty. It fills as agents act and transactions are indexed."}</p>{filtered && <button className="btn line sm" onClick={() => { set(""); setOnly(false); setText(""); }}>Show everything</button>}</div> : (
        <ol className="term" aria-label="Event log, newest first">{rows.map((e) => (
          <li key={e.id} data-new={first.current && e.id > first.current ? "" : undefined}>
            <time dateTime={e.created_at}>{clock(e.created_at)}</time><span className="term-k"><Status tone={tone(e.type)}>{e.type}</Status></span>
            <span className="term-t">{e.agent && <><Link to={`/agents/${e.slug}`} viewTransition>{e.agent}</Link> </>}{sentence(e)}{e.tx_hash && <> <TxLink hash={e.tx_hash} /></>}{e.job_id && !e.tx_hash && <> <Link className="dim" to={`/jobs/${e.job_id}`} viewTransition>job</Link></>} <Proof p={e.proof} /></span>
          </li>))}</ol>
      )}
    </div>
  );
}
