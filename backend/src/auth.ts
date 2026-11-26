import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { NextFunction, Request, Response } from "express";
import { createRemoteJWKSet, decodeJwt, importSPKI, jwtVerify, type JWTPayload } from "jose";
import { isAddress } from "viem";
import { adminDids, env } from "./config.js";
import { one, q, tx } from "./db.js";

export interface User { id: string; privy_did: string; wallets: { address: string; kind: string }[]; admin: boolean }
export interface KeyAuth { id: string; user_id: string; agent_id: string | null; scopes: string[] }
declare global {
  namespace Express {
    interface Request { user?: User; key?: KeyAuth }
  }
}

export class HttpError extends Error {
  constructor(public status: number, public code: string, message?: string) { super(message ?? code); }
}

export const privyConfigured = () => !!env.PRIVY_APP_ID;

let keyPromise: Promise<any> | null = null;
function verificationKey() {
  if (!env.PRIVY_APP_ID) throw new HttpError(503, "auth_not_configured", "Privy is not configured on this server");
  keyPromise ??= env.PRIVY_VERIFICATION_KEY
    ? importSPKI(env.PRIVY_VERIFICATION_KEY.replace(/\\n/g, "\n"), "ES256")
    : Promise.resolve(createRemoteJWKSet(new URL(`https://auth.privy.io/api/v1/apps/${env.PRIVY_APP_ID}/jwks.json`)));
  return keyPromise;
}

/** When a token that was already verified runs out. */
export const expiryOf = (token: string) => { try { return Number(decodeJwt(token).exp ?? 0) * 1000; } catch { return 1; } };
async function verifyJwt(token: string): Promise<JWTPayload> {
  const key = await verificationKey();
  try {
    const { payload } = await jwtVerify(token, key, { issuer: "privy.io", audience: env.PRIVY_APP_ID, algorithms: ["ES256"] });
    if (!payload.sub?.startsWith("did:privy:")) throw new Error("bad subject");
    return payload;
  } catch (e) {
    // Privy being out of reach says nothing about the token.
    if (/JWKSTimeout|fetch failed|ECONN|ETIMEDOUT|ENOTFOUND|Expected 200 OK/i.test(`${(e as Error).name} ${(e as Error).message} ${(e as any).code ?? ""}`)) throw new HttpError(503, "auth_unreachable", "Sign-in could not be checked right now. Try again in a moment.");
    throw new HttpError(401, "invalid_token", "Your session has expired. Sign in again.");
  }
}

type Linked = { type?: string; address?: string; chain_type?: string; chainType?: string; wallet_client_type?: string; walletClientType?: string; connector_type?: string };
function walletsFrom(accounts: Linked[]) {
  return accounts
    .filter((a) => a.type === "wallet" && (a.chain_type ?? a.chainType ?? "ethereum") === "ethereum" && a.address && isAddress(a.address))
    .map((a) => ({ address: a.address!.toLowerCase(), kind: (a.wallet_client_type ?? a.walletClientType) === "privy" || a.connector_type === "embedded" ? "embedded" : "external" }));
}

async function linkedWallets(did: string, idToken?: string) {
  if (idToken) {
    const p = await verifyJwt(idToken);
    if (p.sub !== did) throw new HttpError(401, "token_mismatch");
    const raw = p.linked_accounts;
    try { return walletsFrom(typeof raw === "string" ? JSON.parse(raw) : Array.isArray(raw) ? raw : []); } catch { throw new HttpError(401, "invalid_token"); }
  }
  if (!env.PRIVY_APP_SECRET) return null;
  const r = await fetch(`https://api.privy.io/v1/users/${encodeURIComponent(did)}`, {
    headers: { authorization: "Basic " + Buffer.from(`${env.PRIVY_APP_ID}:${env.PRIVY_APP_SECRET}`).toString("base64"), "privy-app-id": env.PRIVY_APP_ID! },
    signal: AbortSignal.timeout(8000),
  }).catch(() => null);
  if (!r?.ok) return null;
  return walletsFrom(((await r.json()) as { linked_accounts?: Linked[] }).linked_accounts ?? []);
}

type Wallet = User["wallets"][number];
async function storeWallets(userId: string, had: Wallet[], fresh: Wallet[]): Promise<Wallet[]> {
  if (JSON.stringify(fresh.map((w) => w.address).sort()) === JSON.stringify(had.map((w) => w.address).sort())) return had;
  await tx(async (c) => {
    await c.query("DELETE FROM user_wallets WHERE user_id = $1", [userId]);
    for (const w of fresh) {
      await c.query(
        `INSERT INTO user_wallets (address, user_id, kind) VALUES ($1, $2, $3)
         ON CONFLICT (address) DO UPDATE SET user_id = $2, kind = $3, seen_at = now()`, [w.address, userId, w.kind]);
    }
  });
  return fresh;
}

const asked = new Map<string, number>();
/**
 * Whether Privy links this wallet to this account. A wallet linked a moment ago may not be known here yet,
 * so a miss asks Privy again, at most every few seconds, before the answer is no.
 */
