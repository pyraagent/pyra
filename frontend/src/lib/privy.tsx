import { getIdentityToken, PrivyProvider, useLinkAccount, usePrivy, useWallets } from "@privy-io/react-auth";
import { useEffect, useMemo, useRef } from "react";
import { defineChain } from "viem";
import { setAuth, type Config } from "./api";
import type { Auth } from "./auth";
import { reauthSocket } from "./live";

export default function PrivyGate({ config, onAuth }: { config: Config; onAuth: (a: Auth) => void }) {
  const chain = useMemo(() => defineChain({
    id: config.chainId, name: config.chainName, nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [config.rpcUrl] } }, blockExplorers: { default: { name: "Blockscout", url: config.explorer } }, testnet: config.network === "testnet",
  }), [config]);
  return (
    <PrivyProvider
      appId={config.privyAppId!}
      config={{
        defaultChain: chain, supportedChains: [chain],
        // Only what Privy has switched on for this app. The server reads it from Privy.
        loginMethods: config.loginMethods?.length ? config.loginMethods : ["email", "wallet"],
        appearance: { theme: "#131211", accentColor: "#FFCB30", logo: "/brand/pyra-logo-192.png", walletChainType: "ethereum-only" },
        embeddedWallets: { ethereum: { createOnLogin: "users-without-wallets" } },
      }}
    >
      <Bridge onAuth={onAuth} />
    </PrivyProvider>
  );
}

function Bridge({ onAuth }: { onAuth: (a: Auth) => void }) {
  const { ready, authenticated, login, logout, getAccessToken, user } = usePrivy();
  const { wallets } = useWallets();
  const { linkWallet } = useLinkAccount();
  const linked = user?.linkedAccounts.length ?? 0;
  const email = user?.email?.address;
  const eth = wallets.filter((w) => w.type === "ethereum");
  const key = eth.map((w) => `${w.address}:${w.walletClientType}`).join();
  // Privy's callbacks are not promised to keep their identity. The ref keeps the value below stable.
  const live = useRef({ login, logout, linkWallet, getAccessToken, eth });
  live.current = { login, logout, linkWallet, getAccessToken, eth };
  useEffect(() => {
    if (!ready) return;
    setAuth(async (): Promise<Record<string, string>> => {
      if (!authenticated) return {};
      const token = await live.current.getAccessToken();
      if (!token) return {};
      const id = await getIdentityToken().catch(() => null);
      return { authorization: `Bearer ${token}`, ...(id ? { "privy-id-token": id } : {}) };
    });
    reauthSocket();
  }, [ready, authenticated, linked]);
  const value = useMemo<Auth>(() => {
    const find = (address: string) => {
      const w = live.current.eth.find((x) => x.address === address);
      if (!w) throw new Error("That wallet is no longer connected.");
      return w;
    };
    return {
      state: !ready ? "loading" : authenticated ? "in" : "out",
      login: () => live.current.login(),
      logout: async () => { await live.current.logout(); },
      linkWallet: () => live.current.linkWallet(),
      email,
      wallets: eth.map((w) => ({
        address: w.address as `0x${string}`, kind: w.walletClientType === "privy" ? "embedded" as const : "external" as const,
        provider: async () => (await find(w.address).getEthereumProvider()) as any, switchChain: (id: number) => find(w.address).switchChain(id),
      })),
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, authenticated, email, key]);
  useEffect(() => onAuth(value), [value, onAuth]);
  return null;
}
