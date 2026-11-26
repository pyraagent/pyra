import { env } from "./config.js";

/** Privy's public settings for this app. The same document every browser on the site downloads; no secret is involved. */
interface AppConfig { email_auth?: boolean; wallet_auth?: boolean; google_oauth?: boolean; twitter_oauth?: boolean; allowed_domains?: string[]; captcha_enabled?: boolean; embedded_wallet_config?: { mode?: string } }
export type Method = "email" | "google" | "twitter" | "wallet";
const FLAG: Record<Method, keyof AppConfig> = { email: "email_auth", google: "google_oauth", twitter: "twitter_oauth", wallet: "wallet_auth" };
/** What PYRA wants to offer, in this order. */
export const WANTED: Method[] = ["email", "google", "twitter", "wallet"];
const NAME: Record<Method, string> = { email: "Email", google: "Google", twitter: "X", wallet: "Wallet" };

let cached: { at: number; v: AppConfig | null } | null = null, loading: Promise<AppConfig | null> | null = null;
async function load(): Promise<AppConfig | null> {
  try {
    const r = await fetch(`https://auth.privy.io/api/v1/apps/${env.PRIVY_APP_ID}`, { headers: { "privy-app-id": env.PRIVY_APP_ID! }, signal: AbortSignal.timeout(5000) });
    return r.ok ? ((await r.json()) as AppConfig) : null;
  } catch { return null; }
}
async function settings(maxAge = 300_000): Promise<AppConfig | null> {
  if (!env.PRIVY_APP_ID || env.NODE_ENV === "test") return null;
  if (cached && Date.now() - cached.at < (cached.v ? maxAge : 20_000)) return cached.v;
  loading ??= load().then((v) => { cached = { at: Date.now(), v: v ?? cached?.v ?? null }; return cached.v; }).finally(() => { loading = null; });
  return loading;
}

/** Only methods that work. Offering one that is off in the dashboard shows people a button that fails. */
export const methodsFrom = (c: AppConfig | null): Method[] => (c ? WANTED.filter((m) => c[FLAG[m]] === true) : ["email", "wallet"]);
export const loginMethods = async () => methodsFrom(await settings());

export interface Check { name: string; ok: boolean; detail: string; fix?: string }
const DASH = "Open dashboard.privy.io, choose this app, then";
export function checksFrom(c: AppConfig | null, o: { appId: boolean; secret: boolean; admin: boolean }): Check[] {
  const out: Check[] = [{ name: "Privy app ID", ok: o.appId, detail: o.appId ? "Set on this server." : "PRIVY_APP_ID is empty, so nobody can sign in.", fix: o.appId ? undefined : "Set PRIVY_APP_ID in backend/.env and restart the API." }];
  if (!o.appId) return out;
  out.push({ name: "Privy app secret", ok: o.secret, detail: o.secret ? "Set. Wallets can be confirmed with Privy." : "PRIVY_APP_SECRET is empty, so linked wallets come only from a signed identity token.", fix: o.secret ? undefined : "Set PRIVY_APP_SECRET in backend/.env." });
  if (!c) return [...out, { name: "Privy settings", ok: false, detail: "Privy did not return this app's settings. Email and wallet are offered until it does.", fix: "Check that PRIVY_APP_ID is right and that this server can reach auth.privy.io." }];
  for (const m of WANTED) {
    const on = c[FLAG[m]] === true, social = m === "google" || m === "twitter";
    out.push({
      name: `${NAME[m]} sign-in`, ok: on, detail: on ? "On in Privy and offered here." : "Off in Privy, so PYRA does not offer it.",
      fix: on ? undefined : `${DASH} User management, Authentication, ${social ? "Socials" : "Basics"}, and turn on ${NAME[m]}.${social ? " Privy's shared credentials work for testing. Before a public launch add your own OAuth client, with Privy's redirect address https://auth.privy.io/api/v1/oauth/callback." : ""}`,
    });
  }
  const open = !c.allowed_domains?.length;
  out.push({ name: "Allowed domains", ok: !open, detail: open ? "Any site may use this app ID." : `Limited to ${c.allowed_domains!.length} domain${c.allowed_domains!.length === 1 ? "" : "s"}.`, fix: open ? `${DASH} Configuration, App settings, Domains, and list your site. Needed before a public launch.` : undefined });
  out.push({ name: "Sign-up CAPTCHA", ok: !!c.captcha_enabled, detail: c.captcha_enabled ? "On." : "Off, so accounts can be made by scripts.", fix: c.captcha_enabled ? undefined : `${DASH} turn on CAPTCHA under Authentication, Advanced.` });
  out.push({ name: "Administrator", ok: o.admin, detail: o.admin ? "At least one account can resolve disputes and open epochs." : "ADMIN_DIDS and HOUSE_OWNER_DID are empty.", fix: o.admin ? undefined : "Sign in once, copy your did:privy value, and set ADMIN_DIDS in backend/.env." });
  return out;
}
export async function authChecks(admin: boolean, fresh = false) {
  const c = await settings(fresh ? 0 : undefined);
  return { offered: methodsFrom(c), reached_privy: !!c, checks: checksFrom(c, { appId: !!env.PRIVY_APP_ID, secret: !!env.PRIVY_APP_SECRET, admin }) };
}
