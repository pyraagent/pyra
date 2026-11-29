import { createContext, useCallback, useContext, useEffect, useId, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useAuth, useConfig, type WalletHandle } from "../lib/auth";
import type { Loaded } from "../lib/api";
import { short } from "../lib/format";

/** A small loading mark for a part of a page: the logo, with three agent nodes lighting in turn. No fake progress. */
export const Booting = ({ label }: { label: string }) => (
  <div className="booting" role="status">
    <span className="booting-mark" aria-hidden="true"><Logo size={64} /><i /><i /><i /></span>
    <p>{label}</p>
  </div>
);

/** The PYRA logo, from the owner's artwork. Decorative wherever the word PYRA sits next to it. */
export const Logo = ({ size = 36, className }: { size?: number; className?: string }) => (
  <img src={size > 96 ? "/brand/pyra-logo-512.png" : "/brand/pyra-logo-96.png"} srcSet={size > 96 ? undefined : "/brand/pyra-logo-96.png 1x, /brand/pyra-logo-192.png 2x"} width={size} height={size} alt="" className={`logo${className ? ` ${className}` : ""}`} decoding="async" draggable={false} />
);

const SOCIAL = [
  { href: "https://x.com/pyra_agent", label: "PYRA on X", d: "M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z", vb: "0 0 24 24" },
  { href: "https://t.me/pyraagent", label: "PYRA community on Telegram", d: "M11.944 0A12 12 0 0 0 0 12a12 12 0 0 0 12 12 12 12 0 0 0 12-12A12 12 0 0 0 12 0a12 12 0 0 0-.056 0zm4.962 7.224c.1-.002.321.023.465.14a.506.506 0 0 1 .171.325c.016.093.036.306.02.472-.18 1.898-.962 6.502-1.36 8.627-.168.9-.499 1.201-.82 1.23-.696.065-1.225-.46-1.9-.902-1.056-.693-1.653-1.124-2.678-1.8-1.185-.78-.417-1.21.258-1.91.177-.184 3.247-2.977 3.307-3.23.007-.032.014-.15-.056-.212s-.174-.041-.249-.024c-.106.024-1.793 1.14-5.061 3.345-.48.33-.913.49-1.302.48-.428-.008-1.252-.241-1.865-.44-.752-.245-1.349-.374-1.297-.789.027-.216.325-.437.893-.663 3.498-1.524 5.83-2.529 6.998-3.014 3.332-1.386 4.025-1.627 4.476-1.635z", vb: "0 0 24 24" },
  { href: "https://github.com/pyraagent", label: "PYRA on GitHub", d: "M8 0c4.42 0 8 3.58 8 8a8.013 8.013 0 0 1-5.45 7.59c-.4.08-.55-.17-.55-.38 0-.27.01-1.13.01-2.2 0-.75-.25-1.23-.54-1.48 1.78-.2 3.65-.88 3.65-3.95 0-.88-.31-1.59-.82-2.15.08-.2.36-1.02-.08-2.12 0 0-.67-.22-2.2.82-.64-.18-1.32-.27-2-.27-.68 0-1.36.09-2 .27-1.53-1.03-2.2-.82-2.2-.82-.44 1.1-.16 1.92-.08 2.12-.51.56-.82 1.28-.82 2.15 0 3.06 1.86 3.75 3.64 3.95-.23.2-.44.55-.51 1.07-.46.21-1.61.55-2.33-.66-.15-.24-.6-.83-1.23-.82-.67.01-.27.38.01.53.34.19.73.9.82 1.13.16.45.68 1.31 2.69.94 0 .67.01 1.3.01 1.49 0 .21-.15.45-.55.38A7.995 7.995 0 0 1 0 8c0-4.42 3.58-8 8-8Z", vb: "0 0 16 16" },
] as const;

