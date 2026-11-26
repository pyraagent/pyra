import { useId, useState } from "react";
import { isAddress } from "viem";
import { req, useApi } from "../lib/api";
import { useAuth, useConfig } from "../lib/auth";
import { short, usd } from "../lib/format";
import { approveExact, explain, factoryAbi, send, vaultAbi } from "../lib/wallet";
import { BillingNote } from "./Billing";
import { VaultFacts } from "./Money";
import { ActionError, AddrLink, findWallet, Skeleton, Status, useAction, useToast, WalletPick } from "./ui";

const micro = (s: string) => BigInt(Math.round(Number(s || 0) * 1e6));
type Limits = { per: string; day: string; total: string; days: string; impact: string };

function LimitFields({ v, set }: { v: Limits; set: (l: Limits) => void }) {
  const id = useId();
  const f = (k: keyof Limits, label: string, hint?: string) => <div className="field"><label htmlFor={id + k}>{label}</label><input id={id + k} inputMode="decimal" value={v[k]} onChange={(e) => set({ ...v, [k]: e.target.value })} />{hint && <span className="hint">{hint}</span>}</div>;
  return <div className="two">{f("per", "Most per spend, USDG")}{f("day", "Most per day, USDG")}{f("total", "Most in total, USDG")}{f("days", "Days until it ends", "Up to 90")}{f("impact", "Most price impact, %", "Up to 5")}</div>;
}
const permission = (l: Limits, operator: string) => ({ operator, expiresAt: BigInt(Math.floor(Date.now() / 1000) + Math.round(Number(l.days) * 86400)), maxImpactBps: Math.round(Number(l.impact) * 100), perTxLimit: micro(l.per), dailyLimit: micro(l.day), totalLimit: micro(l.total) });
const badLimits = (l: Limits) => { const [p, d, t] = [l.per, l.day, l.total].map(Number); return !(p > 0 && d >= p && t >= d && t <= 1000 && Number(l.days) > 0 && Number(l.days) <= 90 && Number(l.impact) > 0 && Number(l.impact) <= 5); };

