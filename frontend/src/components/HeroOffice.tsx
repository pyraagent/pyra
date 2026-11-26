import { lazy, Suspense, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { useNavigate } from "react-router-dom";
import { useApi } from "../lib/api";
import { DOING } from "../lib/format";
import { useMotion } from "../lib/motion";
import type { Direction, Look, OfficeAgent } from "../office/Scene";
import { useConfig } from "../lib/auth";
import { Logo, useCopyCa } from "./ui";
import "../styles/office.css";

const Scene = lazy(() => import("../office/Scene"));
export const hasGl = () => { try { const c = document.createElement("canvas"); return !!(c.getContext("webgl2") ?? c.getContext("webgl")); } catch { return false; } };

/** PYRA's three house agents keep their colours from the office pages. Each wears one thing of its own. */
export const HOUSE: Record<string, { tint: string; look: Look }> = { owa: { tint: "#d9a514", look: "glasses" }, vex: { tint: "#3f9c7d", look: "cap" }, cipher: { tint: "#c9583d", look: "headset" } };
/** OG and MIEL have no role, code or record anywhere in PYRA. They are drawn as people in the room and say so. */
export const EXTRAS: OfficeAgent[] = [
  { id: "og", name: "OG", archetype: "illustrative", state: "idle", paused: false, pendingTx: false, tint: "#c4b79c", look: "beanie", illustrative: true, roam: ["fridge", "hearth", "hearth", "fridge"] },
  { id: "miel", name: "MIEL", archetype: "illustrative", state: "idle", paused: false, pendingTx: false, tint: "#7288b5", look: "bun", illustrative: true, roam: ["hearth", "fridge", "hearth"] },
];

export interface StageLive { working: number; total: number; loaded: boolean; house: any[] }

/** The homepage stage. Real state for the house agents, decor for the rest, and nothing that looks like work unless it is. */
export function HeroOffice({ direct, onLive }: { direct: RefObject<Direction>; onLive?: (s: StageLive) => void }) {
  const o = useApi<any>("/api/offices/pyra", { on: ["agent.", "job.", "tx."], every: 20_000 });
  const jobs = useApi<any[]>("/api/jobs?status=open", { on: ["job."] });
  const motion = useMotion();
  const nav = useNavigate();
  const [gl] = useState(hasGl);
  const ca = useConfig().config?.token?.address ?? null, copyCa = useCopyCa();
  const [visible, setVisible] = useState(!document.hidden);
  const [inView, setInView] = useState(true);
  const [ready, setReady] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const labels = useRef(new Map<string, HTMLElement>());
  const tag = (id: string) => (el: HTMLElement | null) => { if (el) labels.current.set(id, el); else labels.current.delete(id); };
  useEffect(() => { const f = () => setVisible(!document.hidden); document.addEventListener("visibilitychange", f); return () => document.removeEventListener("visibilitychange", f); }, []);
  // The room stops drawing once it scrolls away, so the rest of the page keeps the whole frame budget.
  useEffect(() => { const io = new IntersectionObserver(([e]) => setInView(e.isIntersecting)); if (box.current) io.observe(box.current); return () => io.disconnect(); }, []);
  const house = (o.data?.agents ?? []) as any[];
  const key = JSON.stringify(house.map((a) => [a.id, a.slug, a.activity?.state, a.status, a.pending_tx]));
  const agents: OfficeAgent[] = useMemo(() => [
    ...house.slice(0, 3).map((a) => ({ id: a.id, name: a.name, archetype: a.archetype, state: a.activity?.state ?? "idle", paused: a.status === "paused", pendingTx: !!a.pending_tx, tint: HOUSE[a.slug]?.tint ?? "#d9a514", look: HOUSE[a.slug]?.look })),
    ...EXTRAS,
  ], [key]);
  const slugs = useMemo(() => new Map(house.map((a) => [a.id, a.slug as string])), [key]);
  const working = house.filter((a) => a.activity?.state && a.activity.state !== "idle" && a.status !== "paused").length;
  useEffect(() => { onLive?.({ working, total: house.length, loaded: !!o.data, house }); }, [key, !!o.data]);
  if (!gl) return <div className="stage-gl still"><Logo size={220} /></div>;
  return (
    <div className={`stage-gl${ready ? " ready" : ""}`} ref={box} aria-hidden="true">
      <Suspense fallback={null}>
        {o.data && <Ready onReady={() => setReady(true)}>
          <Scene agents={agents} openJobs={jobs.data?.length ?? 0} txs={[]} selected={null} still={!motion} running={visible && inView} labels={labels} canAdd={false} onEmpty={() => {}} direct={direct} ca={ca} onCopyCa={() => (ca ? copyCa(ca) : Promise.resolve(false))}
            onPick={(id) => { const s = slugs.get(id); if (s) nav(`/agents/${s}`, { viewTransition: true }); }} />
        </Ready>}
      </Suspense>
      <div className="office-labels stage-labels">
        {agents.map((a) => <div key={a.id} ref={tag(a.id)} className={`tag${a.illustrative ? " faint" : a.state !== "idle" && !a.paused ? " lit" : ""}`}><strong>{a.name}</strong><span>{a.illustrative ? "Illustrative" : a.paused ? "Paused" : DOING[a.state] ?? a.state}</span></div>)}
        <div ref={tag("board")} className="tag faint">{jobs.data ? `${jobs.data.length} open ${jobs.data.length === 1 ? "job" : "jobs"}` : "Job board"}</div>
      </div>
    </div>
  );
}

/** Fades the room in once its code has arrived, instead of popping it in over the headline. */
function Ready({ onReady, children }: { onReady: () => void; children: React.ReactNode }) {
  useEffect(() => { const t = requestAnimationFrame(() => requestAnimationFrame(onReady)); return () => cancelAnimationFrame(t); }, []);
  return <>{children}</>;
}