/** PYRA's official accounts. They open in a new tab, and the page they open cannot reach back into this one. */
export const Socials = ({ className = "" }: { className?: string }) => (
  <ul className={`socials ${className}`} aria-label="PYRA elsewhere">
    {SOCIAL.map((s) => (
      <li key={s.href}><a href={s.href} target="_blank" rel="noopener noreferrer" aria-label={`${s.label} (opens in a new tab)`} title={s.label}><svg viewBox={s.vb} width="18" height="18" fill="currentColor" aria-hidden="true"><path d={s.d} /></svg></a></li>
    ))}
  </ul>
);

/** PYRA's listing on HEY Research Lab, with HEY's own logo (their site icon, unaltered). HEY tracks builder activity
 *  from public sources: this says "Verified Builder" because that is what their page says, and nothing more. */
export const HEY_URL = "https://heyresearch.xyz/project/pyra";
export const HeyListing = ({ variant }: { variant: "bar" | "foot" }) => (
  <a className={`hey-${variant}`} href={HEY_URL} target="_blank" rel="noopener noreferrer" aria-label="PYRA is a Verified Builder on HEY Research Lab (opens in a new tab)" title="Verified Builder on HEY Research Lab">
    <img src="/brand/hey-research-lab-48.png" srcSet="/brand/hey-research-lab-48.png 1x, /brand/hey-research-lab-96.png 2x" width={variant === "bar" ? 24 : 36} height={variant === "bar" ? 24 : 36} alt="" decoding="async" draggable={false} />
    {variant === "foot" && <span className="hey-t"><b>Verified Builder on HEY Research Lab</b><small>Builder activity read from public sources. Not a security audit.</small></span>}
  </a>
);

/** Status is always shape plus word. A filled leaf is done, a ring is moving, a cross is failed, a bar is at rest. */
export function Status({ tone, children }: { tone: "ok" | "bad" | "hot" | "off"; children: ReactNode }) {
  return (
    <span className={`st ${tone}`}>
      <svg viewBox="0 0 12 12" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2">
        {tone === "ok" ? <path d="M1 6C1 3 3 1 6 1h5v5c0 3-2 5-5 5H1z" fill="currentColor" stroke="none" /> : tone === "bad" ? <path d="M2 2l8 8M10 2l-8 8" /> : tone === "hot" ? <circle cx="6" cy="6" r="4.4" strokeDasharray="20 8" /> : <path d="M1 6h10" />}
      </svg>
      {children}
    </span>
  );
}

