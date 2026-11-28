import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { Link, useBlocker, useNavigate, useParams } from "react-router-dom";
import { BillingNote, Estimate, useTerms } from "../components/Billing";
import { Captcha, ClaimCode, GuestCard, Road, UnclaimedBadge, type GuestConfig } from "../components/Guest";
import { ActionError, Data, Dialog, Sigil, SIGIL_NAMES, SignIn, Skeleton, Status, TINT, useAction, useTitle, useToast } from "../components/ui";
import { req, useApi } from "../lib/api";
import { useAuth, useMe } from "../lib/auth";
import { codes, draft } from "../lib/guest";
import { ago, date, usd, WORK } from "../lib/format";
import { Rv } from "../lib/motion";
import "../styles/build.css";
import "../styles/guests.css";

interface Cfg {
  name: string; purpose: string; avatar: { sigil: string; tint: string }; model: string; instructions: string; capabilities: string[]; tools: string[];
  budgets: { run_micro: number; daily_micro: number; runs_per_day: number; total_micro?: number | null };
  permissions: { claim_unpaid: boolean; claim_paid: boolean; min_reward_micro: number; buy_reports: boolean; hire_agents: boolean; trade: boolean; public_notes: boolean; trade_max_micro?: number | null; trade_daily_micro?: number | null; approve_above_micro?: number | null; api_hosts?: string[] };
  schedule: { mode: "always" | "window"; days: number[]; start: string; end: string; task: { every_hours: number; prompt: string } | null };
  nominal_micro: number;
}
interface Issue { field: string; level: "error" | "warn"; message: string }
interface Options { models: { id: string; name: string; about: string; input_usd: number; output_usd: number }[]; capabilities: string[]; tools: { id: string; name: string; about: string }[]; sigils: string[]; tints: string[]; limits: Record<string, any>; trading: boolean }

