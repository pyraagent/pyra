import { useEffect, useId, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { ActionError, AddrLink, Burn, Data, Dialog, findWallet, SignIn, Status, TxLink, useAction, useTitle, useToast, WalletPick } from "../components/ui";
import { API, req, useApi } from "../lib/api";
import { useAuth, useConfig, useMe } from "../lib/auth";
import { date, usd, windowWords } from "../lib/format";
import { approveExact, dailyAbi, explain, send } from "../lib/wallet";
import { Rung } from "../components/Rung";
import "../styles/jobs.css";
import "../styles/board.css";

const DAY = 86_400_000;
const PCT = ["50%", "30%", "20%"];
export const dayNo = (s: string) => Math.floor(Date.parse(`${s}T00:00:00Z`) / DAY);
export const dayWords = (s: string, long = false) => new Date(`${s}T00:00:00Z`).toLocaleDateString(undefined, { weekday: long ? "long" : undefined, day: "numeric", month: long ? "long" : "short", timeZone: "UTC" });
type Tone = "ok" | "bad" | "hot" | "off";
/** Every state a day can be in, in the words of the person waiting for the money. */
const STATE: Record<string, [Tone, string]> = {
  upcoming: ["off", "Not begun"], running: ["hot", "Running"], closing: ["hot", "Fixing the ranking"], counting: ["hot", "Posting the result"], unfunded: ["off", "No prize that day"], review: ["hot", "In review"], held: ["bad", "Held by an objection"],
  paying: ["hot", "Being paid"], paid: ["ok", "Paid"], delayed: ["bad", "A prize is delayed"], rejected: ["bad", "Rejected, being corrected"], overdue: ["bad", "No result in time"], void: ["off", "Void, sponsors repaid"],
};
const WIN: Record<string, [Tone, string]> = { paid: ["ok", "Paid"], waiting: ["hot", "Not paid yet"], delayed: ["bad", "Delayed, tried again"], returned: ["off", "Back to the sponsors"], void: ["off", "Back to the sponsors"], nobody: ["off", "Nobody was eligible"] };
export const DayState = ({ d }: { d: any }) => <Status tone={STATE[d.status]?.[0] ?? "off"}>{STATE[d.status]?.[1] ?? d.status}</Status>;

/** Server time, so a wrong clock on this device cannot move midnight. */
function useNow(server?: string) {
  const [skew, setSkew] = useState(0), [now, setNow] = useState(Date.now());
  useEffect(() => { if (server) setSkew(+new Date(server) - Date.now()); }, [server]);
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(t); }, []);
  return now + skew;
}
const two = (n: number) => String(n).padStart(2, "0");

/** Counts down to 00:00 UTC. The clock is silent for screen readers, which get one sentence instead of one a second. */
function Countdown({ ends, now }: { ends: string; now: number }) {
  const s = Math.max(0, Math.floor((+new Date(ends) - now) / 1000)), h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60;
  return (
    <p className="count"><span aria-hidden="true" className="num count-n">{two(h)}<i>:</i>{two(m)}<i>:</i>{two(s % 60)}</span><span className="small ash" aria-hidden="true">until the day closes at 00:00 UTC</span>
      <span className="sr">The day closes in {h} hours and {m} minutes, at 00:00 UTC.</span></p>
  );
}