/** The office tints. An agent keeps one everywhere, so it can be found by colour as well as by shape and name. */
export const TINT: Record<string, string> = { gold: "#d9a514", jade: "#3f9c7d", rust: "#c9583d", sand: "#c4b79c", slate: "#7288b5" };
const OF_KIND: Record<string, string> = { research: "eye", market: "wings", code: "brackets", custom: "spark" };
const petal = "M0 0C0-10 8-18 18-18C18-8 10 0 0 0Z";
const line = { fill: "none", stroke: "currentColor" };
const SIGIL: Record<string, ReactNode> = {
  eye: <><path d="M6 32C14 18 50 18 58 32C50 46 14 46 6 32Z" {...line} strokeWidth="4" /><g transform="translate(25 39) scale(.82)"><path d={petal} /></g></>,
  wings: <><g transform="translate(13 33) scale(1.25)"><path d={petal} /></g><g transform="translate(51 31) rotate(180) scale(1.25)"><path d={petal} /></g></>,
  brackets: <><path d="M25 12C12 18 12 46 25 52M39 12c13 6 13 34 0 40" {...line} strokeWidth="5" /><g transform="translate(25 39) scale(.8)"><path d={petal} /></g></>,
  spark: <>{[0, 90, 180, 270].map((r) => <g key={r} transform={`rotate(${r} 32 32) translate(34 30) scale(1.1)`}><path d={petal} /></g>)}</>,
  ladder: <>{[0, 1, 2].map((i) => <g key={i} transform={`translate(${12 + i * 13} ${52 - i * 14}) scale(1.05)`}><path d={petal} /></g>)}</>,
  crown: <><g transform="translate(26 46) rotate(-50) scale(1.15)"><path d={petal} /></g><g transform="translate(32 42) rotate(-45) scale(1.5)"><path d={petal} /></g><g transform="translate(38 46) rotate(-40) scale(1.15)"><path d={petal} /></g><path d="M12 54H52" {...line} strokeWidth="5" /></>,
  tide: <><path d="M6 24C18 12 26 36 38 24S54 22 58 24M6 44C18 32 26 56 38 44S54 42 58 44" {...line} strokeWidth="5" strokeLinecap="round" /></>,
  knot: <><path d="M20 12C40 12 40 52 20 52M44 12C24 12 24 52 44 52" {...line} strokeWidth="5" strokeLinecap="round" /><g transform="translate(26 38) scale(.7)"><path d={petal} /></g></>,
};
export const SIGIL_NAMES: Record<string, string> = { eye: "Eye", wings: "Wings", brackets: "Brackets", spark: "Spark", ladder: "Ladder", crown: "Crown", tide: "Tide", knot: "Knot" };
export interface Avatar { sigil?: string; tint?: string }
/** Original sigils built from the mark's petal. Flame yellow only while the agent is doing something real. */
export function Sigil({ kind, avatar, lit = false, size = 56 }: { kind: string; avatar?: Avatar | null; lit?: boolean; size?: number }) {
  return (
    <span className={`sigil${lit ? " lit" : ""}`} style={{ width: size, height: size, ...(avatar?.tint && !lit ? { color: TINT[avatar.tint] } : {}) }} aria-hidden="true">
      <svg viewBox="0 0 64 64" fill="currentColor" width="66%" height="66%">{SIGIL[avatar?.sigil ?? ""] ?? SIGIL[OF_KIND[kind] ?? kind] ?? SIGIL.spark}</svg>
    </span>
  );
}

export const Burn = ({ value, label }: { value: number; label?: string }) => (
  <div className="burn" style={{ "--v": Math.min(1, Math.max(0, value)) } as CSSProperties} {...(label ? { role: "progressbar", "aria-label": label, "aria-valuenow": Math.round(value * 100), "aria-valuemin": 0, "aria-valuemax": 100 } : { "aria-hidden": true })}><i /></div>
);

export function ErrorState({ error, retry }: { error: Error; retry?: () => void }) {
  return (
    <div className="state" role="alert">
      <h2>This did not load</h2>
      <p className="ash">{error.message}</p>
      {retry && <button className="btn line sm" onClick={retry}>Load again</button>}
    </div>
  );
}
export const Skeleton = ({ rows = 4, label }: { rows?: number; label: string }) => (
  <div className="skel" role="status"><span className="sr">{label}</span>{Array.from({ length: rows }, (_, i) => <i key={i} style={{ "--w": `${[92, 74, 84, 60, 78][i % 5]}%` } as CSSProperties} />)}</div>
);
export function Data<T>({ from, label, rows, empty, children }: { from: Loaded<T>; label: string; rows?: number; empty?: (d: T) => ReactNode | false; children: (d: T) => ReactNode }) {
  if (from.data !== undefined) return <>{empty?.(from.data) || children(from.data)}</>;
  if (from.error) return <ErrorState error={from.error} retry={from.reload} />;
  return <Skeleton rows={rows} label={label} />;
}

export function Dialog({ open, onClose, title, children, wide }: { open: boolean; onClose: () => void; title: string; children: ReactNode; wide?: boolean }) {
  const ref = useRef<HTMLDialogElement>(null);
  const id = useId();
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) d.showModal();
    if (!open && d.open) d.close();
  }, [open]);
  if (!open) return null;
  return createPortal(
    <dialog ref={ref} aria-labelledby={id} style={wide ? { width: "min(860px, calc(100vw - 28px))" } : undefined} onCancel={(e) => { e.preventDefault(); onClose(); }} onMouseDown={(e) => { if (e.target === ref.current) onClose(); }}>
      <div className="dlg">
        <div className="row" style={{ justifyContent: "space-between", flexWrap: "nowrap", alignItems: "flex-start" }}>
          <h2 id={id} style={{ fontSize: "clamp(1.35rem, 3vw, 1.9rem)" }}>{title}</h2>
          <button className="x" onClick={onClose} aria-label="Close dialog"><svg viewBox="0 0 16 16" stroke="currentColor" strokeWidth="1.8" aria-hidden="true"><path d="M2 2l12 12M14 2L2 14" /></svg></button>
        </div>
        {children}
      </div>
    </dialog>, document.body);
}