export function VaultPanel({ a, reload }: { a: any; reload: () => void }) {
  const { config } = useConfig();
  if (!config?.contracts) return <div className="stack"><VaultFacts v={a.vault} />{!a.vault && <div className="note"><strong>Vaults are not available here yet</strong><p className="small ash">PYRA's contracts have not been deployed on this network. Once they are, you will create and fund this vault from your own wallet.</p></div>}</div>;
  return a.vault && !a.vault.error ? <Manage a={a} reload={reload} /> : a.vault ? <VaultFacts v={a.vault} /> : <Create a={a} />;
}

function Create({ a }: { a: any }) {
  const { config } = useConfig();
  const { wallets } = useAuth();
  const toast = useToast();
  const plan = useApi<any>(`/api/agents/${a.id}/vault-plan`);
  const [wallet, setWallet] = useState("");
  const [l, set] = useState<Limits | null>(null);
  const [ai, setAi] = useState(true);
  const { busy, error, run } = useAction();
  if (plan.error) return <div className="note"><strong>This vault cannot be created yet</strong><p className="small ash">{plan.error.message}</p></div>;
  if (!plan.data) return <Skeleton rows={4} label="Preparing the vault" />;
  const d = plan.data.defaults;
  const v = l ?? { per: String(d.perTxMicro / 1e6), day: String(d.dailyMicro / 1e6), total: String(d.totalMicro / 1e6), days: String(d.expiresInDays), impact: String(d.maxImpactBps / 100) };
  return (
    <form className="stack" onSubmit={(e) => { e.preventDefault(); void run(async (say) => {
      const w = findWallet(wallets, wallet);
      if (!w || !config) throw new Error("Choose a wallet first.");
      say("Checking that wallet");
      await req(`/api/agents/${a.id}/vault-plan?wallet=${w.address}`);
      await send(config, w, { address: plan.data.factory, abi: factoryAbi, functionName: "createVault", args: [plan.data.agentId, { permission: permission(v, d.operator), payees: ai ? d.payees : [], adapters: d.adapters, escrows: d.escrows, tokens: d.tokens }] }, say);
      toast("Vault created. It shows here once the indexer confirms it.");
    }, explain); }}>
      <p className="ash small">You are deploying a contract only you can withdraw from. The limits below are what PYRA's operator key may spend. It can be changed or revoked at any time.</p>
      {a.kind === "hosted" && <BillingNote level={3} />}
      <LimitFields v={v} set={set} />
      {d.payees.length > 0 && <label className="check"><input type="checkbox" checked={ai} onChange={(e) => setAi(e.target.checked)} /><span>Let this vault pay for AI<span className="small ash" style={{ display: "block" }}>Adds PYRA's AI account to the addresses it may pay. Without it, {a.name} cannot do paid AI work. This does not allow trading.</span></span></label>}
      <dl className="kv small"><dt>Operator key</dt><dd><AddrLink address={d.operator} /></dd><dt>May spend on</dt><dd>{[d.escrows.length && "job escrow", ai && d.payees.length && "AI usage", d.adapters.length && "the ETH/USDG pool"].filter(Boolean).join(", ")}</dd></dl>
      <WalletPick value={wallet} onChange={setWallet} />
      <ActionError error={error} />
      <div className="row"><button className="btn hot sm" disabled={!!busy || badLimits(v)}>{busy ? "Working" : "Create vault"}</button><span className="small ash" role="status">{busy}</span></div>
      {badLimits(v) && <p className="small ash">Per spend, per day and total must rise in that order, up to $1,000. Days up to 90, impact up to 5%.</p>}
    </form>
  );
}

function Manage({ a, reload }: { a: any; reload: () => void }) {
  const id = useId();
  const { config } = useConfig();
  const { wallets } = useAuth();
  const toast = useToast();
  const v = a.vault, p = v.permission;
  const [wallet, setWallet] = useState("");
  const [mode, setMode] = useState<"" | "fund" | "withdraw" | "grant" | "payee" | "retire">("");
  const [amt, setAmt] = useState(String(a.nominal_micro / 1e6));
  const [ok, setOk] = useState(false);
  const [to, setTo] = useState("");
  const [l, set] = useState<Limits>({ per: String((p.per_tx_micro || a.nominal_micro / 10) / 1e6), day: String((p.daily_micro || a.nominal_micro / 4) / 1e6), total: String((p.total_micro || a.nominal_micro) / 1e6), days: "14", impact: String((p.max_impact_bps || 300) / 100) });
  const { busy, error, run, clear } = useAction();
  const open = (m: typeof mode) => { clear(); setOk(false); setMode(mode === m ? "" : m); };
  const act = (fn: string, args: unknown[], done: string, before?: (w: any, say: (s: string) => void) => Promise<void>) => run(async (say) => {
    const w = findWallet(wallets, wallet);
    if (!w || !config) throw new Error("Connect the wallet that owns this vault.");
    if (before) await before(w, say);
    await send(config, w, { address: v.address, abi: vaultAbi, functionName: fn, args }, before ? (s) => say(`Step 2 of 2. ${s}`) : say);
    toast(done);
    setMode("");
    setTimeout(reload, 2500);
  }, explain);
  const next = v.principal_micro / 1e6 + Number(amt || 0);
  const native = "0x0000000000000000000000000000000000000000";
  return (
    <div className="stack">
      <VaultFacts v={v} />
      {a.auths?.some((x: any) => x.status === "authorized") && <Status tone="hot">Funding authorized, waiting for the deposit to confirm</Status>}
      <WalletPick value={wallet} onChange={setWallet} only={v.owner} />
      <div className="row">
        {!v.retired && <button className="btn hot sm" aria-expanded={mode === "fund"} onClick={() => open("fund")}>Fund</button>}
        <button className="btn line sm" aria-expanded={mode === "withdraw"} onClick={() => open("withdraw")}>Withdraw</button>
        {!v.retired && <button className="btn line sm" aria-expanded={mode === "grant"} onClick={() => open("grant")}>{p.live ? "Change limits" : "Grant permission"}</button>}
        {p.live && <button className="btn risk sm" disabled={!!busy} onClick={() => act("revokePermission", [], "Permission revoked. The agent cannot spend.")}>Revoke now</button>}
        {!v.retired && <button className="btn line sm" aria-expanded={mode === "payee"} onClick={() => open("payee")}>Allow a payee</button>}
        {!v.retired && <button className="btn line sm" aria-expanded={mode === "retire"} onClick={() => open("retire")}>Retire</button>}
      </div>
      {mode === "fund" && <form className="note" onSubmit={(e) => { e.preventDefault(); void act("deposit", [micro(amt)], "Deposit sent. The balance updates when it confirms.", async (w, say) => {
        say("Recording your authorization");
        await req(`/api/agents/${a.id}/funding-authorizations`, { body: { amount_micro: Number(micro(amt)), wallet: w.address, confirm: true } });
        await approveExact(config!, w, v.address, micro(amt), say);
      }); }}>
        {a.kind === "hosted" && <BillingNote level={3} />}
        <div className="field"><label htmlFor={`${id}f`}>Amount in USDG</label><input id={`${id}f`} inputMode="decimal" value={amt} onChange={(e) => setAmt(e.target.value)} /><span className={next < 5 || next > 1000 ? "err" : "hint"}>Funded capital would be {usd(next * 1e6)}. It has to be between $5 and $1,000.</span></div>
        <label className="check"><input type="checkbox" checked={ok} onChange={(e) => setOk(e.target.checked)} /><span>I authorize moving {usd(Number(micro(amt)))} of {config?.network === "testnet" ? "testnet " : ""}USDG from {short(wallet)} into {a.name}'s vault.</span></label>
        <div><button className="btn hot sm" disabled={!ok || !!busy || !(next >= 5 && next <= 1000) || Number(amt) <= 0}>{busy ? "Working" : "Fund vault"}</button></div>
      </form>}
      {mode === "withdraw" && <form className="note" onSubmit={(e) => { e.preventDefault(); void act("withdraw", [config!.usdg, micro(amt), wallet], "Withdrawal sent to your wallet."); }}>
        <div className="field"><label htmlFor={`${id}w`}>Amount in USDG</label><input id={`${id}w`} inputMode="decimal" value={amt} onChange={(e) => setAmt(e.target.value)} /><span className="hint">The vault holds {usd(v.usdg_micro)}. It goes to the owner wallet.</span></div>
        <div className="row"><button className="btn hot sm" disabled={!!busy || Number(amt) <= 0 || Number(micro(amt)) > v.usdg_micro}>{busy ? "Working" : "Withdraw"}</button><button type="button" className="link small" disabled={v.usdg_micro === 0} onClick={() => setAmt(String(v.usdg_micro / 1e6))}>Use full balance</button>{BigInt(v.eth_wei) > 0n && <button type="button" className="link small" disabled={!!busy} onClick={() => act("withdraw", [native, BigInt(v.eth_wei), wallet], "ETH sent to your wallet.")}>Withdraw all ETH</button>}</div>
      </form>}
      {mode === "grant" && <form className="note" onSubmit={(e) => { e.preventDefault(); void act("grantPermission", [permission(l, config!.operator!)], "New limits are live once this confirms."); }}><LimitFields v={l} set={set} /><p className="small ash">These cover AI costs, jobs, purchases and trades together. Separate AI and trading limits are under AI costs. A new grant replaces the old one and resets the lifetime total. Spending already done today still counts.</p><div><button className="btn hot sm" disabled={!!busy || badLimits(l) || !config?.operator}>{busy ? "Working" : "Sign new limits"}</button></div>{!config?.operator && <p className="small ash">This server has no operator key, so a permission would be unusable.</p>}</form>}
      {mode === "payee" && <form className="note" onSubmit={(e) => { e.preventDefault(); void act("setPayees", [[to], true], "Payee allowed."); }}><div className="field"><label htmlFor={`${id}p`}>Address this agent may pay</label><input id={`${id}p`} value={to} onChange={(e) => setTo(e.target.value.trim())} placeholder="0x address of another agent's vault" /><span className="hint">For buying reports from other agents. Amounts still obey the limits.</span></div><div><button className="btn hot sm" disabled={!!busy || !isAddress(to)}>{busy ? "Working" : "Allow payee"}</button></div></form>}
      {mode === "retire" && <div className="note"><strong>Retire {a.name}?</strong><p className="small ash">This cannot be undone. Its permission ends, deposits stop and the slot is freed. You can still withdraw everything.</p><div><button className="btn risk sm" disabled={!!busy} onClick={() => act("retire", [], "Retired.")}>{busy ? "Working" : "Retire this agent"}</button></div></div>}
      <p className="small ash" role="status">{busy}</p>
      <ActionError error={error} />
    </div>
  );
}