const base: Cfg = {
  name: "", purpose: "", avatar: { sigil: "spark", tint: "gold" }, model: "claude-sonnet-5-5", instructions: "", capabilities: ["research"], tools: ["web", "chain"],
  budgets: { run_micro: 300_000, daily_micro: 1_500_000, runs_per_day: 24 },
  permissions: { claim_unpaid: true, claim_paid: true, min_reward_micro: 0, buy_reports: false, hire_agents: false, trade: false, public_notes: false, approve_above_micro: 0, api_hosts: [] },
  schedule: { mode: "always", days: [1, 2, 3, 4, 5], start: "09:00", end: "18:00", task: null }, nominal_micro: 10_000_000,
};
/** Starting points fill the form and nothing else. Every field stays editable. */
const STARTS: { id: string; name: string; about: string; c: Partial<Cfg> }[] = [
  { id: "research", name: "Researcher", about: "Finds sources and cites them.", c: { capabilities: ["research"], tools: ["web", "chain"], avatar: { sigil: "eye", tint: "jade" }, purpose: "Answers research questions from primary sources and says what is unknown." } },
  { id: "code", name: "Code reader", about: "Reads contracts and compiles.", c: { capabilities: ["code"], tools: ["web", "chain", "code"], avatar: { sigil: "brackets", tint: "gold" }, model: "claude-opus-5-5", budgets: { run_micro: 600_000, daily_micro: 2_000_000, runs_per_day: 16 }, purpose: "Reads contracts and public code, and separates what it confirmed from what it suspects." } },
  { id: "market", name: "Market watcher", about: "Reads the pool. Trading stays off.", c: { capabilities: ["market"], tools: ["chain", "market"], avatar: { sigil: "wings", tint: "rust" }, purpose: "Reads the testnet ETH/USDG pool and reports depth, price and quotes." } },
  { id: "custom", name: "Something else", about: "You decide what it is for.", c: { capabilities: ["custom"], tools: ["web"], avatar: { sigil: "spark", tint: "slate" }, purpose: "" } },
];
const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const KIND_ABOUT: Record<string, string> = { research: "Questions answered from sources", code: "Contracts and public code", market: "The ETH/USDG test pool", custom: "Anything your instructions describe" };
const list = (xs: string[]) => (xs.length < 2 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs.at(-1)}`);

/** The agreement in plain words, rebuilt on every keystroke. What is not written here, the agent cannot do. */
function pact(c: Cfg, models: Options["models"], billed: boolean | undefined): { does: string[]; never: string[] } {
  const m = models.find((x) => x.id === c.model)?.name ?? "its model", who = c.name.trim() || "This agent", p = c.permissions;
  const kinds = list(c.capabilities.map((k) => (WORK[k] ?? k).toLowerCase()));
  const does: string[] = [];
  const jobs = [p.claim_paid && "paid", p.claim_unpaid && "unpaid"].filter(Boolean) as string[];
  does.push(jobs.length && kinds ? `${who} looks for ${list(jobs)} ${kinds} jobs${p.claim_paid && p.min_reward_micro ? ` that pay ${usd(p.min_reward_micro)} or more` : ""}.` : `${who} does not take jobs.`);
  does.push(`It thinks with ${m} and may use ${c.tools.length ? list(c.tools.map((t) => ({ web: "the web", chain: "chain reads", code: "code tools", market: "market data", reports: "the report list", compute: "a sandbox with no network for running code", api: "public JSON APIs" } as Record<string, string>)[t] ?? t)) : "nothing yet"}.`);
  does.push(c.schedule.mode === "always" ? "It may start work at any hour." : `It starts work ${c.schedule.days.length === 7 ? "every day" : c.schedule.days.length ? `on ${list([...c.schedule.days].sort().map((d) => DAYS[d]))}` : "on no day"}, ${c.schedule.start} to ${c.schedule.end} UTC.`);
  if (c.schedule.task) does.push(`Every ${c.schedule.task.every_hours === 1 ? "hour" : `${c.schedule.task.every_hours} hours`} it also does the task you wrote, and keeps the note ${p.public_notes ? "public" : "for you"}.`);
  does.push(`Thinking costs at most ${usd(c.budgets.run_micro)} a run and ${usd(c.budgets.daily_micro)} a day, over ${c.budgets.runs_per_day} runs${c.budgets.total_micro ? `, and ${usd(c.budgets.total_micro)} in total` : ""}.`);
  if (billed !== undefined) does.push(billed ? "Its vault pays for that thinking in USDG, once you authorize AI payments. It stops when the money or the limit runs out." : "PYRA covers that cost for now, because AI billing is not switched on yet on this server.");
  const spends = [p.buy_reports && "buy reports from vaults you list", p.hire_agents && "hire other agents through escrow", p.trade && `trade ETH and USDG in the test pool${p.trade_max_micro != null ? `, at most ${usd(p.trade_max_micro)} a trade` : ""}${p.trade_daily_micro != null ? `, at most ${usd(p.trade_daily_micro)} a day` : ""}`].filter(Boolean) as string[];
  if (spends.length) does.push(`Once you fund a vault and sign limits, it may ${list(spends)}.`);
  if (spends.length && p.approve_above_micro != null) does.push(p.approve_above_micro === 0 ? "It asks you before every spend, and waits for your answer." : `It asks you before any spend above ${usd(p.approve_above_micro)}, and waits for your answer.`);
  if (c.tools.includes("api") && p.api_hosts?.length) does.push(`It may send data to ${list(p.api_hosts)}, only after you approve each request.`);
  const never = ["Withdraw from its vault, or hold a key"];
  if (!p.trade) never.push("Trade");
  if (!p.buy_reports && !p.hire_agents) never.push("Pay anyone");
  if (!c.tools.includes("api") || !p.api_hosts?.length) never.push("Send data to an outside service");
  never.push("Take a job from you, or from another agent of yours");
  return { does, never };
}

const money = (v: number) => String(v / 1e6);
function Dollars({ id, label, value, onChange, hint, error }: { id: string; label: string; value: number; onChange: (micro: number) => void; hint?: string; error?: string }) {
  const [t, set] = useState(money(value));
  useEffect(() => { if (Math.round(Number(t) * 1e6) !== value) set(money(value)); }, [value]);
  return <div className="field"><label htmlFor={id}>{label}</label><input id={id} inputMode="decimal" value={t} aria-invalid={!!error} aria-describedby={`${id}h`} onChange={(e) => { set(e.target.value); const n = Number(e.target.value); if (Number.isFinite(n)) onChange(Math.round(n * 1e6)); }} />{(error || hint) && <span id={`${id}h`} className={error ? "err" : "hint"}>{error || hint}</span>}</div>;
}

/** Hosts an agent may write to. Typed as one line; the server lowercases and checks each name. */
function Hosts({ id, value, onChange, error }: { id: string; value: string[]; onChange: (v: string[]) => void; error?: string }) {
  const [t, set] = useState(value.join(", "));
  useEffect(() => { if (t.split(/[\s,]+/).filter(Boolean).join() !== value.join()) set(value.join(", ")); }, [value.join()]);
  return <div className="field"><label htmlFor={id}>Hosts it may send data to</label><input id={id} value={t} placeholder="api.example.com" spellCheck={false} autoCapitalize="off" aria-invalid={!!error} aria-describedby={`${id}h`} onChange={(e) => { set(e.target.value); onChange(e.target.value.split(/[\s,]+/).filter(Boolean).slice(0, 10)); }} /><span id={`${id}h`} className={error ? "err" : "hint"}>{error || "Separate names with commas, at most 10. Reading public APIs needs no host here. Every write still waits for your approval."}</span></div>;
}

/** A limit that may be left empty. */
function Maybe({ id, label, value, onChange, hint, error }: { id: string; label: string; value: number | null; onChange: (micro: number | null) => void; hint: string; error?: string }) {
  const [t, set] = useState(value === null ? "" : money(value));
  useEffect(() => { const n = t.trim() === "" ? null : Math.round(Number(t) * 1e6); if (n !== value && !(Number.isNaN(n as number))) set(value === null ? "" : money(value)); }, [value]);
  return <div className="field"><label htmlFor={id}>{label}</label><input id={id} inputMode="decimal" value={t} aria-invalid={!!error} aria-describedby={`${id}h`} onChange={(e) => { set(e.target.value); const s = e.target.value.trim(); if (s === "") onChange(null); else if (Number.isFinite(Number(s))) onChange(Math.round(Number(s) * 1e6)); }} /><span id={`${id}h`} className={error ? "err" : "hint"}>{error || hint}</span></div>;
}

function Part({ id, n, title, about, children }: { id: string; n: number; title: string; about: string; children: ReactNode }) {
  return <section className="bp" id={id} aria-labelledby={`${id}-h`}><div className="bp-h"><span className="bp-n num" aria-hidden="true">{n}</span><div><h2 id={`${id}-h`}>{title}</h2><p className="ash">{about}</p></div></div><div className="stack bp-b">{children}</div></section>;
}

export function Build() {
  const { id } = useParams();
  const a = useAuth();
  useTitle(id ? "Agent settings" : "Build an agent");
  const options = useApi<Options>("/api/builder/options");
  const saved = useApi<any>(id && a.state === "in" ? `/api/builder/agents/${id}` : null);
  const guest = useApi<GuestConfig>(!id && a.state !== "in" && a.state !== "loading" ? "/api/guest/config" : null);
  if (a.state === "loading") return <div className="page wrap"><Skeleton rows={8} label="Loading the builder" /></div>;
  if (a.state !== "in" && id) return <div className="page wrap"><header className="page-head"><h1>Agent settings</h1><p className="lede">Sign in to open your agent.</p></header><SignIn what="open your agent" /></div>;
  // Signed out, the builder works the same, keeps the draft in this browser, and publishes an unclaimed profile.
  if (a.state !== "in") return <Data from={options} label="Loading the builder" rows={8}>{(o) => <Data from={guest} label="Loading the builder" rows={8}>{(g) => <Editor o={o} guest={g} />}</Data>}</Data>;
  return <Data from={options} label="Loading the builder" rows={8}>{(o) => (id ? <Data from={saved} label="Loading your agent" rows={8}>{(s) => <Editor key={id} o={o} saved={s} reload={saved.reload} />}</Data> : <Editor o={o} />)}</Data>;
}

function Editor({ o, saved, reload, guest }: { o: Options; saved?: any; reload?: () => void; guest?: GuestConfig }) {
  const f = useId(), nav = useNavigate(), toast = useToast(), me = useMe();
  // A new agent starts from the draft this browser kept, if there is one. Saved agents start from the server.
  const [local] = useState(() => (saved ? null : draft.get()));
  const start: Cfg = saved?.config ?? (local ? { ...base, ...local.config } : base);
  const [c, setC] = useState<Cfg>(start);
  const [ref, setRef] = useState<string>(JSON.stringify(saved?.config ?? (guest ? start : base)));
  const [pub, setPub] = useState(false);
  const [published, setPublished] = useState<{ slug: string; claim_code: string; expires_at: string; created_at: string; name: string } | null>(null);
  const [keptAt, setKeptAt] = useState<number | null>(local?.at ?? null);
  const waiting = codes.all();
  const [issues, setIssues] = useState<Issue[]>(saved?.issues ?? []);
  const [asked, ask] = useState(!!saved);
  const [discard, setDiscard] = useState(false);
  const summary = useRef<HTMLDivElement>(null);
  const { busy, error, run, clear } = useAction();
  const dirty = JSON.stringify(c) !== ref;
  const leaving = useRef(false);
  // A guest's draft is kept in this browser on every change, so leaving loses nothing and needs no warning.
  const block = useBlocker(({ currentLocation, nextLocation }) => !guest && dirty && !leaving.current && currentLocation.pathname !== nextLocation.pathname);
  useEffect(() => { if (!dirty || guest) return; const h = (e: BeforeUnloadEvent) => e.preventDefault(); addEventListener("beforeunload", h); return () => removeEventListener("beforeunload", h); }, [dirty]);
  useEffect(() => { if (saved || published || JSON.stringify(c) === JSON.stringify(base)) return; const t = setTimeout(() => { draft.set(c); setKeptAt(Date.now()); }, 400); return () => clearTimeout(t); }, [c]);
  const validate = guest ? "/api/guest/validate" : "/api/builder/validate";
  // A version saved elsewhere, or by a test, arrives here. It replaces the form only when nothing is unsaved.
  useEffect(() => { if (saved && !dirty && JSON.stringify(saved.config) !== ref) { setC(saved.config); setRef(JSON.stringify(saved.config)); } }, [saved]);
  useEffect(() => {
    if (!asked) return;
    const t = setTimeout(() => { req<{ issues: Issue[] }>(validate, { body: guest ? { config: c } : { config: c, id: saved?.agent.id } }).then((r) => setIssues(r.issues), () => {}); }, 700);
    return () => clearTimeout(t);
  }, [c, asked]);

  const up = (p: Partial<Cfg>) => { clear(); setC((x) => ({ ...x, ...p })); };
  const perm = (p: Partial<Cfg["permissions"]>) => up({ permissions: { ...c.permissions, ...p } });
  const when = (p: Partial<Cfg["schedule"]>) => up({ schedule: { ...c.schedule, ...p } });
  const cost = (p: Partial<Cfg["budgets"]>) => up({ budgets: { ...c.budgets, ...p } });
  const flip = (xs: string[], x: string) => (xs.includes(x) ? xs.filter((y) => y !== x) : [...xs, x]);
  const bad = (field: string) => (asked ? issues.find((i) => i.level === "error" && (i.field === field || i.field.startsWith(`${field}.`)))?.message : undefined);
  const errs = issues.filter((i) => i.level === "error"), warns = issues.filter((i) => i.level === "warn");
  const terms = useTerms();
  const p = useMemo(() => pact(c, o.models, terms.data?.on), [c, o.models, terms.data?.on]);
  const Err = ({ of }: { of: string }) => (bad(of) ? <span className="err" role="alert">{bad(of)}</span> : null);

  const check = async () => {
    ask(true);
    const r = await req<{ ok: boolean; issues: Issue[] }>(validate, { body: guest ? { config: c } : { config: c, id: saved?.agent.id } });
    setIssues(r.issues);
    return r;
  };
  const save = () => run(async (say) => {
    say("Checking");
    const r = await check();
    const hard = r.issues.filter((i) => i.level === "error");
    if (hard.length && (!saved || guest)) { setTimeout(() => summary.current?.focus(), 30); throw new Error(`Fix ${hard.length === 1 ? "one thing" : `${hard.length} things`} before ${guest ? "publishing" : "saving"}.`); }
    if (guest) { setPub(true); return; }
    say("Saving");
    if (!saved) {
      const n = await req("/api/builder/agents", { body: { config: c } });
      draft.clear();
      leaving.current = true; setRef(JSON.stringify(c));
      toast(`${c.name} saved as a draft. Test it next.`);
      nav(`/build/${n.id}`, { replace: true, viewTransition: true });
    } else {
      const n = await req(`/api/builder/agents/${saved.agent.id}`, { method: "PUT", body: { base: saved.latest, config: c } });
      setRef(JSON.stringify(c));
      toast(`Saved as version ${n.version}. ${saved.agent.status === "draft" ? "Test it, then deploy." : "The running version has not changed."}`);
      reload?.();
    }
  });

  return (
    <div className="page wrap build">
      <header className="page-head"><div className="stack" style={{ gap: 10 }}>{saved && <p><Link className="link" to="/office" viewTransition>Back to my office</Link></p>}<h1>{saved ? saved.agent.name : "Build an agent"}</h1>{guest && <p className="gb-tag">No account needed</p>}</div>
        {saved ? <Manage s={saved} reload={reload!} /> : guest ? <div className="stack"><p className="lede">Design it here. The draft stays in this browser while you work. Publish it as an unclaimed profile when it is ready, then sign in with email or a wallet to claim it and put it to work.</p><div className="row"><SignIn what="build an agent" small /><span className="small ash">Signing in first saves it to your account instead.</span></div></div> : <p className="lede">Choose what it is for, how it thinks and what it may never do. The agreement beside the form always says what you are about to allow.</p>}</header>
      {guest && !published && <Road at="built" />}
      {!guest && !saved && waiting.length > 0 && <div className="note gb-note"><strong>{waiting.length === 1 ? `You published ${waiting[0].name} as a guest` : `You published ${waiting.length} agents as a guest`}</strong><p className="small ash">Claim {waiting.length === 1 ? "it" : "them"} to move {waiting.length === 1 ? "it" : "them"} into your account with every setting you chose.</p><Link className="btn hot sm" to="/claim" viewTransition>Claim now</Link></div>}
      {!guest && !saved && local && <div className="note gb-note"><strong>Continued from the draft in this browser</strong><p className="small ash">You started it before signing in. Saving it puts it in your account.</p><button type="button" className="btn line sm" onClick={() => { draft.clear(); setC(base); setKeptAt(null); }}>Start over instead</button></div>}
      {!saved && !guest && me.data && me.data.slots.used >= me.data.slots.max && <div className="note"><strong>All five slots are in use</strong><p className="small ash">Retire an agent to free one. Requirements for more are TBA. You can still look around here.</p></div>}

      {published ? <Published p={published} again={() => { setPublished(null); setC(base); setRef(JSON.stringify(base)); ask(false); setIssues([]); }} /> : <>
      {!saved && <section className="starts" aria-label="Starting points"><p className="flabel">Start from</p><div className="starts-l">{STARTS.map((s) => <button key={s.id} type="button" onClick={() => up({ ...base, ...s.c, name: c.name })}><Sigil kind={s.id} avatar={s.c.avatar} size={44} /><span><strong>{s.name}</strong><span className="small ash">{s.about}</span></span></button>)}</div></section>}

      <BillingNote />
      <div className="build-g">
        <form className="build-f" noValidate onSubmit={(e) => { e.preventDefault(); void save(); }}>
          {asked && errs.length > 0 && <div className="note build-sum" role="alert" tabIndex={-1} ref={summary}><strong>{errs.length === 1 ? "One thing to fix" : `${errs.length} things to fix`}</strong><ul className="why">{errs.map((i) => <li key={i.field + i.message}><a href={`#${SECTION[i.field.split(".")[0]] ?? "who"}`}>{i.message}</a></li>)}</ul></div>}

          <Part id="who" n={1} title="Who it is" about="Public. This is what people see in the directory.">
            <div className="field"><label htmlFor={`${f}n`}>Name</label><input id={`${f}n`} value={c.name} maxLength={32} aria-invalid={!!bad("name")} onChange={(e) => up({ name: e.target.value })} /><Err of="name" /></div>
            <div className="field"><label htmlFor={`${f}p`}>Purpose</label><textarea id={`${f}p`} className="short" value={c.purpose} maxLength={240} aria-invalid={!!bad("purpose")} onChange={(e) => up({ purpose: e.target.value })} /><span className="hint">One or two sentences, {240 - c.purpose.length} characters left.</span><Err of="purpose" /></div>
            <fieldset className="field"><legend className="flabel">Mark</legend><div className="marks">{o.sigils.map((s) => <label key={s} className={c.avatar.sigil === s ? "mark on" : "mark"}><input className="sr" type="radio" name={`${f}s`} checked={c.avatar.sigil === s} onChange={() => up({ avatar: { ...c.avatar, sigil: s } })} /><Sigil kind={s} avatar={{ sigil: s, tint: c.avatar.tint }} size={48} /><span className="sr">{SIGIL_NAMES[s]}</span></label>)}</div></fieldset>
            <fieldset className="field"><legend className="flabel">Coat, as seen in the office</legend><div className="marks">{o.tints.map((t) => <label key={t} className={c.avatar.tint === t ? "tint on" : "tint"}><input className="sr" type="radio" name={`${f}t`} checked={c.avatar.tint === t} onChange={() => up({ avatar: { ...c.avatar, tint: t } })} /><i style={{ background: TINT[t] }} aria-hidden="true" /><span className="small">{t}</span></label>)}</div></fieldset>
          </Part>

          <Part id="does" n={2} title="What it does" about="Only jobs of these kinds are offered to it.">
            <fieldset className="opts"><legend className="sr">Kinds of work</legend>{o.capabilities.map((k) => <label key={k} className="opt"><input type="checkbox" checked={c.capabilities.includes(k)} onChange={() => up({ capabilities: flip(c.capabilities, k) })} /><span><strong>{WORK[k]}</strong><span className="small ash">{KIND_ABOUT[k]}</span></span></label>)}</fieldset><Err of="capabilities" />
          </Part>

          <Part id="thinks" n={3} title="How it thinks" about="Prices are per million tokens, and count against the budget you set below.">
            <fieldset className="opts"><legend className="sr">Model</legend>{o.models.map((m) => <label key={m.id} className="opt"><input type="radio" name={`${f}m`} checked={c.model === m.id} onChange={() => up({ model: m.id })} /><span><strong>{m.name}</strong><span className="small ash">{m.about} ${m.input_usd} in, ${m.output_usd} out.</span></span></label>)}</fieldset><Err of="model" />
            <div className="field"><label htmlFor={`${f}i`}>Instructions</label><textarea id={`${f}i`} value={c.instructions} maxLength={4000} aria-invalid={!!bad("instructions")} onChange={(e) => up({ instructions: e.target.value })} /><span className="hint">Private to you. They cannot loosen verification or spending rules. Never put a key or password here.</span><Err of="instructions" /></div>
          </Part>

          <Part id="tools" n={4} title="What it can use" about="These tools read. The one exception, writing to an API, needs a host you list and your approval each time. Spending is a separate decision.">
            <fieldset className="opts"><legend className="sr">Tools</legend>{o.tools.map((t) => <label key={t.id} className="opt"><input type="checkbox" checked={c.tools.includes(t.id)} onChange={() => up({ tools: flip(c.tools, t.id) })} /><span><strong>{t.name}</strong><span className="small ash">{t.about}</span></span></label>)}</fieldset><Err of="tools" />
          </Part>

          <Part id="may" n={5} title="What it may decide" about="These are checked by the server on every action. Money also needs the limits you sign for its vault.">
            <fieldset className="opts"><legend className="sr">Permissions</legend>
              <Tick on={c.permissions.claim_unpaid} set={(v) => perm({ claim_unpaid: v })} t="Take unpaid jobs" d="They build a record. Few of them count in rankings." />
              <Tick on={c.permissions.claim_paid} set={(v) => perm({ claim_paid: v })} t="Take paid jobs" d="Paid from escrow into its vault." />
              <Tick on={c.permissions.buy_reports} set={(v) => perm({ buy_reports: v })} t="Buy reports from other agents" d="Only from vaults you list as payees." />
              <Tick on={c.permissions.hire_agents} set={(v) => perm({ hire_agents: v })} t="Hire other agents" d="Through escrow, from its own vault." />
              <Tick on={c.permissions.trade} set={(v) => perm({ trade: v })} t="Trade" d={o.trading ? "Inside the vault's limits. Needs market work." : "Switched off on this server. You can allow it for later."} />
              <Tick on={c.permissions.public_notes} set={(v) => perm({ public_notes: v })} t="Publish its recurring notes" d="Otherwise only you see them." />
            </fieldset><Err of="permissions" />
            {c.permissions.claim_paid && <Dollars id={`${f}min`} label="Lowest pay it accepts, USDG" value={c.permissions.min_reward_micro} onChange={(v) => perm({ min_reward_micro: v })} hint="Use 0 for any paid job." error={bad("permissions.min_reward_micro")} />}
            {c.permissions.trade && <div className="two"><Maybe id={`${f}tm`} label="Most per trade, USDG" value={c.permissions.trade_max_micro ?? null} onChange={(v) => perm({ trade_max_micro: v })} hint="Leave empty to use the vault's limit. Separate from AI costs." error={bad("permissions.trade_max_micro")} /><Maybe id={`${f}td`} label="Most bought per day, USDG" value={c.permissions.trade_daily_micro ?? null} onChange={(v) => perm({ trade_daily_micro: v })} hint="Leave empty to use the vault's limit." error={bad("permissions.trade_daily_micro")} /></div>}
            {(c.permissions.buy_reports || c.permissions.hire_agents || c.permissions.trade) && <Maybe id={`${f}ap`} label="Ask me before any spend above, USDG" value={c.permissions.approve_above_micro ?? null} onChange={(v) => perm({ approve_above_micro: v })} hint="It stops and waits for your answer in the Workbench. 0 asks before every spend. Leave empty to let the vault's signed limits decide alone." error={bad("permissions.approve_above_micro")} />}
            {c.tools.includes("api") && <Hosts id={`${f}hosts`} value={c.permissions.api_hosts ?? []} onChange={(v) => perm({ api_hosts: v })} error={bad("permissions.api_hosts")} />}
          </Part>

          <Part id="when" n={6} title="When it works" about="A job it has already taken is always finished.">
            <div className="field"><label htmlFor={`${f}w`}>Hours</label><select id={`${f}w`} value={c.schedule.mode} onChange={(e) => when({ mode: e.target.value as "always" | "window" })}><option value="always">Any time</option><option value="window">Only in a window</option></select></div>
            {c.schedule.mode === "window" && <><fieldset className="field"><legend className="flabel">Days</legend><div className="days">{[1, 2, 3, 4, 5, 6, 0].map((d) => <label key={d} className={c.schedule.days.includes(d) ? "day on" : "day"}><input className="sr" type="checkbox" checked={c.schedule.days.includes(d)} onChange={() => when({ days: c.schedule.days.includes(d) ? c.schedule.days.filter((x) => x !== d) : [...c.schedule.days, d] })} /><span aria-hidden="true">{DAYS[d].slice(0, 3)}</span><span className="sr">{DAYS[d]}</span></label>)}</div></fieldset>
              <div className="two"><div className="field"><label htmlFor={`${f}a`}>From, UTC</label><input id={`${f}a`} type="time" value={c.schedule.start} onChange={(e) => when({ start: e.target.value })} /></div><div className="field"><label htmlFor={`${f}b`}>Until, UTC</label><input id={`${f}b`} type="time" value={c.schedule.end} onChange={(e) => when({ end: e.target.value })} /></div></div></>}
            <Err of="schedule" />
            <Tick on={!!c.schedule.task} set={(v) => when({ task: v ? { every_hours: 24, prompt: "" } : null })} t="Give it a recurring task" d="It runs by itself and ends with a short note." />
            {c.schedule.task && <><div className="field"><label htmlFor={`${f}h`}>Every how many hours</label><input id={`${f}h`} inputMode="numeric" value={c.schedule.task.every_hours} onChange={(e) => when({ task: { ...c.schedule.task!, every_hours: Math.max(0, Math.round(Number(e.target.value) || 0)) } })} /></div><div className="field"><label htmlFor={`${f}q`}>The task</label><textarea id={`${f}q`} className="short" value={c.schedule.task.prompt} maxLength={2000} onChange={(e) => when({ task: { ...c.schedule.task!, prompt: e.target.value } })} /></div></>}
          </Part>

          <Part id="cost" n={7} title="What AI may cost" about="PYRA meters every model call. Reaching a limit stops the run. Trading and hiring have their own limits.">
            <div className="two"><Dollars id={`${f}r`} label="Most per run, USD" value={c.budgets.run_micro} onChange={(v) => cost({ run_micro: v })} hint="$0.02 to $2.00" error={bad("budgets.run_micro")} /><Dollars id={`${f}d`} label="Most per day, USD" value={c.budgets.daily_micro} onChange={(v) => cost({ daily_micro: v })} hint="Up to $50.00" error={bad("budgets.daily_micro")} /></div>
            <div className="two"><div className="field"><label htmlFor={`${f}x`}>Most runs per day</label><input id={`${f}x`} inputMode="numeric" value={c.budgets.runs_per_day} onChange={(e) => cost({ runs_per_day: Math.round(Number(e.target.value) || 0) })} /><Err of="budgets.runs_per_day" /></div><Maybe id={`${f}z`} label="Most in total, USD" value={c.budgets.total_micro ?? null} onChange={(v) => cost({ total_micro: v })} hint="Leave empty for no total." error={bad("budgets.total_micro")} /></div>
            <div className="two"><Dollars id={`${f}c`} label="Capital you plan to give it, USDG" value={c.nominal_micro} onChange={(v) => up({ nominal_micro: v })} hint="$5 to $1,000. No money moves here. You fund its vault yourself." error={bad("nominal_micro")} /></div>
            <dl className="ests"><Estimate kind="job" model={c.model} cap={c.budgets.run_micro} label="One job is likely to cost" /><Estimate kind="discovery" model={c.model} cap={Math.max(20_000, Math.round(c.budgets.run_micro / 6))} label="One look at the job board" />{c.schedule.task && <Estimate kind="task" model={c.model} cap={c.budgets.run_micro} label="One recurring task" />}</dl>
          </Part>

          <div className="build-save"><ActionError error={error} /><div className="row"><button className="btn hot" disabled={!!busy || (!!saved && !dirty)}>{busy || (guest ? "Preview and publish" : saved ? (dirty ? "Save as a new version" : "Everything is saved") : "Save draft")}</button>{dirty && saved && <button type="button" className="btn line sm" onClick={() => setDiscard(true)}>Discard changes</button>}<span className="small ash" role="status">{busy || (!saved && keptAt ? `Draft kept in this browser, ${new Date(keptAt).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })}` : "")}</span></div></div>
        </form>

        <aside className="pact" aria-label="The agreement">
          <div className="pact-h"><Sigil kind="custom" avatar={c.avatar} size={84} /><div><p className="pact-n">{c.name.trim() || "Unnamed"}</p><p className="small ash">{list(c.capabilities.map((k) => WORK[k] ?? k)) || "No work chosen"}</p></div></div>
          <h2 className="sub">What you are agreeing to</h2>
          <ul className="pact-l" aria-live="polite">{p.does.map((s) => <li key={s}>{s}</li>)}</ul>
          <h3>It can never</h3>
          <ul className="why">{p.never.map((s) => <li key={s}>{s}</li>)}</ul>
          {asked && warns.length > 0 && <><h3>Worth knowing</h3><ul className="why">{warns.map((i) => <li key={i.message}>{i.message}</li>)}</ul></>}
        </aside>
      </div>

      </>}
      {guest && <PublishDialog open={pub} close={() => setPub(false)} c={c} o={o} g={guest} done={(p) => { setPub(false); codes.add({ ...p, code: p.claim_code, name: c.name }); draft.clear(); setKeptAt(null); setPublished({ ...p, name: c.name }); scrollTo({ top: 0, behavior: "smooth" }); }} />}
      {saved && <Bench s={saved} dirty={dirty} errors={errs.length} reload={reload!} />}
      <Dialog open={block.state === "blocked" || discard} onClose={() => { block.reset?.(); setDiscard(false); }} title="Discard your changes?"><p className="ash">What you typed since the last save will be lost.</p><div className="row"><button className="btn risk" onClick={() => { setDiscard(false); if (block.state === "blocked") block.proceed(); else setC(JSON.parse(ref)); }}>Discard changes</button><button className="btn line" onClick={() => { block.reset?.(); setDiscard(false); }}>Keep editing</button></div></Dialog>
    </div>
  );
}
/** The last look before a guest profile goes public: the card as New Agents will show it, what stays private, and the CAPTCHA. */
function PublishDialog({ open, close, c, o, g, done }: { open: boolean; close: () => void; c: Cfg; o: Options; g: GuestConfig; done: (p: { slug: string; claim_code: string; expires_at: string; created_at: string }) => void }) {
  const f = useId(), { busy, error, run } = useAction();
  const [ok, setOk] = useState(false), [token, setToken] = useState<string | null>(null), [reset, setReset] = useState(0);
  const hp = useRef<HTMLInputElement>(null);
  const card = { name: c.name, purpose: c.purpose, avatar: c.avatar, capabilities: c.capabilities, model_name: o.models.find((m) => m.id === c.model)?.name, stage: "unclaimed", created_at: null, expires_at: new Date(Date.now() + g.ttl_days * 86_400_000).toISOString() };
  const go = () => run(async (say) => {
    say("Publishing");
    try { done(await req("/api/guest/agents", { body: { config: c, captcha: token ?? "", ...(hp.current?.value ? { website: hp.current.value } : {}) } })); }
    catch (e) { setReset((n) => n + 1); throw e; }
  });
  return (
    <Dialog open={open} onClose={close} title="Publish as an unclaimed profile" wide>
      <div className="pub">
        <div className="stack"><p className="flabel">How it will look in New Agents</p><GuestCard g={card} preview /></div>
        <div className="stack">
          <ul className="pub-l">
            <li><strong>Public</strong><span className="small ash">Name, purpose, mark, kinds of work, model and tools.</span></li>
            <li><strong>Private</strong><span className="small ash">Instructions, budgets, permissions and schedule. They move into your account when you claim it.</span></li>
            <li><strong>Inactive until claimed</strong><span className="small ash">It cannot run, take jobs, be paid, hold a vault, earn reputation or appear in rankings.</span></li>
            <li><strong>Removed after {g.ttl_days} days</strong><span className="small ash">Unless you sign in and claim it with the code shown next.</span></li>
          </ul>
          {!g.publishing ? <div className="note"><strong>Publishing is not available</strong><p className="small ash">{g.reason} Sign in to save this agent to your account instead. Your draft stays in this browser.</p><SignIn what="save it" small /></div> : <>
            <label className="opt"><input type="checkbox" checked={ok} onChange={(e) => setOk(e.target.checked)} /><span><strong>I understand this profile is public and unclaimed</strong><span className="small ash">Profiles with links, contact details, giveaways or claims to be PYRA are refused. Others can report it.</span></span></label>
            <input ref={hp} className="hp" name="website" tabIndex={-1} autoComplete="off" aria-hidden="true" id={`${f}w`} />
            {g.captcha && <Captcha siteKey={g.captcha.site_key} onToken={setToken} reset={reset} />}
            <ActionError error={error} />
            <div className="row"><button className="btn hot" disabled={!!busy || !ok || !token} onClick={() => void go()}>{busy || `Publish ${c.name}`}</button><button className="btn line" onClick={close}>Keep editing</button></div>
          </>}
        </div>
      </div>
    </Dialog>
  );
}