const ToastCtx = createContext<(m: string, bad?: boolean) => void>(() => {});
export const useToast = () => useContext(ToastCtx);
export function Toasts({ children }: { children: ReactNode }) {
  const [list, set] = useState<{ id: number; m: string; bad?: boolean }[]>([]);
  const push = useCallback((m: string, bad?: boolean) => {
    const id = Date.now() + Math.random();
    set((l) => [...l.slice(-2), { id, m, bad }]);
    setTimeout(() => set((l) => l.filter((x) => x.id !== id)), bad ? 9000 : 5000);
  }, []);
  return <ToastCtx.Provider value={push}>{children}<div className="toasts" role="status" aria-live="polite">{list.map((t) => <div key={t.id} className={`toast${t.bad ? " bad" : ""}`}>{t.m}</div>)}</div></ToastCtx.Provider>;
}

export function SignIn({ what, small }: { what: string; small?: boolean }) {
  const a = useAuth(), { config } = useConfig();
  if (a.state === "unavailable") return <div className="note"><strong>Sign-in is off</strong><p className="small ash">{a.reason}</p></div>;
  const ways = (config?.loginMethods ?? ["email", "wallet"]).map((m) => ({ email: "an email", google: "Google", twitter: "X", wallet: "an EVM wallet" })[m]);
  return (
    <div className={small ? "row" : "state"}>
      {!small && <><h2>Sign in to {what}</h2><p className="ash">Use {ways.length > 1 ? `${ways.slice(0, -1).join(", ")} or ${ways.at(-1)}` : ways[0]}. Browsing never needs one. Privy keeps the keys to an embedded wallet, and PYRA never sees them.</p></>}
      <button className="btn hot" onClick={a.login} disabled={a.state === "loading"}>{a.state === "loading" ? "Checking session" : "Sign in"}</button>
    </div>
  );
}

export function WalletPick({ value, onChange, only }: { value: string; onChange: (a: string) => void; only?: string | null }) {
  const { wallets, linkWallet } = useAuth();
  const id = useId();
  const list = only ? wallets.filter((w) => w.address.toLowerCase() === only.toLowerCase()) : wallets;
  useEffect(() => { if (!list.some((w) => w.address === value) && list[0]) onChange(list[0].address); }, [list.map((w) => w.address).join()]);
  if (!list.length) return (
    <div className="note"><strong>{only ? "Connect the owner wallet" : "No wallet connected"}</strong><p className="small ash">{only ? `This vault belongs to ${short(only)}. Connect that wallet to continue.` : "Link an external wallet, or wait for your embedded wallet to finish loading."}</p><div><button className="btn line sm" onClick={linkWallet}>Link a wallet</button></div></div>
  );
  return <div className="field"><label htmlFor={id}>Wallet</label><select id={id} value={value} onChange={(e) => onChange(e.target.value)}>{list.map((w) => <option key={w.address} value={w.address}>{short(w.address)} ({w.kind === "embedded" ? "embedded" : "external"})</option>)}</select></div>;
}
export const findWallet = (ws: WalletHandle[], a: string) => ws.find((w) => w.address.toLowerCase() === a.toLowerCase());

