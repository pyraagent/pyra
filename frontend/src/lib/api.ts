import { useCallback, useEffect, useRef, useState } from "react";
import { onEvent } from "./live";

export const API = (import.meta.env.VITE_API_URL as string | undefined)?.replace(/\/$/, "") ?? "";

export class ApiError extends Error {
  constructor(public status: number, public code: string, message: string) { super(message); }
}

type Headers = Record<string, string>;
let authHeaders: () => Promise<Headers> = async () => ({});
let authEpoch = 0;
const authListeners = new Set<() => void>();
/** Set by the auth provider. Requests always ask for a fresh token. */
export function setAuth(fn: () => Promise<Headers>) {
  authHeaders = fn;
  authEpoch++;
  authListeners.forEach((l) => l());
}
export const getAuthHeaders = () => authHeaders();

export async function req<T = any>(path: string, o: { method?: string; body?: unknown } = {}): Promise<T> {
  let r: Response;
  try {
    r = await fetch(API + path, {
      method: o.method ?? (o.body === undefined ? "GET" : "POST"),
      headers: { ...(o.body === undefined ? {} : { "content-type": "application/json" }), ...(await authHeaders()) },
      body: o.body === undefined ? undefined : JSON.stringify(o.body),
    });
  } catch {
    throw new ApiError(0, "offline", "The PYRA API cannot be reached. Check your connection, then try again.");
  }
  const j = await r.json().catch(() => null);
  if (!r.ok || j === null) throw new ApiError(r.status, j?.error ?? "bad_response", j?.message ?? (r.status >= 500 || j === null ? "The PYRA API is not responding properly." : `Request failed (${j?.error ?? r.status})`));
  return j as T;
}

export interface Loaded<T> { data: T | undefined; error: ApiError | undefined; loading: boolean; reload: () => void }

/** Fetches once, then again when a matching live event lands, the tab regains focus or sign-in changes. */
export function useApi<T = any>(path: string | null, opts: { on?: string[]; every?: number } = {}): Loaded<T> {
  const [s, set] = useState<{ path: string | null; data?: T; error?: ApiError; loading: boolean }>({ path, loading: !!path });
  const seq = useRef(0);
  const load = useCallback(async () => {
    if (!path) return;
    const n = ++seq.current;
    try {
      const data = await req<T>(path);
      if (n === seq.current) set({ path, data, loading: false });
    } catch (e) {
      if (n === seq.current) set((p) => ({ path, data: p.path === path ? p.data : undefined, error: e as ApiError, loading: false }));
    }
  }, [path]);
  useEffect(() => {
    if (!path) { set({ path, loading: false }); return; }
    set((p) => (p.path === path ? { ...p, loading: p.data === undefined } : { path, loading: true }));
    void load();
    let t: ReturnType<typeof setTimeout> | undefined;
    // Bursts become one load. A stream that never pauses still gets one at least every second.
    let since = 0;
    const soon = () => { if (!t) since = Date.now(); else if (Date.now() - since > 650) return; clearTimeout(t); t = setTimeout(() => { t = undefined; void load(); }, 350); };
    const off = opts.on ? onEvent((e) => { if (opts.on!.some((p) => e.type.startsWith(p))) soon(); }) : undefined;
    const vis = () => { if (!document.hidden) soon(); };
    document.addEventListener("visibilitychange", vis);
    authListeners.add(soon);
    const iv = opts.every ? setInterval(() => { if (!document.hidden) void load(); }, opts.every) : undefined;
    return () => { clearTimeout(t); clearInterval(iv); off?.(); authListeners.delete(soon); document.removeEventListener("visibilitychange", vis); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path, load, opts.on?.join(), opts.every]);
  return { data: s.path === path ? s.data : undefined, error: s.error, loading: s.loading, reload: load };
}

export interface Config {
  network: string; chainId: number; chainName: string; rpcUrl: string; explorer: string; usdg: `0x${string}`;
  contracts: { factory: `0x${string}`; escrow: `0x${string}`; prizePool: `0x${string}`; swapAdapter: `0x${string}`; daily?: `0x${string}` | null } | null;
  operator: `0x${string}` | null; token?: { address: `0x${string}`; symbol: string; name: string; decimals: number } | null; privyAppId: string | null; loginMethods?: ("email" | "google" | "twitter" | "wallet")[]; billing?: { on: boolean; treasury: `0x${string}` | null }; disputeSeconds?: number; acceleratedRewards?: boolean; limits: { minFunded: number; maxFunded: number; maxAgents: number };
  ready: { auth: boolean; worker: boolean; runtime: boolean; contracts: boolean; execution: boolean; escrow: boolean; trading: boolean };
}
let configPromise: Promise<Config> | null = null;
export const loadConfig = () => (configPromise ??= req<Config>("/api/config").catch((e) => { configPromise = null; throw e; }));