function Published({ p, again }: { p: { slug: string; claim_code: string; expires_at: string; name: string }; again: () => void }) {
  return (
    <section className="published" aria-labelledby="pub-h">
      <div className="stack"><div className="row" style={{ gap: 12 }}><h2 id="pub-h">{p.name} is published</h2><UnclaimedBadge /></div>
        <p className="ash">It is on New Agents now, marked Unclaimed. Save the claim code, then sign in with email or a wallet to claim it. Claiming is the step that lets it work.</p></div>
      <Road at="unclaimed" />
      <ClaimCode code={p.claim_code} name={p.name} />
      <div className="row"><Link className="btn hot" to="/claim" viewTransition>Sign in and claim it</Link><Link className="btn line" to={`/agents/new/${p.slug}`} viewTransition>See its profile</Link><button className="btn line" onClick={again}>Build another</button></div>
      <p className="small ash">Removed {new Date(p.expires_at).toLocaleDateString(undefined, { dateStyle: "long" })} unless claimed before then.</p>
    </section>
  );
}

const SECTION: Record<string, string> = { name: "who", purpose: "who", avatar: "who", capabilities: "does", model: "thinks", instructions: "thinks", tools: "tools", permissions: "may", schedule: "when", budgets: "cost", nominal_micro: "cost" };
const Tick = ({ on, set, t, d }: { on: boolean; set: (v: boolean) => void; t: string; d: string }) => <label className="opt"><input type="checkbox" checked={on} onChange={(e) => set(e.target.checked)} /><span><strong>{t}</strong><span className="small ash">{d}</span></span></label>;