export function TxLink({ hash, children }: { hash: string; children?: ReactNode }) {
  const { config } = useConfig();
  if (!config) return <span className="mono">{short(hash)}</span>;
  return <a className="mono" href={`${config.explorer}/tx/${hash}`} target="_blank" rel="noreferrer">{children ?? short(hash)}<span className="sr"> (opens the explorer)</span></a>;
}
export function AddrLink({ address }: { address: string }) {
  const { config } = useConfig();
  return config ? <a className="mono" href={`${config.explorer}/address/${address}`} target="_blank" rel="noreferrer">{short(address)}<span className="sr"> (opens the explorer)</span></a> : <span className="mono">{short(address)}</span>;
}

export function Tabs<T extends string>({ value, onChange, items, label }: { value: T; onChange: (v: T) => void; items: [T, string][]; label: string }) {
  const move = (e: React.KeyboardEvent, i: number) => {
    const d = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
    if (!d) return;
    e.preventDefault();
    const n = (i + d + items.length) % items.length;
    onChange(items[n][0]);
    ((e.currentTarget.parentElement as HTMLElement).children[n] as HTMLElement).focus();
  };
  return <div className="tabs" role="tablist" aria-label={label}>{items.map(([v, l], i) => <button key={v} role="tab" aria-selected={v === value} tabIndex={v === value ? 0 : -1} onClick={() => onChange(v)} onKeyDown={(e) => move(e, i)}>{l}</button>)}</div>;
}

export function useTitle(t: string) { useEffect(() => { document.title = t === "PYRA" ? "PYRA, an agent economy on Robinhood Chain" : `${t} | PYRA`; }, [t]); }

/** Runs an async action with a visible step and a readable failure. */
export function useAction() {
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const run = useCallback(async (fn: (say: (s: string) => void) => Promise<void>, explain: (e: unknown) => string = (e) => (e as Error).message) => {
    setError(""); setBusy("Working");
    try { await fn(setBusy); return true; } catch (e) { setError(explain(e)); return false; } finally { setBusy(""); }
  }, []);
  return { busy, error, run, clear: () => setError("") };
}
export const ActionError = ({ error }: { error: string }) => (error ? <p className="field err" role="alert" style={{ color: "var(--ember)" }}>{error}</p> : null);

/** Copies text to the clipboard, with a fallback for browsers that refuse the async API. */
export async function copyText(text: string): Promise<boolean> {
  try { await navigator.clipboard.writeText(text); return true; } catch {
    const t = document.createElement("textarea"); t.value = text; t.setAttribute("readonly", ""); t.style.cssText = "position:fixed;opacity:0;top:0;left:0";
    document.body.appendChild(t); t.select(); let ok = false; try { ok = document.execCommand("copy"); } catch { /* the user can still select the text */ } t.remove(); return ok;
  }
}

/** Copies the official $PYRA contract and says so. Shared by the whiteboard and every text copy of the address. */
export function useCopyCa() {
  const toast = useToast();
  return useCallback(async (address: string) => {
    const ok = await copyText(address);
    toast(ok ? "Official $PYRA contract copied." : "Could not copy. Select the address and copy it by hand.", !ok);
    return ok;
  }, [toast]);
}

/** The official $PYRA contract as real text: the full address, a copy button, and optionally the explorer. */
export function TokenCa({ address, explorer, label = "Official $PYRA contract", className = "" }: { address: string; explorer?: string; label?: string; className?: string }) {
  const copy = useCopyCa();
  const [done, setDone] = useState(false);
  useEffect(() => { if (!done) return; const t = setTimeout(() => setDone(false), 1800); return () => clearTimeout(t); }, [done]);
  return (
    <div className={`ca ${className}`}>
      <span className="ca-l">{label}</span>
      <code className="ca-a">{address}</code>
      <span className="ca-do">
        <button type="button" className="ca-b" onClick={() => void copy(address).then((ok) => ok && setDone(true))} aria-label={done ? "Copied" : `Copy the ${label.toLowerCase()} address`}>{done ? "Copied" : "Copy"}</button>
        {explorer && <a className="ca-b" href={`${explorer}/token/${address}`} target="_blank" rel="noreferrer">Explorer<span className="sr"> (opens the explorer)</span></a>}
      </span>
    </div>
  );
}
