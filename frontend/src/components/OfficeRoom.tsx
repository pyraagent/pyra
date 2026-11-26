import { lazy, Suspense, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { DOING } from "../lib/format";
import { setMotion, useMotion } from "../lib/motion";
import type { OfficeAgent } from "../office/Scene";
import { useConfig } from "../lib/auth";
import { Booting, TINT, TokenCa, useCopyCa } from "./ui";
import "../styles/office.css";

const Scene = lazy(() => import("../office/Scene"));
const TINTS = ["#d9a514", "#3f9c7d", "#c9583d", "#c4b79c", "#7288b5"];
const hasGl = () => { try { const c = document.createElement("canvas"); return !!(c.getContext("webgl2") ?? c.getContext("webgl")); } catch { return false; } };

export interface Resident { id: string; name: string; archetype: string; avatar?: { tint?: string } | null; status: string; activity?: { state?: string } | null; pending: boolean }
export const tintOf = (a: Resident, i: number) => TINT[a.avatar?.tint ?? ""] ?? TINTS[i % 5];

/** One room for every office. It draws what the server says each agent is doing and never invents movement that means work. */
export function OfficeRoom({ list, openJobs, txs, title, sub, actions, roster, sel, onSel, onEmpty, side, desks = 5, label, loading, error, empty = "Empty desk" }: {
  list: Resident[]; openJobs?: number; txs: ("pending" | "confirmed" | "failed")[]; title: ReactNode; sub: ReactNode; actions?: ReactNode; roster?: ReactNode; sel: string | null; onSel: (id: string | null) => void; onEmpty?: () => void; side?: ReactNode; desks?: number; label: string; loading?: boolean; error?: ReactNode; empty?: string;
}) {
  const [noGl] = useState(() => !hasGl());
  const ca = useConfig().config?.token?.address ?? null, copyCa = useCopyCa();
  const motion = useMotion();
  const [visible, setVisible] = useState(!document.hidden);
  useEffect(() => { const f = () => setVisible(!document.hidden); document.addEventListener("visibilitychange", f); return () => document.removeEventListener("visibilitychange", f); }, []);
  const labels = useRef(new Map<string, HTMLElement>());
  const tag = (id: string) => (el: HTMLElement | null) => { if (el) labels.current.set(id, el); else labels.current.delete(id); };
  const agents: OfficeAgent[] = useMemo(() => list.slice(0, 5).map((a, i) => ({ id: a.id, name: a.name, archetype: a.archetype, state: a.activity?.state ?? "idle", paused: a.status === "paused", pendingTx: a.pending, tint: tintOf(a, i) })), [JSON.stringify(list.map((a) => [a.id, a.name, a.activity?.state, a.status, a.pending, a.avatar?.tint]))]);
  return (
    <div className="office">
      <div className="office-stage">
        <h1 className="sr">{label}</h1>
        {error ? <div className="wrap">{error}</div> : loading ? <Booting label="Opening the office" /> : noGl ? (
          <div className="wrap state"><h2>This browser cannot draw the room</h2><p className="ash">WebGL is not available here. The list has everything the room shows, and the agents keep working either way.</p>{ca && <TokenCa address={ca} className="ca-block" />}</div>
        ) : (
          <>
            <div className="office-canvas" aria-hidden="true"><Suspense fallback={<Booting label="Opening the office" />}><Scene agents={agents} openJobs={openJobs ?? 0} txs={txs} selected={sel} still={!motion} running={visible} onPick={(id) => onSel(id || null)} onEmpty={onEmpty ?? (() => {})} canAdd={!!onEmpty} labels={labels} ca={ca} onCopyCa={() => (ca ? copyCa(ca) : Promise.resolve(false))} /></Suspense></div>
            <div className="office-labels" aria-hidden="true">
              {agents.map((a) => <div key={a.id} ref={tag(a.id)} className={`tag${a.state !== "idle" && !a.paused ? " lit" : ""}${sel === a.id ? " on" : ""}`}><strong>{a.name}</strong><span>{a.paused ? "Paused" : DOING[a.state] ?? a.state}</span></div>)}
              {[0, 1, 2, 3, 4].map((i) => !agents[i] && i < desks && <div key={i} ref={tag(`desk${i}`)} className="tag faint">{empty}</div>)}
              {desks === 5 && <div ref={tag("locked")} className="tag faint">Requirements TBA</div>}
              <div ref={tag("board")} className="tag faint">{openJobs === undefined ? "Job board" : `${openJobs} open ${openJobs === 1 ? "job" : "jobs"}`}</div>
            </div>
          </>
        )}
        <div className="office-top wrap">
          <div><p className="office-title">{title}</p>{sub}</div>
          <div className="row">{!noGl && <button className="btn line sm solid" aria-pressed={!motion} onClick={() => setMotion(!motion)}>{motion ? "Pause motion" : "Play motion"}</button>}{actions}</div>
        </div>
        <ul className="roster wrap" aria-label="Agents in this office">
          {list.slice(0, 5).map((a, i) => <li key={a.id}><button aria-pressed={sel === a.id} onClick={() => onSel(sel === a.id ? null : a.id)}><i style={{ background: tintOf(a, i) }} aria-hidden="true" /><span><strong>{a.name}</strong><span className="small ash">{a.status === "paused" ? "Paused" : DOING[a.activity?.state ?? ""] ?? "Idle"}</span></span></button></li>)}
          {roster}
        </ul>
      </div>
      {side}
    </div>
  );
}