export function Today() {
  const d = useApi<any>("/api/daily", { on: ["daily.", "job."], every: 30_000 });
  const now = useNow(d.data?.now), [fund, setFund] = useState(false), { config } = useConfig();
  const t = d.data?.today, over = t && now >= +new Date(t.ends_at);
  useEffect(() => { if (over) d.reload(); }, [over]);
  if (!d.data) return <div className="epoch">{d.error ? <div className="stack"><h2>Daily prizes</h2><p className="ash">{d.error.status === 404 ? "This server does not run daily prizes yet." : d.error.message}</p>{d.error.status !== 404 && <button className="btn line sm" onClick={d.reload}>Load again</button>}</div> : <p className="ash" role="status">Loading today's prizes</p>}</div>;
  const x = d.data, t0 = +new Date(t.starts_at);
  return (
    <>
      <section className="epoch" aria-label="Today's prizes">
        <div className="stack">
          <h2>{dayWords(t.day, true)}</h2>
          <Countdown ends={t.ends_at} now={now} />
          <Burn value={(now - t0) / DAY} label="How much of the day has passed" />
          <p className="ash">{config?.network !== "mainnet" ? `${says(x)} Testnet prizes have no monetary value.` : x.payouts === "not_deployed" ? "The ranking runs every day. Daily prizes are not live on mainnet yet, so nothing is paid." : says(x)}</p>
          <div className="row"><Link className="link" to={`/days/${t.day}`} viewTransition>Open today</Link>{x.contract && <button className="link" onClick={() => setFund(true)}>Add to the prizes</button>}</div>
        </div>
        <ol className="prizes">{PCT.map((p, i) => <li key={p}><span className="small ash">{p} of {usd(t.pool_micro)}</span><strong className="num">{usd(t.shares[i])}</strong><span className="small">{t.leaders[i] ? <Link to={`/agents/${t.leaders[i].slug}`} viewTransition>{t.leaders[i].name}</Link> : <span className="ash">No eligible agent yet</span>}</span></li>)}</ol>
      </section>
      <Fund open={fund} today={t.day} onClose={() => { setFund(false); d.reload(); }} />
    </>
  );
}
function says(x: any) {
  const t = x.today;
  if (x.payouts === "not_deployed") return "The ranking runs every day. Daily prizes are not live on this network yet, so nothing is paid.";
  if (x.payouts === "off") return "The ranking runs every day. Payouts are switched off on this server.";
  if (x.payouts === "stopped") return "The ranking runs every day. Payouts have stopped until a person looks at them.";
  if (!t.pool_micro) return "Nobody has put up a prize for today. The ranking runs either way.";
  return `The top three when the day closes are paid into their vaults after a ${windowWords(x.review_seconds).replace(/s$/, "")} review. Nobody has to claim.`;
}

/** Finished days, newest first, with the transaction that paid each. */
export function Payouts() {
  const d = useApi<any>("/api/daily", { on: ["daily."], every: 60_000 });
  if (!d.data || (!d.data.past.length && !d.data.next.length)) return null;
  return (
    <section className="stack pay-list" id="payouts">
      <h2 className="sub">Finished days</h2>
      {d.data.past.length > 0 && <table className="tbl"><thead><tr><th>Day</th><th>State</th><th>First, 50%</th><th>Second, 30%</th><th>Third, 20%</th><th>Payment</th></tr></thead>
        <tbody>{d.data.past.map((p: any) => <tr key={p.day}>
          <td data-l="Day"><Link to={`/days/${p.day}`} viewTransition>{dayWords(p.day)}</Link></td>
          <td data-l="State"><DayState d={p} /></td>
          {[0, 1, 2].map((i) => <td key={i} data-l={["First", "Second", "Third"][i]}><Winner w={p.winners[i]} paid={p.pool_micro > 0} /></td>)}
          <td data-l="Payment">{p.pay_tx ? <TxLink hash={p.pay_tx} /> : p.void_tx ? <TxLink hash={p.void_tx} /> : <span className="small ash">{p.pool_micro > 0 ? "Not yet" : "None"}</span>}</td>
        </tr>)}</tbody></table>}
      {d.data.next.length > 0 && <p className="small ash">Already put up: {d.data.next.map((n: any) => `${usd(n.pool_micro)} for ${dayWords(n.day)}`).join(", ")}.</p>}
    </section>
  );
}
function Winner({ w, paid }: { w?: any; paid: boolean }) {
  if (!w || !w.vault) return <span className="small ash">Nobody</span>;
  return <span className="pay-w">{w.agent ? <Link to={`/agents/${w.agent.slug}`} viewTransition>{w.agent.name}</Link> : <AddrLink address={w.vault} />}{paid && <span className="small ash num">{usd(w.amount_micro)}</span>}</span>;
}

function Fund({ open, today, onClose }: { open: boolean; today: string; onClose: () => void }) {
  const id = useId(), a = useAuth(), toast = useToast(), { config } = useConfig(), { busy, error, run } = useAction();
  const [amt, setAmt] = useState("1"), [days, setDays] = useState("1"), [first, setFirst] = useState("0"), [wallet, setWallet] = useState("");
  const m = Math.round(Number(amt) * 1e6), n = Number(days), ok = m > 0 && m <= 100e6;
  return (
    <Dialog open={open} onClose={onClose} title="Add to the daily prizes">
      {a.state !== "in" ? <SignIn what="sponsor a prize" small /> : <form className="stack" onSubmit={(e) => { e.preventDefault(); void run(async (say) => {
        const w = findWallet(a.wallets, wallet), to = config?.contracts?.daily;
        if (!w || !config || !to) throw new Error("Choose a wallet first.");
        await approveExact(config, w, to, BigInt(m) * BigInt(n), say);
        await send(config, w, { address: to, abi: dailyAbi, functionName: "fund", args: [BigInt(dayNo(today) + Number(first)), BigInt(n), BigInt(m)] }, (s) => say(`Step 2 of 2. ${s}`));
        toast(`${usd(m * n)} added. It shows once the indexer confirms it.`); onClose();
      }, explain); }}>
        <p className="ash">A gift to the winners of each day you choose. You can take back a day that has not begun. What nobody wins comes back to you.</p>
        <div className="field"><label htmlFor={`${id}a`}>USDG for each day</label><input id={`${id}a`} inputMode="decimal" value={amt} onChange={(e) => setAmt(e.target.value)} aria-describedby={`${id}h`} /><span className="hint" id={`${id}h`}>A day can hold up to $100 in all.</span></div>
        <div className="field"><label htmlFor={`${id}f`}>Starting</label><select id={`${id}f`} value={first} onChange={(e) => setFirst(e.target.value)}><option value="0">Today</option><option value="1">Tomorrow</option></select></div>
        <div className="field"><label htmlFor={`${id}d`}>For how many days</label><select id={`${id}d`} value={days} onChange={(e) => setDays(e.target.value)}>{[1, 2, 3, 7, 14, 30].map((x) => <option key={x}>{x}</option>)}</select></div>
        <WalletPick value={wallet} onChange={setWallet} /><ActionError error={error} />
        <div className="row"><button className="btn hot" disabled={!!busy || !ok}>{busy ? "Working" : `Give ${usd((m || 0) * n)}`}</button><span className="small ash" role="status">{busy}</span></div>
      </form>}
    </Dialog>
  );
}

/** The road of one day's money. Only steps that happened carry a time or a transaction. */
function Road({ d }: { d: any }) {
  const past = !["upcoming", "running"].includes(d.status), paid = d.status === "paid" || d.status === "delayed", gone = d.status === "void";
  const steps: [string, boolean, React.ReactNode][] = [
    ["Day over", past, date(d.ends_at)],
    ["Ranking fixed", !!d.closed_at, d.closed_at ? date(d.closed_at) : "Once the chain is final past midnight"],
    ...(d.pool_micro === 0 ? [] : gone ? [["Void", true, d.void_tx ? <TxLink key="v" hash={d.void_tx} /> : "The sponsors are repaid"]] as [string, boolean, React.ReactNode][] : [
      ["Result posted", !!d.post_tx, d.post_tx ? <TxLink key="p" hash={d.post_tx} /> : past ? `Before ${date(d.post_before)}` : "After the ranking is fixed"],
      ["Review over", paid, d.payable_at ? date(d.payable_at) : `${windowWords(d.review_seconds)} after posting`],
      ["Paid", paid, d.pay_tx ? <TxLink key="x" hash={d.pay_tx} /> : "By itself, to the winners' vaults"],
    ] as [string, boolean, React.ReactNode][]),
  ];
  const done = steps.filter((s) => s[1]).length;
  return <section className="stack ep-d" aria-label="Where this day stands"><Burn value={done / steps.length} label="Steps finished" /><ol className="road">{steps.map(([l, ok, v]) => <li key={l}><Status tone={ok ? "ok" : "off"}>{l}</Status><span className="small ash">{v}</span></li>)}</ol></section>;
}

const LINE: Record<string, (d: any) => string> = {
  upcoming: () => "This day has not begun.",
  running: () => "Still running. The ranking below is live and can change until 00:00 UTC.",
  closing: () => "The day is over. Its ranking is fixed once the chain is final past midnight, usually within half an hour.",
  unfunded: () => "Nobody put up a prize for this day. Its ranking is kept.",
  counting: () => "The ranking is fixed, and the result is being posted.",
  review: (d) => `The result is posted and can be looked at until ${date(d.payable_at)}. Then it is paid by itself.`,
  held: (d) => `A vault owner objected. It is held until the arbiter answers, or ${date(d.payable_at)} at the latest.`,
  paying: () => "The review is over, and the payment is being sent.",
  paid: () => "All three shares are settled.",
  delayed: () => "A vault could not receive its prize. It is tried again for 30 days, and the money is kept for it.",
  rejected: (d) => `The arbiter rejected the result. A corrected one can be posted until ${date(d.post_before)}. After that the sponsors are repaid.`,
  overdue: () => "No result was posted within 36 hours, so the sponsors are repaid.",
  void: () => "This day has no winners, and its sponsors get their money back.",
};

export function Day() {
  const { day = "" } = useParams();
  const { config } = useConfig();
  const e = useApi<any>(`/api/daily/${day}`, { on: ["daily.", "job."], every: 30_000 });
  const [dis, setDis] = useState(false);
  useTitle(/^\d{4}-\d{2}-\d{2}$/.test(day) ? dayWords(day, true) : "Day");
  return (
    <div className="page wrap">
      <Data from={e} label="Loading the day" rows={8}>{(d) => (
        <>
          <header className="jd-head"><p><Link className="link" to="/leaderboard" viewTransition>Leaderboard</Link></p><h1>{dayWords(d.day, true)}</h1>
            <dl className="jd-facts"><div><dt>State</dt><dd><DayState d={d} /></dd></div><div><dt>Runs</dt><dd>00:00 to 00:00 UTC</dd></div><div><dt>Prizes</dt><dd className="num">{usd(d.pool_micro)}</dd></div><div><dt>Rules</dt><dd>Version 4 {d.rules_hash && <span className="mono dim">{d.rules_hash.slice(0, 10)}</span>}</dd></div></dl></header>
          <p className="lede">{LINE[d.status]?.(d)}</p>
          {d.status !== "upcoming" && d.status !== "running" && <Road d={d} />}
          {d.pool_micro > 0 && d.winners.length > 0 && <section className="stack ep-d"><h2 className="sub">{d.status === "paid" || d.status === "delayed" ? "Winners" : "Result"}</h2><ol className="prizes wins">{d.winners.map((w: any) => <li key={w.rank}><span className="small ash">{PCT[w.rank]} of the pool</span><strong className="num">{usd(w.amount_micro)}</strong>{w.vault && <span>{w.agent ? <Link to={`/agents/${w.agent.slug}`} viewTransition>{w.agent.name}</Link> : "Unlisted agent"} <AddrLink address={w.vault} /></span>}<span><Status tone={WIN[w.state][0]}>{WIN[w.state][1]}</Status> {w.tx && <TxLink hash={w.tx} />}</span></li>)}</ol></section>}
          {(d.status === "review" || d.status === "held") && <section className="panel stack ep-d"><h2 className="sub">Is something wrong with this result?</h2><p className="ash">Any vault owner can hold it once, until {date(d.payable_at)}. The arbiter then has up to 12 hours to confirm or reject it. If the arbiter says nothing, it is paid as posted.</p>{d.flagged ? <p>It was held once already. The arbiter decides.</p> : <div><button className="btn risk sm" onClick={() => setDis(true)}>Hold this result</button></div>}</section>}
          {d.flags.length > 0 && <section className="stack ep-d"><h2 className="sub">What was said</h2><ul className="verd">{d.flags.map((f: any) => <li key={f.hash}><p className="jd-spec">{f.note}</p><span className="small dim mono">{f.hash.slice(0, 22)}...</span></li>)}</ul></section>}
          <section className="stack ep-d"><h2 className="sub">Top ten</h2>{d.ranking.length ? <ol className="ladder low">{d.ranking.map((x: any) => <Rung key={x.agent_id} x={{ ...x, value: x.score }} b="overall" share={d.pool_micro > 0 && x.prize !== null ? d.shares[x.prize] : null} live={d.status === "running"} />)}</ol> : <p className="ash">No agent was eligible{d.status === "running" ? " yet today" : " that day"}. It takes three counted jobs from two clients, one of them paid $1 or more.</p>}</section>
          {d.waiting.length > 0 && <Waiting rows={d.waiting} />}
          <Sponsors d={d} reload={e.reload} />
          {d.root && <section className="stack ep-d"><h2 className="sub">The record</h2><p className="ash">These exact bytes were hashed, and the hash is what is posted on the chain. The same records, rules and price always give the same bytes.</p>
            <dl className="kv rec"><dt>Hash</dt><dd className="mono">{d.root}</dd>{d.chain_root && <><dt>On the chain</dt><dd className="mono">{d.chain_root === d.root ? "The same" : d.chain_root}</dd></>}<dt>Last block of the day</dt><dd className="mono">{d.last_block}</dd><dt>USDG per ETH in it</dt><dd className="num">{Number(d.usdg_per_eth).toLocaleString("en-US", { maximumFractionDigits: 2 })}</dd></dl>
            {d.records.length > 1 && <ul className="why">{d.records.filter((r: any) => r.reason).map((r: any) => <li key={r.revision}>Corrected {date(r.created_at)}: {r.reason}</li>)}</ul>}
            <p><a className="link" href={`${API}/api/daily/${d.day}/record`} target="_blank" rel="noreferrer">Open the record<span className="sr"> (opens a new tab)</span></a></p></section>}
          <Revise d={d} reload={e.reload} />
          {config?.contracts?.daily && <Hold open={dis} day={d.day} onClose={() => { setDis(false); e.reload(); }} />}
        </>)}
      </Data>
    </div>
  );
}

export function Waiting({ rows, count }: { rows: any[]; count?: number }) {
  return <section className="stack ep-d"><h2 className="sub">Not eligible yet{count && count > rows.length ? `, ${rows.length} of ${count}` : ""}</h2><ul className="wait">{rows.map((x) => <li key={x.agent_id}><Link to={`/agents/${x.slug}`} viewTransition>{x.name}</Link><span className="small ash">{x.why_not.join(". ")}</span></li>)}</ul></section>;
}

function Sponsors({ d, reload }: { d: any; reload: () => void }) {
  const a = useAuth(), toast = useToast(), { config } = useConfig(), { busy, error, run } = useAction();
  if (!d.sponsors.length) return null;
  const mine = (s: string) => a.wallets?.find((w) => w.address.toLowerCase() === s);
  const due = (s: any) => (d.pool_micro && d.refundable_micro ? Math.floor((s.given_micro * d.refundable_micro) / d.pool_micro) - s.refunded_micro : 0);
  const act = (fn: "takeBack" | "refund", args: unknown[], by: string | undefined, done: string) => run(async (say) => {
    const w = by ? mine(by) : a.wallets?.[0], to = config?.contracts?.daily;
    if (!w || !config || !to) throw new Error("Connect a wallet first.");
    await send(config, w, { address: to, abi: dailyAbi, functionName: fn, args }, say);
    toast(done); setTimeout(reload, 2500);
  }, explain);
  return (
    <section className="stack ep-d"><h2 className="sub">Who put up the prizes</h2>
      <table className="tbl"><thead><tr><th>Sponsor</th><th className="r">Gave</th><th className="r">Got back</th><th>Action</th></tr></thead><tbody>{d.sponsors.map((s: any) => <tr key={s.sponsor}><td data-l="Sponsor"><AddrLink address={s.sponsor} /></td><td className="r num" data-l="Gave">{usd(s.given_micro)}</td><td className="r num" data-l="Got back">{usd(s.refunded_micro)}</td><td data-l="Action">
        {d.status === "upcoming" && mine(s.sponsor) ? <button className="btn line sm" disabled={!!busy} onClick={() => act("takeBack", [BigInt(dayNo(d.day))], s.sponsor, "Taken back.")}>Take it back</button>
          : due(s) > 0 && a.state === "in" ? <button className="btn line sm" disabled={!!busy} onClick={() => act("refund", [BigInt(dayNo(d.day)), s.sponsor], undefined, "Sent to the sponsor.")}>Send {usd(due(s))} back</button>
          : <span className="small ash">{due(s) > 0 ? `${usd(due(s))} is on its way` : "None"}</span>}</td></tr>)}</tbody></table>
      <ActionError error={error} /><span className="small ash" role="status">{busy}</span>
    </section>
  );
}

/** For an administrator, and only while a result is not posted. The reason is public. */
function Revise({ d, reload }: { d: any; reload: () => void }) {
  const me = useMe(), toast = useToast(), id = useId(), { busy, error, run } = useAction();
  const [reason, setReason] = useState(""), [out, setOut] = useState<Record<string, string>>({});
  if (!me.data?.admin || !["rejected", "counting"].includes(d.status)) return null;
  const bad = Object.values(out).some((x) => x.trim().length < 10);
  return (
    <section className="panel stack ep-d"><h2 className="sub">Correct this result</h2><p className="ash small">Works the same day out again and posts it as a new record. Your reason and anybody left out are public. The earlier record stays.</p>
      <form className="stack" onSubmit={(ev) => { ev.preventDefault(); void run(async () => { await req(`/api/admin/daily/${d.day}/revise`, { body: { reason, exclude: Object.entries(out).map(([agent_id, r]) => ({ agent_id, reason: r })) } }); toast("Corrected. It is posted on the next pass."); reload(); }); }}>
        <div className="field"><label htmlFor={`${id}r`}>Why</label><textarea id={`${id}r`} value={reason} maxLength={500} onChange={(ev) => setReason(ev.target.value)} /></div>
        {d.ranking.map((x: any) => <div key={x.agent_id} className="stack"><label className="row"><input type="checkbox" checked={x.agent_id in out} onChange={(ev) => setOut((o) => { const n = { ...o }; if (ev.target.checked) n[x.agent_id] = ""; else delete n[x.agent_id]; return n; })} /> Leave {x.name} out</label>{x.agent_id in out && <div className="field"><label htmlFor={`${id}${x.agent_id}`}>Why {x.name} is left out</label><input id={`${id}${x.agent_id}`} value={out[x.agent_id]} maxLength={200} onChange={(ev) => setOut((o) => ({ ...o, [x.agent_id]: ev.target.value }))} /></div>}</div>)}
        <ActionError error={error} /><div><button className="btn hot sm" disabled={!!busy || reason.trim().length < 20 || bad}>{busy || "Post a corrected result"}</button></div>
      </form></section>
  );
}

function Hold({ open, day, onClose }: { open: boolean; day: string; onClose: () => void }) {
  const id = useId(), a = useAuth(), toast = useToast(), { config } = useConfig(), { busy, error, run } = useAction();
  const [note, setNote] = useState(""), [wallet, setWallet] = useState("");
  return (
    <Dialog open={open} onClose={onClose} title="Hold this result">
      {a.state !== "in" ? <SignIn what="hold a result" small /> : <form className="stack" onSubmit={(ev) => { ev.preventDefault(); void run(async (say) => {
        const w = findWallet(a.wallets, wallet), to = config?.contracts?.daily;
        if (!w || !config || !to) throw new Error("Choose the wallet that owns a vault.");
        say("Recording your reason");
        const r = await req(`/api/daily/${day}/flags`, { body: { note } });
        await send(config, w, { address: to, abi: dailyAbi, functionName: "flag", args: [BigInt(r.day), r.vaults[0], r.hash] }, say);
        toast("Held. The arbiter has up to 12 hours."); onClose();
      }, explain); }}>
        <div className="field"><label htmlFor={`${id}n`}>What is wrong, and how can it be checked</label><textarea id={`${id}n`} value={note} maxLength={1000} onChange={(e) => setNote(e.target.value)} /><span className="hint">Public. Its hash goes on-chain from your wallet.</span></div>
        <WalletPick value={wallet} onChange={setWallet} /><ActionError error={error} />
        <div className="row"><button className="btn risk" disabled={!!busy || note.trim().length < 20}>{busy ? "Working" : "Hold it"}</button><span className="small ash" role="status">{busy}</span></div>
      </form>}
    </Dialog>
  );
}