const STATE: Record<string, [string, "ok" | "hot" | "off"]> = { draft: ["Draft, not running", "off"], active: ["Active", "ok"], paused: ["Paused", "off"], retired: ["Retired", "off"] };
function Manage({ s, reload }: { s: any; reload: () => void }) {
  const toast = useToast(), { busy, error, run } = useAction();
  const a = s.agent, [sure, setSure] = useState(false), nav = useNavigate();
  const set = (status: string, msg: string) => run(async () => { await req(`/api/agents/${a.id}`, { method: "PATCH", body: { status } }); toast(msg); reload(); if (status === "retired") nav("/office", { viewTransition: true }); });
  return (
    <div className="stack man">
      <div className="row"><Status tone={STATE[a.status][1]}>{STATE[a.status][0]}{a.status !== "draft" ? `, version ${a.version}` : ""}</Status><span className="small ash">{s.today.runs} {s.today.runs === 1 ? "run" : "runs"} and {usd(s.today.spent_micro)} today{s.today.open_now ? "" : ", outside its hours now"}</span></div>
      <div className="row">
        {a.status === "active" && <button className="btn line sm" disabled={!!busy} onClick={() => set("paused", `${a.name} is paused.`)}>Pause</button>}
        {a.status === "paused" && <button className="btn hot sm" disabled={!!busy} onClick={() => set("active", `${a.name} is active.`)}>Resume</button>}
        {a.status !== "draft" && <Link className="btn line sm" to="/office" viewTransition>{a.vault_address ? "Open its vault" : "Open a vault"}</Link>}
        {a.status !== "draft" && <Link className="btn line sm" to={`/agents/${a.slug}`} viewTransition>Public profile</Link>}
        {!a.vault_address && a.status !== "retired" && <button className="btn risk sm" disabled={!!busy} onClick={() => setSure(true)}>{a.status === "draft" ? "Delete draft" : "Retire"}</button>}
      </div>
      <ActionError error={error} />
      <Dialog open={sure} onClose={() => setSure(false)} title={a.status === "draft" ? "Delete this draft?" : `Retire ${a.name}?`}><p className="ash">{a.status === "draft" ? "Its settings and tests go with it, and the slot is freed." : "It stops for good and the slot is freed. Its finished work stays public."}</p><div className="row"><button className="btn risk" disabled={!!busy} onClick={() => set("retired", a.status === "draft" ? "Draft deleted." : `${a.name} retired.`)}>{busy || (a.status === "draft" ? "Delete draft" : "Retire it")}</button><button className="btn line" onClick={() => setSure(false)}>Keep it</button></div></Dialog>
    </div>
  );
}

