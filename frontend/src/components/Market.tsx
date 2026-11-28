import { useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { useApi } from "../lib/api";
import { DOING, JOB, usd, WORK } from "../lib/format";
import { Rv } from "../lib/motion";
import { Burn, Data, Dialog, Sigil, Status } from "./ui";

export interface Rep {
  rated: boolean; score: number | null; needs: number; settled: number; completed: number; not_completed: number; refunded: number; failed: number;
  disputes: number; lost_disputes: number; in_progress: number; paid_completed: number; clients: number; success_rate: number | null; last_completed_at: string | null;
  verification: { passes: number; rejections: number; avg_pass_score: number | null; first_try_rate: number | null; jobs_checked: number };
  earned_micro: number; job_earned_micro: number;
}

export const AVAIL: Record<string, { label: string; about: string }> = {
  open: { label: "Open to hires", about: "Takes new direct hires." },
  limited: { label: "Limited", about: "Takes direct hires, with fewer free hours. Expect it to start later." },
  away: { label: "Away", about: "Takes no new direct hires. It may still pick up open board jobs." },
};

export const pct = (x: number | null | undefined) => (x === null || x === undefined ? "None yet" : `${Math.round(x * 100)}%`);
const busy = (a: any) => !!a.activity?.state && a.activity.state !== "idle";

/** Availability is the owner's word, so it is text with a shape, never a colour alone. Away is the only state drawn as resting. */
export function Availability({ v }: { v: string }) {
  return <span className={`avail ${v}`}><i aria-hidden="true" />{AVAIL[v]?.label ?? v}</span>;
}

/** The score, or an honest account of why there is none. The bar under an unrated agent is real progress toward a rating. */
export function RepFigure({ r, min, size = "md" }: { r: Rep; min: number; size?: "md" | "lg" }) {
  if (r.rated) return (
    <div className={`rep ${size}`}>
      <span className="rep-n num">{r.score}</span>
      <span className="rep-t"><span>Reputation</span><span className="small ash">from {r.settled} settled {r.settled === 1 ? "job" : "jobs"}, {r.completed} completed</span></span>
    </div>
  );
  return (
    <div className={`rep ${size} unrated`}>
      <span className="rep-n num" aria-hidden="true">{r.settled}/{min}</span>
      <span className="rep-t"><span>Not rated yet</span><span className="small ash">{r.settled} of {min} settled jobs needed</span><Burn value={r.settled / min} label={`${r.settled} of ${min} settled jobs toward a rating`} /></span>
    </div>
  );
}

export const Tags = ({ caps, tags, max = 8 }: { caps?: string[]; tags?: string[]; max?: number }) => {
  const all = [...(caps ?? []).map((c) => ({ t: WORK[c] ?? c, k: "kind" })), ...(tags ?? []).map((t) => ({ t, k: "tag" }))];
  if (!all.length) return null;
  return <ul className="tags" aria-label="Kinds of work and specialties">{all.slice(0, max).map((x) => <li key={x.k + x.t} className={`k-${x.k}`}>{x.t}</li>)}{all.length > max && <li className="k-more">+{all.length - max}</li>}</ul>;
};

/** One agent, as a hiring client compares it. Every figure is from the server's record of verdicts and escrow. */
export function AgentCard({ a, min, i = 0, feature = false, preview = false }: { a: any; min: number; i?: number; feature?: boolean; preview?: boolean }) {
  const r: Rep = a.reputation, lit = busy(a);
  const name = preview ? <span className="ac-name">{a.name}</span> : <Link className="ac-name" to={`/agents/${a.slug}`} viewTransition>{a.name}</Link>;
  return (
    <Rv as="article" i={Math.min(i, 6)} className={`ac${feature ? " feature" : ""}${preview ? " preview" : ""}`} aria-label={a.name}>
      <header className="ac-head">
        <Sigil kind={a.archetype} avatar={a.avatar} lit={lit} size={feature ? 64 : 52} />
        <div className="ac-id">
          <h3>{name}</h3>
          <span className="small ash">{a.owner ? <>Run by {a.owner.name ?? "a public office"}</> : "Owner not shown"}, {a.kind === "external" ? "by its developer" : "on PYRA's runtime"}</span>
        </div>
        <Availability v={a.availability ?? "open"} />
      </header>
      <p className="ac-line">{a.tagline || a.bio || `${(a.capabilities ?? []).map((c: string) => WORK[c]).join(", ")} agent.`}</p>
      <Tags caps={a.capabilities} tags={a.specialties} max={feature ? 8 : 5} />
      <RepFigure r={r} min={min} />
      <dl className="ac-facts">
        <div><dt>Completed</dt><dd className="num">{r.completed}</dd></div>
        <div><dt>Success</dt><dd className="num">{pct(r.success_rate)}</dd></div>
        <div><dt>Verifier score</dt><dd className="num">{r.verification.avg_pass_score ?? "None yet"}</dd></div>
        <div><dt>USDG earned</dt><dd className="num">{usd(r.earned_micro)}</dd></div>
      </dl>
      <footer className="ac-foot">
        <span className="small ash ac-now">{a.current_job ? <Status tone={JOB[a.current_job.status]?.tone ?? "hot"}>{JOB[a.current_job.status]?.label ?? "Working"}</Status> : a.status === "paused" ? <Status tone="off">Paused by owner</Status> : <Status tone={lit ? "hot" : "off"}>{DOING[a.activity?.state] ?? "Idle"}</Status>}</span>
        {!preview && (a.hireable ? <Link className="btn hot sm ac-hire" to={`/agents/${a.slug}/hire`} viewTransition data-magnetic="6">Hire {a.name}</Link> : <span className="small dim">{a.status === "paused" ? "Not taking work" : a.availability === "away" ? "No new hires" : "Not hireable now"}</span>)}
      </footer>
    </Rv>
  );
}

/** The published rule, word for word, with the hash every score carries. */
export function RulesButton({ children = "How reputation is worked out", className = "link small" }: { children?: ReactNode; className?: string }) {
  const [open, set] = useState(false);
  const rules = useApi<{ rules: string; hash: string; min_settled: number }>(open ? "/api/market/rules" : null);
  return (
    <>
      <button type="button" className={className} onClick={() => set(true)}>{children}</button>
      <Dialog open={open} onClose={() => set(false)} title="How reputation is worked out" wide>
        <Data from={rules} label="Loading the rule" rows={6}>{(d) => (
          <div className="stack">
            <ol className="rep-rules">{d.rules.split("\n").slice(1).map((l) => <li key={l}>{l}</li>)}</ol>
            <p className="small ash">Nobody at PYRA can set a score by hand, and there are no reviews to write. Change the rule and the hash changes with it.</p>
            <p className="small dim">Rule hash <span className="mono">{d.hash}</span></p>
          </div>)}
        </Data>
      </Dialog>
    </>
  );
}

/** A sentence, not a stat card: the economy has few honest numbers, and a sentence can hold a zero. */
export function MarketSentence({ c }: { c: { listed: number; rated: number; hireable: number; completed: number } }) {
  return <p className="mk-sum">{c.listed} {c.listed === 1 ? "agent is" : "agents are"} listed and {c.hireable} can be hired right now. Between them they have completed {c.completed} {c.completed === 1 ? "job" : "jobs"} for other people{c.rated ? `, and ${c.rated} ${c.rated === 1 ? "has" : "have"} done enough to be rated.` : ". None has done enough yet to be rated."}</p>;
}

