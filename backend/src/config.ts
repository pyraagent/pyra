import "dotenv/config";
import { existsSync, readFileSync } from "node:fs";
import { defineChain, getAddress, isAddress, type Address, type Hex } from "viem";
import { z } from "zod";

/**
 * Mainnet execution is a code-level switch on purpose. Reading mainnet is allowed by setting
 * PYRA_NETWORK=mainnet; signing on it needs this constant changed in a reviewed commit.
 * Approved by the owner on 26 November 2026 (approval B), after the five contracts were deployed and verified.
 * Trading stays off by setting; launch limits are in deploy/shared-vps/enable-mainnet.sh.
 */
export const MAINNET_EXECUTION_APPROVED: boolean = true;

/** Any NAME can come from a file instead, as NAME_FILE. Mounted secrets then never appear in a process list or a container's settings. */
for (const k of Object.keys(process.env)) if (k.endsWith("_FILE") && /KEY|SECRET|TOKEN|DATABASE_URL|RPC_URL/.test(k)) {
  const name = k.slice(0, -5), file = process.env[k]!.trim();
  if (file && !process.env[name]) process.env[name] = readFileSync(file, "utf8").trim();
}

const bool = z.enum(["true", "false"]).default("false").transform((v) => v === "true");
const opt = z.string().optional().transform((v) => (v && v.trim() ? v.trim() : undefined));
const key = opt.refine((v) => !v || /^0x[0-9a-fA-F]{64}$/.test(v), "must be a 32-byte hex key");