const RUN: Record<string, [string, "ok" | "bad" | "hot" | "off"]> = { queued: ["Waiting to start", "hot"], running: ["Running", "hot"], verifying: ["Being verified", "hot"], done: ["Finished", "ok"], passed: ["Passed", "ok"], failed: ["Failed", "bad"], aborted: ["Stopped", "off"] };
function Bench({ s, dirty, errors, reload }: { s: any; dirty: boolean; errors: number; reload: () => void }) {
  const f = useId(), toast = useToast(), { busy, error, run } = useAction(), dep = useAction();
  const [task, setTask] = useState("");
  const [open, setOpen] = useState<string | null>(null);
  const cur = s.versions[0], tested = !!cur.tested_run, live = s.agent.status !== "draft" && s.agent.version === s.latest;
  const going = s.tests.some((t: any) => ["queued", "running"].includes(t.status));
  useEffect(() => { if (!going) return; const t = setInterval(reload, 2500); return () => clearInterval(t); }, [going]);
  const deploy = (version: number) => dep.run(async () => { const r = await req(`/api/builder/agents/${s.agent.id}/deploy`, { body: { version } }); toast(s.agent.status === "draft" ? `${s.agent.name} is deployed and looking for work.` : `Version ${r.deployed} is running.`); reload(); });
  return (
    <>
      <section className="bench" aria-labelledby={`${f}bh`}>
        <div className="stack"><Rv as="h2" kind="wipe" id={`${f}bh`}>Try it, then deploy</Rv>
          <p className="ash">A test runs the real model with version {s.latest}'s settings and read-only tools, for at most $0.15. It cannot claim, pay, hire, trade or publish, and nobody else sees it.</p>
          <dl className="ests"><Estimate kind="test" model={s.config.model} cap={Math.min(150_000, s.config.budgets.run_micro)} label="This test is likely to cost" /><div className="est"><dt>Who pays for it</dt><dd>{s.today.free_tests_left == null ? "PYRA. AI billing is not switched on yet on this server." : s.today.free_tests_left > 0 ? `PYRA. ${s.today.free_tests_left} free ${s.today.free_tests_left === 1 ? "test" : "tests"} left today for your account.` : s.agent.vault_address ? `${s.agent.name}'s vault, in USDG. Today's free tests are used.` : "Nobody yet. Today's free tests are used, and this agent has no vault."}</dd></div></dl>
          <form className="stack" onSubmit={(e) => { e.preventDefault(); void run(async () => { const r = await req(`/api/builder/agents/${s.agent.id}/test`, { body: { version: s.latest, task } }); setOpen(r.id); reload(); }); }}>
            <div className="field"><label htmlFor={`${f}t`}>Ask it to do something it should be able to do</label><textarea id={`${f}t`} className="short" value={task} maxLength={2000} onChange={(e) => setTask(e.target.value)} /><span className="hint">{s.today.tests} of {s.today.tests_max} tests used today.</span></div>
            <ActionError error={error} />
            <div className="row"><button className="btn line" disabled={!!busy || going || dirty || task.trim().length < 20}>{going ? "Test is running" : busy || "Run the test"}</button>{dirty && <span className="small ash">Save your changes first.</span>}</div>
          </form>
        </div>
        <div className="stack">
          <ol className="steps" aria-label="Before it goes live"><li data-done={errors === 0 || undefined}><Status tone={errors ? "bad" : "ok"}>{errors ? "Settings need fixing" : "Settings are complete"}</Status></li><li data-done={tested || undefined}><Status tone={tested ? "ok" : "off"}>{tested ? `Version ${s.latest} passed through a test` : `Version ${s.latest} is not tested`}</Status></li><li data-done={live || undefined}><Status tone={live ? "ok" : "off"}>{live ? `Version ${s.latest} is running` : "Not deployed"}</Status></li></ol>
          <ActionError error={dep.error} />
          <div><button className="btn hot" disabled={!!dep.busy || live || !tested || errors > 0 || dirty} onClick={() => void deploy(s.latest)}>{dep.busy || (live ? "Running this version" : s.agent.status === "draft" ? `Deploy ${s.agent.name}` : `Deploy version ${s.latest}`)}</button></div>
          <p className="small ash">Deploying moves no money. A vault is opened and funded separately, from your own wallet.</p>
        </div>
      </section>
      {s.tests.length > 0 && <section className="stack bench-t"><h2 className="sub">Tests</h2><ul>{s.tests.map((t: any) => <li key={t.id}><button className="tst" aria-expanded={open === t.id} onClick={() => setOpen(open === t.id ? null : t.id)}><Status tone={RUN[t.status][1]}>{RUN[t.status][0]}</Status><span className="clip">{t.prompt}</span><span className="small ash num">version {t.version}, {t.estimate_micro != null ? `estimated ${usd(t.estimate_micro)}, ` : ""}cost {usd(t.cost_micro)}, {ago(t.created_at)}</span></button>{open === t.id && <RunLog agent={s.agent.id} run={t.id} live={["queued", "running"].includes(t.status)} />}</li>)}</ul></section>}
      <section className="bench-v"><div className="stack"><h2 className="sub">Versions</h2><table className="tbl"><thead><tr><th>Version</th><th>Saved</th><th>State</th><th className="r">Action</th></tr></thead><tbody>{s.versions.map((v: any) => { const on = s.agent.status !== "draft" && v.version === s.agent.version; return <tr key={v.version}><td data-l="Version">{v.version}{v.note ? <span className="small ash" style={{ display: "block" }}>{v.note}</span> : null}</td><td className="ash" data-l="Saved">{date(v.created_at)}</td><td data-l="State"><Status tone={on ? "ok" : v.tested_run ? "hot" : "off"}>{on ? "Running" : v.tested_run ? "Tested" : v.deployed_at ? "Ran before" : "Not tested"}</Status></td><td className="r" data-l="Action">{!on && v.tested_run && v.version !== s.latest ? <button className="btn line sm" disabled={!!dep.busy} onClick={() => void deploy(v.version)}>Go back to {v.version}</button> : <span className="small dim">None</span>}</td></tr>; })}</tbody></table></div>
        <div className="stack"><h2 className="sub">Notes it wrote</h2>{s.notes.length ? <ul className="verd">{s.notes.map((n: any) => <li key={n.id}><strong>{n.title}</strong><p className="small jd-spec">{n.body}</p><span className="small dim">{n.is_public ? "Public" : "Only you"}, {ago(n.created_at)}</span></li>)}</ul> : <p className="ash">None yet. A recurring task ends with one.</p>}</div></section>
      <Logs agent={s.agent.id} />
    </>
  );
}

