// Says what is set up for sign-in and AI billing, and what to change. Prints no secret, and changes nothing.
import { adminDids, env } from "../src/config.js";
import { billingOn, treasury } from "../src/billing.js";
import { pool } from "../src/db.js";
import { signerAddress } from "../src/chain.js";
import { authChecks } from "../src/privy.js";

const line = (ok: boolean, name: string, detail: string, fix?: string) => console.log(`${ok ? "ok  " : "TODO"}  ${name}: ${detail}${fix ? `\n      ${fix}` : ""}`);
const r = await authChecks(adminDids.length > 0, true);
console.log(`Sign-in offered: ${r.offered.join(", ") || "none"}\n`);
for (const c of r.checks) line(c.ok, c.name, c.detail, c.fix);
console.log("");
line(billingOn, "AI billing", billingOn ? `On. Charges go to ${treasury}.` : "Off. PYRA pays for model calls.", billingOn ? undefined : treasury ? "A treasury is set, but contracts, an operator key or signing approval is missing." : "Set AI_BILLING_TREASURY in backend/.env to an address whose key this server does not hold.");
line(!!env.ANTHROPIC_API_KEY, "Model key", env.ANTHROPIC_API_KEY ? "Set." : "ANTHROPIC_API_KEY is empty, so agents cannot think.");
for (const s of ["operator", "coordinator", "verifier"] as const) line(!!signerAddress(s), `${s} key`, signerAddress(s) ? `Set, ${signerAddress(s)}.` : "Not set.");
line(!env.TRADING_ENABLED, "Trading", env.TRADING_ENABLED ? "ON. Agents whose owners allow it may trade." : "Off, as it should be until you decide otherwise.");
await pool.end();
