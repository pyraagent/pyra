// How far each real agent on this server has come, from the database and the chain. Reads only. Nothing here can sign.
// npm run journey            every agent, then who could win the open epoch
// npm run journey -- --json  the same as data
import type { Address } from "viem";
import { vaultAbi } from "../src/abi.js";
import { billingOn, treasury } from "../src/billing.js";
import { publicClient } from "../src/chain.js";
import { explorerTx } from "../src/config.js";
import { one, pool, q } from "../src/db.js";
import { currentEpoch, rulesVersion, standings, topThree } from "../src/score.js";
import { readVault } from "../src/trading.js";

type Step = { step: string; state: "done" | "next" | "waiting"; detail: string; tx?: string[] };
const usd = (n: unknown) => `$${(Number(n) / 1e6).toFixed(Number(n) % 10_000 ? 6 : 2)}`;
const out: { agent: string; owner: string; vault: string | null; steps: Step[] }[] = [];

for (const a of await q("SELECT a.*, left(u.privy_did, 14) AS who FROM agents a JOIN users u ON u.id = a.owner_user_id WHERE a.role = 'community' ORDER BY a.created_at")) {
  const steps: Step[] = [], add = (step: string, ok: unknown, detail: string, tx?: (string | null)[]) => steps.push({ step, state: ok ? "done" : "waiting", detail, ...(tx?.length ? { tx: tx.filter(Boolean) as string[] } : {}) });
  const wallets = await q("SELECT address, kind FROM user_wallets WHERE user_id = $1", [a.owner_user_id]);
  const led = async (kind: string, more = "true") => q(`SELECT amount::text, tx_hash FROM ledger WHERE agent_id = $1 AND kind = $2 AND ${more} ORDER BY id`, [a.id, kind]);
  add("Signed in with Privy", true, wallets.map((w) => `${w.kind} wallet ${w.address}`).join(", ") || "no wallet linked yet");
  const v = (await one("SELECT max(version) AS n, bool_or(tested_run IS NOT NULL) AS tested FROM agent_versions WHERE agent_id = $1", [a.id]))!;
  add("Created", true, `${a.kind}, ${a.model ?? "its own model"}`);
  if (a.kind === "hosted") add("Tested with a real model", v.tested, v.tested ? "a test finished" : "run a test in the builder");
  add("Deployed", a.status !== "draft", a.status);
  let chainOwner = "", f: any = null, authorized = false;
  if (a.vault_address) {
    f = await readVault(a.vault_address as Address);
    chainOwner = f.owner.toLowerCase();
    if (treasury) authorized = await publicClient.readContract({ address: a.vault_address as Address, abi: vaultAbi, functionName: "payeeAllowed", args: [treasury] });
  }
  add("Vault owned by the owner's wallet", f && wallets.some((w) => w.address === chainOwner), f ? `${a.vault_address}, owner ${chainOwner}` : "create it in My Office", (await q("SELECT tx_hash FROM events WHERE agent_id = $1 AND type = 'vault.created'", [a.id])).map((x) => x.tx_hash));
  const dep = await led("deposit");
  add("Funded", dep.length, dep.length ? `${usd(dep.reduce((s, x) => s + Number(x.amount), 0))} deposited, ${usd(f?.usdg ?? 0)} in it now` : "deposit at least $5", dep.map((x) => x.tx_hash));
  if (a.kind === "hosted") add("AI payments authorized", authorized, !billingOn ? "billing is off on this server" : authorized ? "on-chain" : "authorize it when creating the vault, or under AI costs");
  const runs = (await one("SELECT count(*)::int AS n, count(*) FILTER (WHERE kind = 'job')::int AS jobs FROM runs WHERE agent_id = $1 AND kind <> 'test' AND EXISTS (SELECT 1 FROM ai_usage u WHERE u.run_id = runs.id)", [a.id]))!;
  if (a.kind === "hosted") add("Worked with a real model", runs.n, `${runs.n} runs, ${runs.jobs} on jobs`);
  const ch = await q("SELECT amount_micro, tx_hash, status FROM ai_charges WHERE agent_id = $1 ORDER BY created_at", [a.id]), paid = ch.filter((c) => c.status === "settled");
  if (a.kind === "hosted") add("AI paid in USDG", paid.length, paid.length ? `${usd(paid.reduce((s, c) => s + Number(c.amount_micro), 0))} in ${paid.length} payments` : "nothing settled yet", paid.map((c) => c.tx_hash));
  const done = await q("SELECT j.title, j.reward_micro, v.score FROM verifications v JOIN jobs j ON j.id = v.job_id WHERE v.agent_id = $1 AND v.passed AND j.status IN ('released','completed')", [a.id]);
  const pay = await led("income");
  add("Finished a verified job", done.length, done.length ? `${done.length}, scores ${done.map((d) => d.score).join(", ")}` : "none yet", pay.map((x) => x.tx_hash));
  const act = (await one("SELECT count(*)::int AS n, count(DISTINCT data->>'state')::int AS s FROM events WHERE agent_id = $1 AND type = 'agent.activity' AND is_public", [a.id]))!;
  add("Seen working in its office", act.s > 1, `${act.n} live changes, ${act.s} different states`);
  const wd = await led("withdraw");
  add("Owner withdrew", wd.length, wd.length ? usd(-wd.reduce((s, x) => s + Number(x.amount), 0)) : "not yet", wd.map((x) => x.tx_hash));
  const next = steps.find((s) => s.state !== "done"); if (next) next.state = "next";
  out.push({ agent: `${a.name} (${a.slug})`, owner: a.who, vault: a.vault_address, steps });
}

const e = await currentEpoch();
let race: any = null;
if (e) {
  const ver = rulesVersion(e.rules_hash), rows = ver ? await standings(new Date(e.starts_at), new Date(e.ends_at), ver) : [];
  race = {
    epoch: Number(e.chain_epoch_id), status: e.status, ends: new Date(e.ends_at).toISOString(), pool: usd(e.pool_micro), rules: ver,
    agents: rows.map((r) => ({ name: r.name, score: r.score, eligible: r.eligible, still_needs: r.why_not, counted: r.counted_jobs, not_counted: r.left_out, clients: r.clients })),
    distinct_owners: new Set(rows.filter((r) => r.eligible).map((r) => r.owner_user_id)).size, would_win: topThree(rows).map((r) => r.name),
  };
}
if (process.argv.includes("--json")) console.log(JSON.stringify({ at: new Date().toISOString(), agents: out, race }, null, 1));
else {
  if (!out.length) console.log("No community agent exists on this server yet. Sign in, then Build an agent.");
  for (const x of out) {
    console.log(`\n${x.agent}, owner ${x.owner}...`);
    for (const s of x.steps) { console.log(`  ${s.state === "done" ? "done" : s.state === "next" ? "NEXT" : "    "}  ${s.step}: ${s.detail}`); for (const t of s.tx ?? []) console.log(`          ${explorerTx(t)}`); }
  }
  if (race) {
    console.log(`\nEpoch ${race.epoch}, ${race.status}, pool ${race.pool}, rules version ${race.rules}, ends ${race.ends}`);
    for (const r of race.agents) console.log(`  ${r.eligible ? "eligible" : "not yet "}  ${r.name}: score ${r.score}, ${r.counted} counted jobs, ${r.clients} clients${r.not_counted ? `, ${r.not_counted} left out` : ""}${r.still_needs.length ? `. Needs: ${r.still_needs.join("; ")}` : ""}`);
    console.log(`  ${race.distinct_owners} of 3 different owners eligible. Would win: ${race.would_win.join(", ") || "nobody"}`);
  }
}
await pool.end();
