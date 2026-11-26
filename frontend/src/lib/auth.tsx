import { Component, createContext, lazy, Suspense, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { EIP1193Provider } from "viem";
import { loadConfig, useApi, type Config } from "./api";

export interface WalletHandle { address: `0x${string}`; kind: "embedded" | "external"; provider: () => Promise<EIP1193Provider>; switchChain: (id: number) => Promise<void> }
export interface Me { id: string; wallets: { address: string; kind: string }[]; admin: boolean; slots: { used: number; max: number; beyond: string } }
export interface Auth { state: "loading" | "unavailable" | "out" | "in"; reason?: string; login: () => void; logout: () => Promise<void>; linkWallet: () => void; wallets: WalletHandle[]; email?: string }

const Out: Auth = { state: "loading", login() {}, async logout() {}, linkWallet() {}, wallets: [] };
export const AuthCtx = createContext<Auth>(Out);
const CfgCtx = createContext<{ config?: Config; error?: Error; retry: () => void }>({ retry() {} });
export const useConfig = () => useContext(CfgCtx);
export const useAuth = () => useContext(AuthCtx);

// Privy is two thirds of everything this site downloads. It loads for people who have signed in here before, who are coming back
// from signing in, or who ask to. Everybody else can read the whole site without it.
const known = () => {
  if (import.meta.env.VITE_SIGN_IN_AT_ONCE) return true;
  try { if (Object.keys(localStorage).some((k) => k.startsWith("privy:"))) return true; } catch { /* storage is blocked */ }
  return /(^|; )privy-/.test(document.cookie) || /[?&]privy_/.test(location.search);
};
const PrivyGate = lazy(() => import("./privy"));

/** Sign-in is a third party's code and a separate download. If either fails, only sign-in is lost. */
class SignInBoundary extends Component<{ onFail: () => void; children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidCatch() { this.props.onFail(); }
  render() { return this.state.failed ? null : this.props.children; }
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [config, set] = useState<Config>();
  const [error, setError] = useState<Error>();
  const [n, again] = useState(0);
  useEffect(() => {
    let on = true;
    loadConfig().then((c) => { if (on) { set(c); setError(undefined); } }, (e) => on && setError(e));
    return () => { on = false; };
  }, [n]);
  // Readiness changes when a worker or contract comes online, so it is read again quietly.
  const fresh = useApi<Config>(config ? "/api/config" : null, { every: 30_000 });
  const cfg = fresh.data ?? config;
  const ctx = useMemo(() => ({ config: cfg, error, retry: () => again((x) => x + 1) }), [cfg, error]);
  const [session, setSession] = useState<Auth>(Out);
  const [wanted, want] = useState(known), asked = useRef(false);
  const onAuth = useCallback((a: Auth) => {
    setSession(a);
    if (asked.current && a.state !== "loading") { asked.current = false; if (a.state === "out") a.login(); }
  }, []);
  const quiet = useMemo<Auth>(() => ({ ...Out, state: "out", login() { asked.current = true; want(true); } }), []);
  const off: Auth = { ...Out, state: error ? "unavailable" : config && !config.privyAppId ? "unavailable" : "loading", reason: error ? "The PYRA API cannot be reached, so sign-in is not available." : "Sign-in is not configured on this deployment yet. Privy credentials need to be added to the server environment." };
  return (
    <CfgCtx.Provider value={ctx}>
      {/* Privy sits beside the app, not around it. Wrapping would remount every page when its chunk arrives. */}
      <AuthCtx.Provider value={config?.privyAppId ? (wanted ? session : quiet) : off}>{children}</AuthCtx.Provider>
      {config?.privyAppId && wanted && <SignInBoundary onFail={() => setSession({ ...Out, state: "unavailable", reason: "Sign-in could not start. Reload the page to try again. Browsing works without it." })}><Suspense fallback={null}><PrivyGate config={config} onAuth={onAuth} /></Suspense></SignInBoundary>}
    </CfgCtx.Provider>
  );
}

export function useMe() {
  const a = useAuth();
  return useApi<Me>(a.state === "in" ? "/api/me" : null, { on: ["agent.created", "agent.retired", "agent.updated"] });
}
