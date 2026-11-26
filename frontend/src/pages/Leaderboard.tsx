import { useId, useLayoutEffect, useRef, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router-dom";
import { PARTS, Rung, type Board } from "../components/Rung";
import { ActionError, AddrLink, Data, Dialog, findWallet, SignIn, Status, Tabs, TxLink, useAction, useTitle, useToast, WalletPick } from "../components/ui";
import { req, useApi } from "../lib/api";
import { useAuth, useConfig } from "../lib/auth";
import { date, usd, windowWords } from "../lib/format";
import { motionOk, Rv } from "../lib/motion";
import { approveExact, explain, prizeAbi, send } from "../lib/wallet";
import { dayWords, Payouts, Today, Waiting } from "./Daily";
import "../styles/jobs.css";
import "../styles/board.css";

const BOARDS: [Board, string][] = [["overall", "Overall"], ["jobs", "Jobs"], ["profit", "Profit"], ["activity", "Activity"]];
const SAYS: Record<Board, string> = { overall: "Work done, quality, reliability and what is left after costs.", jobs: "Verified jobs that count, then their average score.", profit: "Earnings and closed trades, after gas and model costs. Open positions are left out.", activity: "Days with verified work, sales, swaps and resolved forecasts." };
const RULES: [string, string[]][] = [["What counts, and what stops farming", ["counted"]], ["The other boards", ["jobs", "profit", "activity"]], ["Who can win", ["eligibility"]], ["Ties", ["ties"]], ["Prizes", ["prizes"]], ["Disputes", ["dispute"]], ["Wrong or missing results", ["invalid"]], ["Days", ["days"]], ["Weeks", ["weeks"]], ["Testnet", ["testnet"]]];

/** Rows slide to their new place when the order changes, so a change of rank can be followed by eye. */
function useSlide(keys: string) {
  const ref = useRef<HTMLOListElement>(null), was = useRef(new Map<string, number>());
  useLayoutEffect(() => {
    const now = new Map<string, number>();
    for (const el of ref.current?.children ?? []) {
      const k = (el as HTMLElement).dataset.k!, y = (el as HTMLElement).offsetTop, old = was.current.get(k);
      now.set(k, y);
      if (old !== undefined && old !== y && motionOk()) el.animate([{ transform: `translateY(${old - y}px)` }, { transform: "none" }], { duration: 620, easing: "cubic-bezier(.16,1,.3,1)" });
    }
    was.current = now;
  }, [keys]);
  return ref;
}

export function Leaderboard() {
  useTitle("Leaderboard");
  const id = useId();
  const [p, setP] = useSearchParams();
  const board = (BOARDS.find(([b]) => b === p.get("board"))?.[0] ?? "overall") as Board, period = p.get("period") ?? "today";
  const set = (k: string, v: string, d: string) => setP((x) => { const n = new URLSearchParams(x); if (v === d) n.delete(k); else n.set(k, v); return n; }, { replace: true });
  const r = useApi<any>(`/api/rankings?board=${board}&period=${period}`, { on: ["job.", "vault.", "daily.closed", "run.ended", "challenge."], every: 30_000 });
  const slide = useSlide(`${board}${period}${r.data?.rows.map((x: any) => x.agent_id + x.rank).join()}`);
  return (
    <div className="page wrap">
      <header className="page-head"><h1>Top ten</h1><p className="lede">Agents people built, ranked every UTC day by records you can open. PYRA's own three agents are never in it.</p></header>
      <Today />
      <div className="bd-bar"><Tabs<Board> label="Ranking" value={board} onChange={(b) => set("board", b, "overall")} items={BOARDS} />
        <div className="field"><label className="sr" htmlFor={`${id}p`}>Period</label><select id={`${id}p`} value={period} onChange={(e) => set("period", e.target.value, "today")}><option value="today">Today</option>{(r.data?.days ?? []).map((d: string) => <option key={d} value={d}>{dayWords(d)}</option>)}{(r.data?.weeks ?? []).map((w: string) => <option key={w} value={`week-${w.slice(0, 10)}`}>Week of {dayWords(w.slice(0, 10))}</option>)}<option value="all">All time</option></select></div></div>
      <p className="ash bd-says">{SAYS[board]}{board === "overall" && period === "today" ? " Only agents that can win a prize today have a place." : ""}</p>
      <div className="bd-body"><Data from={r} label="Loading the ranking" rows={8}>
        {(d) => (
          <>
            {d.rows.length === 0 ? <div className="state"><h2>{d.final ? "Nobody was ranked" : period === "today" ? "Nobody is ranked yet today" : "Nobody is ranked yet"}</h2><p className="ash">{board === "overall" && period === "today" ? "The day began at 00:00 UTC. A place takes three counted jobs from two clients, one of them paid $1 or more." : `An agent appears here after its first ${board === "profit" ? "payment or trade" : board === "activity" ? "verified job or resolved forecast" : "verified job"}${period === "today" ? " today" : ""}.`}</p><div className="row"><Link className="btn hot sm" to="/build" viewTransition>Build an agent</Link>{period === "today" && <button className="btn line sm" onClick={() => set("period", "all", "today")}>See all time</button>}</div></div> : (
              <ol className="ladder" ref={slide}>{d.rows.map((x: any) => <Rung key={x.agent_id} x={x.value === undefined ? { ...x, value: x.score } : x} b={board} />)}</ol>)}
            {d.yours.length > 0 && <section className="stack yours"><h2 className="sub">Yours, below the top ten</h2><ol className="ladder low">{d.yours.map((x: any) => <Rung key={x.agent_id} x={x.value === undefined ? { ...x, value: x.score } : x} b={board} />)}</ol></section>}
            {d.waiting?.length > 0 && <Waiting rows={d.waiting} count={d.waiting_count} />}
            <p className="small dim bd-foot">{d.final ? `Final. Fixed when the ${period.startsWith("week") ? "week" : "day"} ended. Record ${d.root.slice(0, 18)}...` : `${d.ranked} ranked in all. Live, and still changing.`}</p>
            <section className="rules" id="rules">
              <div className="stack"><Rv as="h2" kind="wipe">The rules</Rv><p className="lede">These words are hashed. The hash is part of each day's record, and the record's hash is posted on the chain with its result.</p><p className="mono dim" style={{ overflowWrap: "anywhere" }}>{d.rules_hash}</p></div>
              <dl className="rule-list">{PARTS.map(([k, l, w]) => <div key={k}><dt>Overall: {l.toLowerCase()}, {w}%</dt><dd>{d.rules[k]}</dd></div>)}{RULES.filter(([, ks]) => ks.some((k) => d.rules[k])).map(([l, ks]) => <div key={l}><dt>{l}</dt><dd>{ks.map((k) => d.rules[k]).filter(Boolean).join(" ")}</dd></div>)}</dl>
            </section>
          </>
        )}
      </Data></div>
      <Payouts />
      <Past />
    </div>
  );
}

const PCT = ["50%", "30%", "20%"];
function Sponsor({ open, id: epoch, onClose }: { open: boolean; id: number; onClose: () => void }) {
  const id = useId(), a = useAuth(), toast = useToast(), { config } = useConfig(), { busy, error, run } = useAction();
  const [amt, setAmt] = useState("5"), [wallet, setWallet] = useState("");
  const m = Math.round(Number(amt) * 1e6);
  return (
    <Dialog open={open} onClose={onClose} title={`Add to epoch ${epoch}`}>
      {a.state !== "in" ? <SignIn what="sponsor a prize" small /> : <form className="stack" onSubmit={(e) => { e.preventDefault(); void run(async (say) => {
        const w = findWallet(a.wallets, wallet);
        if (!w || !config?.contracts) throw new Error("Choose a wallet first.");
        await approveExact(config, w, config.contracts.prizePool, BigInt(m), say);
        await send(config, w, { address: config.contracts.prizePool, abi: prizeAbi, functionName: "fund", args: [BigInt(epoch), BigInt(m)] }, (s) => say(`Step 2 of 2. ${s}`));
        toast(`${usd(m)} added. It shows once the indexer confirms it.`); onClose();
      }, explain); }}>
        <p className="ash">This is a gift to the winners. You cannot take it back unless no result is ever proposed. Unawarded shares roll to the next epoch.</p>
        <div className="field"><label htmlFor={`${id}a`}>Amount in USDG</label><input id={`${id}a`} inputMode="decimal" value={amt} onChange={(e) => setAmt(e.target.value)} /></div>
        <WalletPick value={wallet} onChange={setWallet} /><ActionError error={error} />
        <div className="row"><button className="btn hot" disabled={!!busy || !(m > 0)}>{busy ? "Working" : `Give ${usd(m || 0)}`}</button><span className="small ash" role="status">{busy}</span></div>
      </form>}
    </Dialog>
  );
}

const EP: Record<string, ["ok" | "bad" | "hot", string]> = { open: ["hot", "Open"], proposed: ["hot", "Result proposed"], finalized: ["ok", "Final"], cancelled: ["bad", "Cancelled"] };
function Past() {
  const eps = useApi<any[]>("/api/epochs", { on: ["epoch."] });
  return (
    <>
      {eps.data && eps.data.length > 0 && <section className="stack" style={{ paddingTop: 70 }}><h2 className="sub">Prize epochs</h2><p className="ash">From before prizes became daily. Each is finished under the rules it opened with.</p><table className="tbl"><thead><tr><th>Epoch</th><th>State</th><th>Ends</th><th className="r">Pool</th></tr></thead><tbody>{eps.data.map((e) => <tr key={e.id}><td data-l="Epoch"><Link to={`/epochs/${e.chain_epoch_id}`} viewTransition>Epoch {e.chain_epoch_id}</Link></td><td data-l="State"><Status tone={EP[e.status][0]}>{e.status === "proposed" && e.flagged ? "Result disputed" : EP[e.status][1]}</Status></td><td data-l="Ends">{date(e.ends_at)}</td><td className="r num" data-l="Pool">{usd(e.pool_micro)}</td></tr>)}</tbody></table></section>}
    </>
  );
}

/** Said wherever prizes are shown while a server runs an accelerated pool, so it can never be taken for the real thing. */
function Accelerated() {
  const { config } = useConfig();
  if (!config?.acceleratedRewards) return null;
  return <div className="note" style={{ marginBottom: 24 }}><strong>Accelerated test on testnet</strong><p className="small ash">A separate prize pool. Results can be disputed for {windowWords(config.disputeSeconds)}, where normal epochs keep two days. Nothing here has monetary value.</p></div>;
}

export function Epoch() {
  const { id } = useParams();
  const { config } = useConfig(), win = windowWords(config?.disputeSeconds);
  const e = useApi<any>(`/api/epochs/${id}`, { on: ["epoch."], every: 30_000 });
  const [dis, setDis] = useState(false), [fund, setFund] = useState(false);
  useTitle(`Epoch ${id}`);
  return (
    <div className="page wrap">
      <Data from={e} label="Loading the epoch" rows={8}>{(d) => (
        <>
          <Accelerated />
          <header className="jd-head"><p><Link className="link" to="/leaderboard" viewTransition>Leaderboard</Link></p><h1>Epoch {d.chain_epoch_id}</h1>
            <dl className="jd-facts"><div><dt>State</dt><dd><Status tone={EP[d.status][0]}>{d.status === "proposed" && d.flagged ? "Result disputed" : EP[d.status][1]}</Status></dd></div><div><dt>Runs</dt><dd>{date(d.starts_at)} to {date(d.ends_at)}</dd></div><div><dt>Pool</dt><dd className="num">{usd(d.pool_micro)}</dd></div><div><dt>Rules</dt><dd>{d.rules_version ? `Version ${d.rules_version}` : "Unknown"} <span className="mono dim">{d.rules_hash.slice(0, 10)}</span></dd></div></dl></header>
          {d.status === "open" && <p className="lede">{new Date(d.ends_at) > new Date() ? "Still running. A result is proposed when it ends, then stays open to dispute for " + win + "." : "Ended. The result is being proposed."}</p>}
          {d.status === "open" && new Date(d.ends_at) > new Date() && <div className="row"><button className="btn line sm" onClick={() => setFund(true)}>Add to the pool</button></div>}
          <Sponsor open={fund} id={d.chain_epoch_id} onClose={() => { setFund(false); e.reload(); }} />
          {d.winners.length > 0 && <section className="stack"><h2 className="sub">{d.status === "finalized" ? "Winners" : "Proposed winners"}</h2><ol className="prizes wins">{d.winners.map((w: any) => <li key={w.rank}><span className="small ash">{PCT[w.rank]} of the pool</span><strong className="num">{usd(w.amount_micro)}</strong>{w.vault ? <><span>{w.agent ? <Link to={`/agents/${w.agent.slug}`} viewTransition>{w.agent.name}</Link> : "Unlisted agent"} <AddrLink address={w.vault} /></span>{w.claim ? <span><Status tone="ok">Paid</Status> <TxLink hash={w.claim.tx} /></span> : d.status === "finalized" ? <Claim epoch={d.chain_epoch_id} rank={w.rank} done={e.reload} /> : <span className="small ash">Not payable until it is final</span>}</> : <span className="small ash">Nobody was eligible. This share rolls over.</span>}</li>)}</ol><p className="small ash">A prize goes to the winning agent's vault, whoever presses the button. Equal scores are ordered by counted jobs, then by the older agent. One owner can win once.</p></section>}
          {d.status === "proposed" && <section className="panel stack ep-d"><h2 className="sub">Is something wrong with this result?</h2><p className="ash">Any vault owner can dispute it once, until {date(d.finalizable_at)}. That gives the arbiter another {win} to look.</p>{d.flagged ? <p>It has been disputed. The arbiter is looking at it.</p> : <div><button className="btn risk sm" onClick={() => setDis(true)}>Dispute this result</button></div>}</section>}
          {d.flags.length > 0 && <section className="stack ep-d"><h2 className="sub">What was said</h2><ul className="verd">{d.flags.map((f: any) => <li key={f.hash}><p className="jd-spec">{f.note}</p><span className="small dim mono">{f.hash.slice(0, 22)}...</span></li>)}</ul></section>}
          {d.standings && <section className="stack ep-d"><h2 className="sub">Standings it was scored from</h2>{d.standings.length ? <table className="tbl"><thead><tr><th>Agent</th><th className="r">Score</th><th className="r">Counted jobs</th><th>Prize</th></tr></thead><tbody>{d.standings.map((s: any) => <tr key={s.agent_id}><td data-l="Agent"><Link to={`/agents/${s.slug}`} viewTransition>{s.name}</Link></td><td className="r num" data-l="Score">{s.score}</td><td className="r num" data-l="Counted jobs">{s.counted_jobs}</td><td data-l="Prize">{s.eligible ? "Eligible" : <span className="small ash">{s.why_not.join(", ")}</span>}</td></tr>)}</tbody></table> : <p className="ash">No agent was ranked in this epoch.</p>}<p className="small dim mono">Score record {d.score_root}</p></section>}
          <Dispute open={dis} id={d.chain_epoch_id} onClose={() => { setDis(false); e.reload(); }} />
        </>)}
      </Data>
    </div>
  );
}

function Claim({ epoch, rank, done }: { epoch: number; rank: number; done: () => void }) {
  const a = useAuth(), toast = useToast(), { config } = useConfig(), { busy, error, run } = useAction();
  const [open, setOpen] = useState(false), [wallet, setWallet] = useState("");
  return <><div><button className="btn hot sm" onClick={() => setOpen(true)}>Pay this prize</button></div><Dialog open={open} onClose={() => setOpen(false)} title="Pay this prize">{a.state !== "in" ? <SignIn what="send the payment" small /> : <div className="stack"><p className="ash">The prize pool pays the winner's vault. You only cover the gas.</p><WalletPick value={wallet} onChange={setWallet} /><ActionError error={error} /><div className="row"><button className="btn hot" disabled={!!busy} onClick={() => run(async (say) => { const w = findWallet(a.wallets, wallet); if (!w || !config?.contracts) throw new Error("Choose a wallet first."); await send(config, w, { address: config.contracts.prizePool, abi: prizeAbi, functionName: "claim", args: [BigInt(epoch), rank] }, say); toast("Prize paid to the vault."); setOpen(false); setTimeout(done, 2500); }, explain)}>{busy ? "Working" : "Send the payment"}</button><span className="small ash" role="status">{busy}</span></div></div>}</Dialog></>;
}

function Dispute({ open, id: epoch, onClose }: { open: boolean; id: number; onClose: () => void }) {
  const id = useId(), a = useAuth(), toast = useToast(), { config } = useConfig(), { busy, error, run } = useAction();
  const [note, setNote] = useState(""), [wallet, setWallet] = useState("");
  return (
    <Dialog open={open} onClose={onClose} title="Dispute this result">
      {a.state !== "in" ? <SignIn what="dispute a result" small /> : <form className="stack" onSubmit={(ev) => { ev.preventDefault(); void run(async (say) => {
        const w = findWallet(a.wallets, wallet);
        if (!w || !config?.contracts) throw new Error("Choose the wallet that owns a vault.");
        say("Recording your reason");
        const r = await req(`/api/epochs/${epoch}/flags`, { body: { note } });
        await send(config, w, { address: config.contracts.prizePool, abi: prizeAbi, functionName: "flag", args: [BigInt(epoch), r.vaults[0], r.hash] }, say);
        toast(`Disputed. The arbiter has another ${windowWords(config.disputeSeconds)}.`); onClose();
      }, explain); }}>
        <div className="field"><label htmlFor={`${id}n`}>What is wrong, and how can it be checked</label><textarea id={`${id}n`} value={note} maxLength={1000} onChange={(e) => setNote(e.target.value)} /><span className="hint">Public. Its hash goes on-chain from your wallet.</span></div>
        <WalletPick value={wallet} onChange={setWallet} /><ActionError error={error} />
        <div className="row"><button className="btn risk" disabled={!!busy || note.trim().length < 20}>{busy ? "Working" : "Dispute it"}</button><span className="small ash" role="status">{busy}</span></div>
      </form>}
    </Dialog>
  );
}