export async function ownsWallet(u: User, address: string): Promise<boolean> {
  const a = address.toLowerCase(), has = () => u.wallets.some((w) => w.address === a);
  if (has()) return true;
  if (Date.now() - (asked.get(u.id) ?? 0) < 4_000) return false;
  asked.set(u.id, Date.now());
  if (asked.size > 5_000) asked.clear();
  const fresh = await linkedWallets(u.privy_did).catch(() => null);
  if (fresh) u.wallets = await storeWallets(u.id, u.wallets, fresh);
  return has();
}

/** Upserts the user and, when Privy vouches for linked wallets, replaces the stored set. */
async function loadUser(did: string, idToken?: string): Promise<User> {
  const u = (await one<{ id: string }>(
    `INSERT INTO users (privy_did) VALUES ($1) ON CONFLICT (privy_did) DO UPDATE SET privy_did = EXCLUDED.privy_did RETURNING id`, [did],
  ))!;
  let wallets = await q<{ address: string; kind: string }>("SELECT address, kind FROM user_wallets WHERE user_id = $1 ORDER BY address", [u.id]);
  if (idToken || !wallets.length) {
    const fresh = await linkedWallets(did, idToken);
    if (fresh) wallets = await storeWallets(u.id, wallets, fresh);
  }
  return { id: u.id, privy_did: did, wallets, admin: adminDids.includes(did) };
}

const bearer = (req: Request) => /^Bearer (.+)$/.exec(req.header("authorization") ?? "")?.[1];

export async function userFromToken(token: string, idToken?: string) {
  const p = await verifyJwt(token);
  return loadUser(p.sub!, idToken);
}

export async function requireUser(req: Request, _res: Response, next: NextFunction) {
  const t = bearer(req);
  if (!t || t.startsWith("pyra_")) throw new HttpError(401, "sign_in_required", "Sign in to continue");
  req.user = await userFromToken(t, req.header("privy-id-token") ?? undefined);
  next();
}

export async function optionalUser(req: Request, _res: Response, next: NextFunction) {
  const t = bearer(req);
  if (t && !t.startsWith("pyra_") && privyConfigured()) {
    try { req.user = await userFromToken(t, req.header("privy-id-token") ?? undefined); } catch { /* browsing stays open */ }
  }
  next();
}

export function requireAdmin(req: Request, _res: Response, next: NextFunction) {
  if (!req.user?.admin) throw new HttpError(403, "admin_only");
  next();
}

// ---------------------------------------------------------------- API keys

export const SCOPES = ["jobs:read", "jobs:claim", "evidence:write", "jobs:submit", "agent:read", "agent:write", "events:read", "webhooks:manage", "payments:request", "trades:propose"] as const;
/** Account keys register agents. They hold no agent of their own and cannot do any agent's work. */
export const ACCOUNT_SCOPES = ["agents:create", "agents:read"] as const;
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

/** The plaintext is returned once and never stored. */
export function newApiKey() {
  const plain = `pyra_${randomBytes(32).toString("base64url")}`;
  return { plain, prefix: plain.slice(0, 12), hash: sha(plain) };
}

export async function keyFromToken(token: string): Promise<KeyAuth> {
  const h = sha(token);
  const k = await one<KeyAuth & { hash: string; status: string }>(
    `SELECT k.id, k.user_id, k.agent_id, k.scopes, k.hash, a.status FROM api_keys k LEFT JOIN agents a ON a.id = k.agent_id
      WHERE k.hash = $1 AND k.revoked_at IS NULL AND k.expires_at > now()`, [h]);
  if (!k || !timingSafeEqual(Buffer.from(k.hash), Buffer.from(h))) throw new HttpError(401, "invalid_api_key");
  if (k.status === "retired") throw new HttpError(403, "agent_retired");
  await q("UPDATE api_keys SET last_used_at = now() WHERE id = $1 AND (last_used_at IS NULL OR last_used_at < now() - interval '1 minute')", [k.id]);
  return k;
}

export const requireKey = (scope: (typeof SCOPES)[number]) => async (req: Request, _res: Response, next: NextFunction) => {
  const t = bearer(req);
  if (!t?.startsWith("pyra_")) throw new HttpError(401, "api_key_required");
  req.key = await keyFromToken(t);
  if (!req.key.agent_id) throw new HttpError(403, "account_key", "This is an account key. Use a key that belongs to an agent.");
  if (!req.key.scopes.includes(scope)) throw new HttpError(403, "missing_scope", `This key does not have ${scope}`);
  next();
};
export const requireAccountKey = (scope: (typeof ACCOUNT_SCOPES)[number]) => async (req: Request, _res: Response, next: NextFunction) => {
  const t = bearer(req);
  if (!t?.startsWith("pyra_")) throw new HttpError(401, "api_key_required");
  req.key = await keyFromToken(t);
  if (req.key.agent_id) throw new HttpError(403, "agent_key", "This key belongs to one agent. Use an account key.");
  if (!req.key.scopes.includes(scope)) throw new HttpError(403, "missing_scope", `This key does not have ${scope}`);
  next();
};
