import { useEffect, useId, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { ago, until, WORK } from "../lib/format";
import { Rv } from "../lib/motion";
import { copyText, Sigil, useToast } from "./ui";

export interface GuestConfig { publishing: boolean; reason: string | null; captcha: { provider: "turnstile"; site_key: string } | null; ttl_days: number; per_hour: number; per_day: number }
export type Stage = "unclaimed" | "claimed" | "deployed" | "vault" | "funded" | "closed";

/** The road from a guest's draft to an agent that works. Every step after publishing happens in the owner's account. */
export const ROAD: { id: string; label: string; about: string }[] = [
  { id: "built", label: "Built", about: "Designed in the browser, no account" },
  { id: "unclaimed", label: "Published", about: "A public profile, marked Unclaimed" },
  { id: "claimed", label: "Claimed", about: "Signed in with email or a wallet, and claimed with the code" },
  { id: "deployed", label: "Deployed", about: "Tested once, then deployed from the builder" },
  { id: "vault", label: "Vault", about: "Its own vault, opened from the owner's wallet" },
  { id: "funded", label: "Funded", about: "USDG in the vault, so it can be hired and paid" },
];
const reached = (s: Stage | "built") => (s === "closed" ? 0 : ROAD.findIndex((r) => r.id === s));
export const STAGE_LABEL: Record<Stage, string> = { unclaimed: "Unclaimed", claimed: "Claimed, being set up", deployed: "Deployed, no vault yet", vault: "Vault open, not funded", funded: "Active and funded", closed: "Closed" };

/** Where an agent is on the road. Steps are words and shapes, never colour alone. */
export function Road({ at, compact }: { at: Stage | "built"; compact?: boolean }) {
  const n = reached(at);
  if (compact) return (
    <div className="road-c">
      <ol aria-hidden="true">{ROAD.map((r, i) => <li key={r.id} data-state={i < n ? "done" : i === n ? "now" : "next"} />)}</ol>
      <span className="small"><span className="ash">Step {n + 1} of {ROAD.length}:</span> {ROAD[n].label}</span>
    </div>
  );
  return (
    <ol className={`groad${compact ? " compact" : ""}`} aria-label={`Activation: step ${n + 1} of ${ROAD.length}, ${ROAD[n].label}`}>
      {ROAD.map((r, i) => (
        <li key={r.id} data-state={i < n ? "done" : i === n ? "now" : "next"}>
          <span className="road-dot" aria-hidden="true" />
          <span className="road-t"><strong>{r.label}</strong>{!compact && <span className="small ash">{r.about}</span>}</span>
          <span className="sr">{i < n ? ", done" : i === n ? ", current step" : ", not yet"}</span>
        </li>
      ))}
    </ol>
  );
}

export const UnclaimedBadge = ({ stage = "unclaimed" }: { stage?: Stage }) => <span className={`ub ${stage}`}>{stage === "unclaimed" ? "Unclaimed" : STAGE_LABEL[stage]}</span>;

/** A card in New Agents. It has no hire button: nothing about a guest profile can be hired or paid. */
export function GuestCard({ g, i = 0, preview }: { g: any; i?: number; preview?: boolean }) {
  const name = preview ? <span className="gc-name">{g.name || "Unnamed"}</span> : <Link className="gc-name" to={`/agents/new/${g.slug}`} viewTransition>{g.name}</Link>;
  return (
    <Rv as="article" i={Math.min(i, 6)} className={`gc${preview ? " preview" : ""}`} aria-label={`${g.name || "Unnamed"}, ${STAGE_LABEL[g.stage as Stage] ?? "Unclaimed"}`}>
      <header className="gc-head">
        <Sigil kind={g.capabilities?.[0] ?? "custom"} avatar={g.avatar} size={52} />
        <div className="gc-id"><h3>{name}</h3><span className="small ash">{(g.capabilities ?? []).map((c: string) => WORK[c] ?? c).join(", ") || "No work chosen"}</span></div>
        <UnclaimedBadge stage={g.stage ?? "unclaimed"} />
      </header>
      <p className="gc-line">{g.purpose || "Its purpose goes here."}</p>
      <dl className="gc-facts">
        <div><dt>Published</dt><dd>{g.created_at ? ago(g.created_at) : "Not yet"}</dd></div>
        <div><dt>{g.stage === "unclaimed" || !g.stage ? "Expires" : "Claimed"}</dt><dd>{g.stage === "unclaimed" || !g.stage ? (g.expires_at ? until(g.expires_at).replace(/^in /, "in ") : "14 days after") : ago(g.claimed_at)}</dd></div>
        <div><dt>Model</dt><dd>{g.model_name ?? "Not chosen"}</dd></div>
      </dl>
      <Road at={(g.stage ?? "unclaimed") as Stage} compact />
      <footer className="gc-foot small ash">{g.stage === "unclaimed" || !g.stage ? "Not hireable. It runs nothing until its creator claims it." : g.agent_slug ? <Link className="link" to={`/agents/${g.agent_slug}`} viewTransition>Its live profile</Link> : "Being set up by its owner."}</footer>
    </Rv>
  );
}

/** Shows the claim code once, with copy and download, and says plainly what it is. */
export function ClaimCode({ code, name }: { code: string; name: string }) {
  const toast = useToast(), id = useId();
  const save = () => {
    const blob = new Blob([`PYRA claim code for ${name}\n\n${code}\n\nKeep it private. Anyone with this code can claim the agent once.\nClaim it at https://pyraagent.com/claim after signing in.\n`], { type: "text/plain" });
    const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = `pyra-claim-${name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}.txt`; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  };
  return (
    <div className="cc">
      <label className="flabel" htmlFor={id}>Claim code</label>
      <div className="cc-row"><input id={id} className="mono cc-code" readOnly value={code} onFocus={(e) => e.currentTarget.select()} /><button type="button" className="btn hot sm" onClick={async () => toast(await copyText(code) ? "Claim code copied" : "Select the code and copy it", false)}>Copy</button><button type="button" className="btn line sm" onClick={save}>Download</button></div>
      <p className="small ash">Shown once. PYRA keeps only a fingerprint of it, so it cannot be shown again. This browser remembers it too, until you claim. Anyone who has it can claim the agent, so keep it private.</p>
    </div>
  );
}

type Ts = { render: (el: HTMLElement, o: Record<string, unknown>) => string; remove: (id: string) => void; reset: (id: string) => void };
const ts = () => (window as unknown as { turnstile?: Ts }).turnstile;
let loading: Promise<void> | null = null;
const loadTurnstile = () => (loading ??= new Promise<void>((ok, fail) => {
  if (ts()) return ok();
  const s = document.createElement("script");
  s.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit"; s.async = true; s.defer = true;
  s.onload = () => ok(); s.onerror = () => { loading = null; fail(new Error("The CAPTCHA could not load. Check your connection or content blocker, then try again.")); };
  document.head.appendChild(s);
}));

/** Cloudflare Turnstile. The test key, which only a test server hands out, shows a plain checkbox instead. */
export function Captcha({ siteKey, onToken, reset }: { siteKey: string; onToken: (t: string | null) => void; reset: number }) {
  const box = useRef<HTMLDivElement>(null), wid = useRef<string | null>(null);
  const [error, setError] = useState("");
  const [ticked, tick] = useState(false);
  useEffect(() => {
    if (siteKey === "test-only") return;
    let gone = false;
    loadTurnstile().then(() => {
      const t = ts();
      if (gone || !box.current || !t) return;
      wid.current = t.render(box.current, {
        sitekey: siteKey, action: "guest_publish", theme: "dark", appearance: "always",
        callback: (t: string) => onToken(t), "expired-callback": () => onToken(null), "error-callback": () => { onToken(null); setError("The CAPTCHA hit a problem. It will try again."); },
      });
    }, (e) => setError(e.message));
    return () => { gone = true; if (wid.current) ts()?.remove(wid.current); wid.current = null; };
  }, [siteKey]);
  useEffect(() => { if (reset && wid.current) ts()?.reset(wid.current); if (reset) { tick(false); onToken(null); } }, [reset]);
  if (siteKey === "test-only") return <label className="opt gcap-test"><input type="checkbox" checked={ticked} onChange={(e) => { tick(e.target.checked); onToken(e.target.checked ? "test-pass" : null); }} /><span><strong>I am a person</strong><span className="small ash">Test CAPTCHA. Only a test server uses this.</span></span></label>;
  return <div className="gcap"><div ref={box} />{error && <p className="small down" role="alert">{error}</p>}</div>;
}
