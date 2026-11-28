/** Test-only stand-in for src/lib/privy.tsx, aliased in by vite.e2e.config.ts and never part of a build. */
import { useEffect, useMemo, useState } from "react";
import { createWalletClient, http } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { setAuth, type Config } from "../src/lib/api";
import type { Auth } from "../src/lib/auth";
import { reauthSocket } from "../src/lib/live";

export default function FakePrivy({ config, onAuth }: { config: Config; onAuth: (a: Auth) => void }) {
  const [t, set] = useState<any>();
  useEffect(() => {
    const did = new URLSearchParams(location.search).get("did") ?? localStorage.getItem("e2e.did");
    if (!did) return;
    localStorage.setItem("e2e.did", did);
    void fetch(`http://localhost:8791/?did=${encodeURIComponent(did)}`).then((r) => r.json()).then((j) => {
      setAuth(async (): Promise<Record<string, string>> => ({ authorization: `Bearer ${j.access}`, "privy-id-token": j.id }));
      reauthSocket();
      set(j);
    });
  }, []);
  const value = useMemo<Auth>(() => {
    const did = new URLSearchParams(location.search).get("did") ?? localStorage.getItem("e2e.did");
    if (!t) return { state: did ? "loading" : "out", login() {}, async logout() {}, linkWallet() {}, wallets: [] };
    const account = privateKeyToAccount(t.pk);
    const chain = { id: config.chainId, name: "fork", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [config.rpcUrl] } } };
    const wc = createWalletClient({ account, chain, transport: http(undefined, { timeout: 120_000 }) });
    const request = async ({ method, params }: any): Promise<any> => {
      if (method === "eth_accounts" || method === "eth_requestAccounts") return [account.address];
      if (method === "eth_chainId") return `0x${config.chainId.toString(16)}`;
      if (method === "eth_sendTransaction" || method === "wallet_sendTransaction") return wc.sendTransaction({ to: params[0].to, data: params[0].data, value: params[0].value ? BigInt(params[0].value) : undefined });
      return wc.request({ method, params });
    };
    const provider: any = { on() {}, removeListener() {}, request };
    return { state: "in", login() {}, async logout() {}, linkWallet() {}, email: "owner@example.test", wallets: [{ address: account.address, kind: "embedded", provider: async () => provider, switchChain: async () => {} }] };
  }, [t, config]);
  useEffect(() => onAuth(value), [value, onAuth]);
  return null;
}
