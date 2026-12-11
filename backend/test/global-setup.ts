/**
 * Boots the real dependencies: a PostgreSQL server, and anvil forking Robinhood Chain testnet so that
 * USDG and the Uniswap v4 pool are the deployed ones. Contracts are deployed with the production script.
 * Only the model is scripted, and only inside tests.
 */
import { execFileSync, spawn } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import EmbeddedPostgres from "embedded-postgres";
// @ts-expect-error: the package has no types
import exitHook from "async-exit-hook";

// embedded-postgres ends the process with code 0 on beforeExit, which hid every failing test from npm test and CI. Postgres is still stopped by the teardown below.
// On a normal exit it would also run once more without its callback and crash. Signals still stop Postgres.
for (const e of ["beforeExit", "exit"]) (exitHook as any).unhookEvent(e);

const exe = process.platform === "win32" ? ".exe" : "";
const bin = (n: string) => { const p = join(homedir(), ".foundry", "bin", n + exe); return existsSync(p) ? p : n; };
const PG = 54331, ANVIL = 8599;
// anvil's published development keys
const KEYS = [
  "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
  "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
  "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a",
  "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6",
];
const ADDR = ["0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266", "0x70997970C51812dc3A010C7d01b50e0d17dc79C8", "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC", "0x90F79bf6EB2c4f870365E785982E1f101E93b906"];

export default async function setup() {
  const dir = mkdtempSync(join(tmpdir(), "pyra-pg-"));
  const pg = new EmbeddedPostgres({ databaseDir: join(dir, "db"), user: "pyra", password: "pyra", port: PG, persistent: false, initdbFlags: ["--encoding=UTF8", "--locale=C"], onLog: () => {} });
  await pg.initialise();
  await pg.start();
  await pg.createDatabase("pyra");

  const rpc = `http://127.0.0.1:${ANVIL}`;
  const anvil = spawn(bin("anvil"), ["--fork-url", "https://rpc.testnet.chain.robinhood.com", "--chain-id", "46630", "--port", String(ANVIL), "--silent", "--no-rate-limit", "--slots-in-an-epoch", "6"], { stdio: "ignore" });
  for (let i = 0; ; i++) {
    try { execFileSync(bin("cast"), ["block-number", "--rpc-url", rpc], { stdio: "pipe" }); break; }
    catch (e) { if (i > 40) throw e; await new Promise((r) => setTimeout(r, 500)); }
  }
  const startBlock = execFileSync(bin("cast"), ["block-number", "--rpc-url", rpc]).toString().trim();
  const contractsDir = fileURLToPath(new URL("../../contracts", import.meta.url));
  execFileSync(bin("forge"), ["script", "script/Deploy.s.sol:Deploy", "--rpc-url", rpc, "--broadcast", "--slow"], {
    cwd: contractsDir, stdio: "pipe",
    env: { ...process.env, DEPLOYER_PRIVATE_KEY: KEYS[0], START_BLOCK: startBlock, PYRA_DEPLOYMENT: "fork-test", PYRA_ADMIN: ADDR[0], PYRA_COORDINATOR: ADDR[2], PYRA_VERIFIER: ADDR[3], PYRA_ARBITER: "0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65" },
  });

  // Daily rewards are a separate contract with its own script, beside the others.
  execFileSync(bin("forge"), ["script", "script/DeployDaily.s.sol:DeployDaily", "--rpc-url", rpc, "--broadcast", "--slow"], {
    cwd: contractsDir, stdio: "pipe",
    env: { ...process.env, DEPLOYER_PRIVATE_KEY: KEYS[0], START_BLOCK: startBlock, PYRA_BASE: "fork-test", PYRA_DEPLOYMENT: "fork-daily", PYRA_ADMIN: ADDR[0], PYRA_COORDINATOR: ADDR[2], PYRA_ARBITER: "0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65" },
  });

  const k = generateKeyPairSync("ec", { namedCurve: "P-256" });
  writeFileSync(new URL("./.env.test.json", import.meta.url), JSON.stringify({
    DATABASE_URL: `postgres://pyra:pyra@localhost:${PG}/pyra`,
    RPC_URL: rpc,
    PYRA_DEPLOYMENT_FILE: join(contractsDir, "deployments", "fork-test.json"),
    DAILY_DEPLOYMENT_FILE: join(contractsDir, "deployments", "fork-daily.json"), DAILY_PAYOUTS: "false",
    PRIVY_APP_ID: "test-app",
    PRIVY_VERIFICATION_KEY: k.publicKey.export({ type: "spki", format: "pem" }),
    TEST_PRIVY_SIGNING_KEY: k.privateKey.export({ type: "pkcs8", format: "pem" }),
    OPERATOR_PRIVATE_KEY: KEYS[1], COORDINATOR_PRIVATE_KEY: KEYS[2], VERIFIER_PRIVATE_KEY: KEYS[3],
    TRADING_ENABLED: "true", ADMIN_DIDS: "did:privy:admin", CORS_ORIGINS: "http://localhost:5173",
    NODE_ENV: "test", WEBHOOK_ALLOW_LOCAL: "true", WEBHOOK_SIGNING_KEY: "test-only-webhook-signing-key", TELEGRAM_BOT_TOKEN: "test-only-telegram-token", TELEGRAM_API: "http://127.0.0.1:8597",
    // Billing is off except where a test file turns it on.
    AI_BILLING_TREASURY: "",
    // Nothing set in the live .env may reach a test.
    ACCELERATED_DISPUTE_SECONDS: "", TX_GAS_CAPS: "", AI_TOTAL_CAP_MICRO: "", AI_CAP_FILE: "", SCORE_EPOCHS: "all", PLATFORM_DAILY_AI_MICRO: "10000000", AI_MARKUP_BPS: "0", AI_SETTLE_MICRO: "50000", AI_FREE_TESTS: "5", PRIVY_APP_SECRET: "",
    // Guest publishing with the test-only CAPTCHA, which the server refuses outside tests.
    TURNSTILE_SITE_KEY: "test-only", TURNSTILE_SECRET: "test-only", GUEST_SALT: "test-salt",
  }));
  return async () => {
    anvil.kill();
    await pg.stop().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  };
}