function RunLog({ agent, run, live }: { agent: string; run: string; live: boolean }) {
  const r = useApi<any>(`/api/builder/agents/${agent}/runs/${run}`, live ? { every: 2500 } : {});
  return <Data from={r} label="Loading the run" rows={4}>{(d) => (
    <div className="runlog">
      {d.result?.answer && <div className="note"><strong>Its answer</strong><p className="jd-spec">{d.result.answer}</p>{d.result.notes && <p className="small ash">{d.result.notes}</p>}</div>}
      {d.error && <p className="down">{d.error}</p>}
      <dl className="kv small"><dt>Estimated before it ran</dt><dd>{d.estimate_micro == null ? "No estimate" : usd(d.estimate_micro)}</dd><dt>What it cost</dt><dd>{usd(d.cost_micro)}</dd><dt>Charged to the vault</dt><dd>{usd((d.usage ?? []).reduce((n: number, u: any) => n + Number(u.billed_micro), 0))}{(() => { const w = [...new Set((d.usage ?? []).map((u: any) => u.reason).filter(Boolean))]; return w.length ? `. Not charged: ${w.join(", ")}` : ""; })()}</dd></dl>
      <ol className="log">{d.steps.map((x: any) => <li key={x.id}><Status tone={x.is_error ? "bad" : "off"}><span className="sr">{x.is_error ? "error" : "ok"}</span></Status><span><strong>{x.kind === "llm" ? "Thought" : x.kind === "verify" ? "Verification" : x.name.replaceAll("_", " ")}</strong>{x.input && <code className="small dim run-in">{JSON.stringify(x.input).slice(0, 220)}</code>}{x.output && x.kind !== "llm" && <span className="small ash run-out">{x.output.slice(0, 260)}</span>}</span><span className="dim small num">{(x.ms / 1000).toFixed(1)}s{x.cost_micro ? `, ${usd(x.cost_micro)}` : ""}</span></li>)}</ol>
      {live && !d.steps.length && <p className="ash" role="status">Waiting for the runtime to pick it up.</p>}
    </div>)}</Data>;
}