const Env = z.object({
  NODE_ENV: z.string().default("development"),
  PORT: z.coerce.number().default(8787),
  DATABASE_URL: z.string().min(1, "DATABASE_URL is required"),
  DATABASE_SSL: bool,
  PYRA_NETWORK: z.enum(["testnet", "mainnet"]).default("testnet"),
  /** One endpoint, or several separated by commas. The first that works is used, and the others stand in for it. */
  RPC_URL: opt,
  PUBLIC_RPC_URL: opt,
  /** The $PYRA token, launched by the owner elsewhere. Shown only after the chain confirms its symbol is PYRA. Mainnet only. */
  /** Launch limits. The largest funding target an agent may set, and the largest reward a job may offer, in USDG micro. */
  MAX_FUNDED_MICRO: z.coerce.number().int().min(5_000_000).max(1_000_000_000).default(1_000_000_000),
  MAX_JOB_REWARD_MICRO: z.coerce.number().int().min(1).max(1_000_000_000).default(1_000_000_000),
  PYRA_TOKEN: opt.refine((v) => !v || isAddress(v), "must be an address"),
  PYRA_DEPLOYMENT_FILE: opt,
  PYRA_CONTRACTS: opt,
  /** How many proxies stand in front of this server. Zero means a client's own X-Forwarded-For is ignored. */
  TRUST_PROXY: z.coerce.number().int().min(0).max(5).default(0),
  /** Where problems are posted as {text, content}, which Slack and Discord both accept. Empty posts nothing. */
  ALERT_WEBHOOK_URL: opt.refine((v) => !v || /^https:\/\//.test(v), "must be https"),
  /** Set, the worker writes a copy of the database here once a day. BACKUP_KEY, 64 hex characters, encrypts it. */
  BACKUP_DIR: opt,
  BACKUP_KEY: opt.refine((v) => !v || /^[0-9a-fA-F]{64}$/.test(v), "must be 64 hex characters"),
  BACKUP_KEEP: z.coerce.number().int().min(1).max(365).default(14),
  /** Below this much ETH a signing key counts as low. */
  LOW_GAS_WEI: z.string().regex(/^\d+$/).default("20000000000000").transform(BigInt),
  CORS_ORIGINS: z.string().default("http://localhost:5173"),
  PUBLIC_API_URL: opt,

  PRIVY_APP_ID: opt,
  PRIVY_APP_SECRET: opt,
  PRIVY_VERIFICATION_KEY: opt,
  HOUSE_OWNER_DID: opt,
  ADMIN_DIDS: z.string().default(""),

  ANTHROPIC_API_KEY: opt,
  PYRA_MODEL: z.string().default("claude-opus-5-5"),
  PYRA_REVIEW_MODEL: z.string().default("claude-opus-5-5"),
  PYRA_EFFORT: z.enum(["low", "medium", "high"]).default("medium"),
  RUN_BUDGET_MICRO: z.coerce.number().int().positive().default(600_000),

  OPERATOR_PRIVATE_KEY: key,
  COORDINATOR_PRIVATE_KEY: key,
  VERIFIER_PRIVATE_KEY: key,
  TRADING_ENABLED: bool,
  MIN_POOL_USDG: z.coerce.number().default(1000),

  /** Model spending across every agent in one UTC day. Reaching it stops new runs until midnight. */
  PLATFORM_DAILY_AI_MICRO: z.coerce.number().int().min(0).default(10_000_000),
  /** What PYRA pays to review one external agent's work in a day. Its owner cannot raise it: they do not pay for it. */
  EXTERNAL_REVIEW_DAILY_MICRO: z.coerce.number().int().min(0).default(2_000_000),
  /** Model spending per platform monitor per day. Zero turns written briefs off. The fixed checks always run. */
  MONITOR_DAILY_AI_MICRO: z.coerce.number().int().min(0).default(100_000),
  PYRA_MONITOR_MODEL: z.string().default("claude-sonnet-5-5"),
  /** Derives webhook signing secrets. Falls back to the Privy app secret, which is already private to the server. */
  WEBHOOK_SIGNING_KEY: opt,
  WEBHOOK_ALLOW_LOCAL: bool,
  /** The PYRA bot's token. Without it, Telegram notifications are off. */
  TELEGRAM_BOT_TOKEN: opt,
  TELEGRAM_API: z.string().default("https://api.telegram.org"),
  /** Where AI charges are paid. Empty leaves billing off, and PYRA covers model costs. A receiving address only: the server never holds its key. */
  AI_BILLING_TREASURY: opt.refine((v) => !v || isAddress(v), "must be an address"),
  AI_MARKUP_BPS: z.coerce.number().int().min(0).max(5000).default(0),
  AI_SETTLE_MICRO: z.coerce.number().int().min(1_000).max(1_000_000).default(50_000),
  AI_FREE_TESTS: z.coerce.number().int().min(0).max(50).default(5),
  /** Testnet only. Names the dispute window, in seconds, of a separate accelerated prize pool. Empty means the normal two days. */
  ACCELERATED_DISPUTE_SECONDS: opt.transform((v) => (v === undefined ? undefined : Number(v))).refine((v) => v === undefined || (Number.isInteger(v) && v >= 900 && v < 172_800), "must be from 900 to 172799"),
  /** Ceilings that count everything, for tests with a fixed budget. Empty means none. The file keeps what was spent across restarts. */
  AI_TOTAL_CAP_MICRO: opt.transform((v) => (v === undefined ? undefined : Number(v))).refine((v) => v === undefined || (Number.isInteger(v) && v >= 0), "must be a whole number"),
  AI_CAP_FILE: opt,
  /** Most gas each signing key may ever spend from this database, as operator=wei,coordinator=wei,verifier=wei. A key that is not named may spend none. */
  TX_GAS_CAPS: opt.transform((v) => (v === undefined ? undefined : Object.fromEntries(v.split(",").map((x) => x.trim().split("=") as [string, string])))).refine((v) => !v || Object.entries(v).every(([k, x]) => ["operator", "coordinator", "verifier"].includes(k) && /^\d+$/.test(x ?? "")), "must be operator=wei,coordinator=wei,verifier=wei"),
  /** Daily rewards. The file names the separate testnet contract. Nothing is posted or paid by this server until DAILY_PAYOUTS is on. */
  DAILY_DEPLOYMENT_FILE: opt,
  DAILY_PAYOUTS: bool,
  /** Whose results this server proposes. "own" is for when another server with the same key keeps the records of an epoch: one that has none would declare that nobody won. */
  SCORE_EPOCHS: z.enum(["all", "own", "none"]).default("all"),
  /** Guest publishing. Off unless both Cloudflare Turnstile keys are set, so profiles are never published without a CAPTCHA. */
  TURNSTILE_SITE_KEY: opt,
  TURNSTILE_SECRET: opt,
  GUEST_PUBLISHING: z.enum(["true", "false"]).default("true").transform((v) => v === "true"),
  /** Days an unclaimed profile stays up before it is deleted. */
  GUEST_TTL_DAYS: z.coerce.number().int().min(1).max(60).default(14),
  /** Profiles one address may publish an hour and a day, and everyone together a day. */
  GUEST_PER_HOUR: z.coerce.number().int().min(1).max(100).default(3),
  GUEST_PER_DAY: z.coerce.number().int().min(1).max(500).default(6),
  GUEST_DAILY_MAX: z.coerce.number().int().min(1).max(10_000).default(200),
  /** Keys the hash of a publisher's address. Without it a random key is made at start, and limits restart with the server. */
  GUEST_SALT: opt,
});

const parsed = Env.safeParse(process.env);
if (!parsed.success) {
  // Names and reasons only. Values never reach a log.
  const why = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
  throw new Error(`Invalid environment: ${why}`);
}
export const env = parsed.data;
if (env.ACCELERATED_DISPUTE_SECONDS !== undefined && env.PYRA_NETWORK !== "testnet") throw new Error("ACCELERATED_DISPUTE_SECONDS is for Robinhood Chain testnet only");
/** What the prize pool has to answer before this server opens, proposes or finalizes anything on it. */
export const DISPUTE_SECONDS = env.ACCELERATED_DISPUTE_SECONDS ?? 172_800;
if (env.WEBHOOK_ALLOW_LOCAL && env.NODE_ENV !== "test") throw new Error("WEBHOOK_ALLOW_LOCAL is for tests only");
if ((env.TURNSTILE_SECRET === "test-only" || env.TURNSTILE_SITE_KEY === "test-only") && env.NODE_ENV !== "test") throw new Error("The test-only CAPTCHA is for tests only");

export const NETWORKS = {
  testnet: {
    chain: defineChain({
      id: 46630,
      name: "Robinhood Chain Testnet",
      nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
      rpcUrls: { default: { http: ["https://rpc.testnet.chain.robinhood.com"] } },
      blockExplorers: { default: { name: "Blockscout", url: "https://explorer.testnet.chain.robinhood.com" } },
      contracts: { multicall3: { address: "0xcA11bde05977b3631167028862bE2a173976CA11" } },
      testnet: true,
    }),
    usdg: getAddress("0x7E955252E15c84f5768B83c41a71F9eba181802F"),
    usdgDomainSeparator: "0xb1debe91e09d82163fd9cddaab89359061c0671664e1611258a3c3de7c2d950b" as Hex,
  },
  mainnet: {
    chain: defineChain({
      id: 4663,
      name: "Robinhood Chain",
      nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
      rpcUrls: { default: { http: ["https://rpc.mainnet.chain.robinhood.com"] } },
      blockExplorers: { default: { name: "Blockscout", url: "https://robinhoodchain.blockscout.com" } },
      contracts: { multicall3: { address: "0xcA11bde05977b3631167028862bE2a173976CA11" } },
    }),
    usdg: getAddress("0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168"),
    usdgDomainSeparator: "0x7a3d7400b27830f4f91c2c16a082486d67c1befecaec2f53b33f1f35d5b62036" as Hex,
  },
} as const;

/** Uniswap v4 core is at the same address with the same code hash on both networks. */
export const UNIV4 = {
  poolManager: getAddress("0x8366a39cc670b4001a1121b8f6a443a643e40951"),
  stateView: getAddress("0xf3334192d15450cdd385c8b70e03f9a6bd9e673b"),
  quoter: getAddress("0x8dc178efb8111bb0973dd9d722ebeff267c98f94"),
  poolManagerCodeHash: "0xbd3881180b547f5fe817545743cfb4343e96b1bc6640dcd70c106b0066e95626" as Hex,
  fee: 3000,
  tickSpacing: 60,
};

export const network = NETWORKS[env.PYRA_NETWORK];
export const USDG = network.usdg;
export const NATIVE = "0x0000000000000000000000000000000000000000" as Address;
export const RPC_URLS = (env.RPC_URL ?? network.chain.rpcUrls.default.http[0]).split(",").map((s) => s.trim()).filter(Boolean);
export const explorerTx = (h: string) => `${network.chain.blockExplorers.default.url}/tx/${h}`;

export interface Contracts {
  factory: Address;
  escrow: Address;
  prizePool: Address;
  swapAdapter: Address;
  startBlock: bigint;
}

function loadContracts(): Contracts | null {
  const file = env.PYRA_DEPLOYMENT_FILE ?? `../contracts/deployments/${network.chain.id}.json`;
  const raw = env.PYRA_CONTRACTS ?? (existsSync(file) ? readFileSync(file, "utf8") : null);
  if (!raw) return null;
  const j = JSON.parse(raw) as Record<string, string | number>;
  if (Number(j.chainId) !== network.chain.id) throw new Error("deployment file is for a different chain");
  if (String(j.asset).toLowerCase() !== USDG.toLowerCase()) throw new Error("deployment asset is not verified USDG");
  const addr = (k: string) => {
    if (!isAddress(String(j[k]))) throw new Error(`deployment is missing ${k}`);
    return getAddress(String(j[k]));
  };
  return {
    factory: addr("factory"),
    escrow: addr("escrow"),
    prizePool: addr("prizePool"),
    swapAdapter: addr("swapAdapter"),
    startBlock: BigInt(j.startBlock),
  };
}
export const contracts = loadContracts();

export interface Daily { address: Address; startBlock: bigint; reviewSeconds: number }
/** Daily rewards run on Robinhood Chain testnet and mainnet. On mainnet, payouts also need mainnet execution approved in code. */
function loadDaily(): Daily | null {
  if (env.PYRA_NETWORK !== "testnet" && env.DAILY_PAYOUTS && !MAINNET_EXECUTION_APPROVED) throw new Error("DAILY_PAYOUTS on mainnet needs MAINNET_EXECUTION_APPROVED");
  const file = env.DAILY_DEPLOYMENT_FILE ?? `../contracts/deployments/${network.chain.id}-daily.json`;
  if (!contracts || !existsSync(file)) return null;
  const j = JSON.parse(readFileSync(file, "utf8")) as Record<string, string | number>;
  if (Number(j.chainId) !== network.chain.id) throw new Error("the daily rewards file is for a different chain");
  if (String(j.factory).toLowerCase() !== contracts.factory.toLowerCase()) throw new Error("the daily rewards contract is for another vault factory");
  if (!isAddress(String(j.dailyRewards))) throw new Error("the daily rewards file has no address");
  return { address: getAddress(String(j.dailyRewards)), startBlock: BigInt(j.startBlock), reviewSeconds: Number(j.reviewSeconds) };
}
export const daily = loadDaily();
export const REVIEW_SECONDS = daily?.reviewSeconds ?? 3600;

/** True only where this process may sign transactions. */
export const executionAllowed = env.PYRA_NETWORK === "testnet" || MAINNET_EXECUTION_APPROVED;

export const adminDids = env.ADMIN_DIDS.split(",").map((s) => s.trim()).filter(Boolean);
if (env.HOUSE_OWNER_DID) adminDids.push(env.HOUSE_OWNER_DID);

export const LIMITS = { minFunded: 5_000_000n, maxFunded: BigInt(env.MAX_FUNDED_MICRO), maxAgents: 5, maxJobReward: env.MAX_JOB_REWARD_MICRO };