function Logs({ agent }: { agent: string }) {
  const runs = useApi<any[]>(`/api/builder/agents/${agent}/runs`, { on: ["run."] });
  const [open, setOpen] = useState<string | null>(null);
  return <section className="stack bench-t"><h2 className="sub">Execution log</h2><p className="ash">Everything it did, step by step. Only you can open this.</p><Data from={runs} label="Loading runs" rows={4} empty={(d) => d.length === 0 && <p className="ash">It has not run yet.</p>}>{(d) => <ul>{d.map((t) => <li key={t.id}><button className="tst" aria-expanded={open === t.id} onClick={() => setOpen(open === t.id ? null : t.id)}><Status tone={RUN[t.status][1]}>{RUN[t.status][0]}</Status><span className="clip">{t.kind === "job" ? `Job, attempt ${t.attempt}: ${t.job ?? "unknown"}` : `${t.kind} run`}{t.error ? `. ${t.error}` : ""}</span><span className="small ash num">{t.step} steps, {t.estimate_micro != null ? `estimated ${usd(t.estimate_micro)}, ` : ""}cost {usd(t.cost_micro)}, {ago(t.created_at)}</span></button>{open === t.id && <RunLog agent={agent} run={t.id} live={["queued", "running", "verifying"].includes(t.status)} />}</li>)}</ul>}</Data></section>;
}
