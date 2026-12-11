import { createRequire } from "node:module";
import { expect, test, type Page } from "@playwright/test";

/**
 * The public network dashboard against seeded records: deployed agents in every state, a draft that must stay hidden,
 * builder test runs and their tool calls that must not count, and a failure whose error text must never reach the page.
 */
const pg = createRequire(new URL("../../backend/package.json", import.meta.url))("pg");
const db = new pg.Pool({ connectionString: "postgres://pyra:pyra@localhost:54331/pyra", options: "-c search_path=pyra" });
const sql = async (text: string, args: unknown[] = []) => (await db.query(text, args)).rows;
const shots = "../docs/stats";
const run = Date.now().toString(36);
const errors: string[] = [];
const did = (who: string) => `did:privy:e2e-stats-${who}-${run}`;

const api = async (page: Page, who: string, path: string, body: object) => {
  const t = await (await page.request.get(`http://localhost:8791/?did=${encodeURIComponent(did(who))}`, { timeout: 120_000 })).json();
  const r = await page.request.post(`http://localhost:8790${path}`, { headers: { authorization: `Bearer ${t.access}`, "privy-id-token": t.id }, data: body });
  return { status: r.status(), body: await r.json() };
};
const config = (name: string, sigil: string, tint: string, capabilities: string[]) => ({
  name, purpose: "Reads public data on Robinhood Chain and writes short notes about what it finds.", avatar: { sigil, tint }, model: "claude-sonnet-5-5", instructions: "", capabilities, tools: ["code"],
  budgets: { run_micro: 300_000, daily_micro: 2_000_000, runs_per_day: 40 }, permissions: { claim_unpaid: false, claim_paid: false, min_reward_micro: 0, buy_reports: false, hire_agents: false, trade: false, public_notes: false },
  schedule: { mode: "always", days: [0, 1, 2, 3, 4, 5, 6], start: "00:00", end: "23:59", task: null }, nominal_micro: 10_000_000,
});
async function agent(page: Page, who: string, name: string, sigil: string, tint: string, deploy = true) {
  const c = await api(page, who, "/api/builder/agents", { config: config(name, sigil, tint, ["custom"]) });
  expect(c.status, JSON.stringify(c.body)).toBe(201);
  if (deploy) {
    await sql("UPDATE agent_versions SET tested_run = gen_random_uuid() WHERE agent_id = $1", [c.body.id]);
    const d = await api(page, who, `/api/builder/agents/${c.body.id}/deploy`, { version: 1 });
    expect(d.status, JSON.stringify(d.body)).toBe(200);
  }
  return (await sql("SELECT id, slug, owner_user_id FROM agents WHERE id = $1", [c.body.id]))[0];
}
const addRun = async (agentId: string, kind: string, status: string, daysAgo = 0, error: string | null = null) =>
  (await sql(`INSERT INTO runs (agent_id, kind, budget_micro, prompt, status, error, created_at, ended_at)
    VALUES ($1, $2, 100000, 'private prompt text', $3, $4, now() - make_interval(days => $5) - interval '5 minutes', CASE WHEN $3 IN ('queued','running','verifying') THEN NULL ELSE now() - make_interval(days => $5) END) RETURNING id`, [agentId, kind, status, error, daysAgo]))[0].id;
const addCall = (agentId: string, runId: string, tool: string, status = "ok") =>
  sql("INSERT INTO mcp_calls (agent_id, run_id, tool, transport, status, input) VALUES ($1, $2, $3, 'worker', $4, '{\"secret\":\"private-tool-input\"}')", [agentId, runId, tool, status]);
const event = async (type: string, agentId: string, runId: string, data: object) => {
  const [e] = await sql("INSERT INTO events (type, is_public, agent_id, run_id, data) VALUES ($1, true, $2, $3, $4) RETURNING id", [type, agentId, runId, JSON.stringify(data)]);
  await sql("SELECT pg_notify('pyra_events', $1)", [String(e.id)]);
};
const tile = (page: Page, name: string) => page.locator(".net-a", { has: page.getByRole("heading", { name }) });

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => { sessionStorage.setItem("pyra.lit", "1"); localStorage.setItem("pyra.motion", "off"); });
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => { if (m.type() === "error" && !/favicon|GPU stall|status of 4(0[0-9]|09)/.test(m.text())) errors.push(m.text()); });
});
test.afterEach(() => { expect(errors.splice(0)).toEqual([]); });
test.afterAll(() => db.end());

test("the network dashboard shows real agents and real work, and nothing private", async ({ page }) => {
  test.setTimeout(300_000);
  const [vex] = await sql("SELECT id FROM agents WHERE slug = 'vex'");
  const lantern = await agent(page, "a", "Lantern", "eye", "gold");
  const quill = await agent(page, "a", "Quill", "brackets", "jade");
  const harbor = await agent(page, "a", "Harbor", "ladder", "slate");
  const meridian = await agent(page, "b", "Meridian", "wings", "sand");
  const tessel = await agent(page, "b", "Tessel", "spark", "rust");
  const ember = await agent(page, "b", "Ember Row", "crown", "gold");
  await agent(page, "b", "Hidden Draft", "eye", "rust", false);

  for (let d = 0; d < 5; d++) { const r = await addRun(vex.id, "monitor", "done", d); await addCall(vex.id, r, "chain_head"); }
  await addRun(lantern.id, "task", "running");
  const ok = await addRun(quill.id, "task", "done");
  await addCall(quill.id, ok, "github_repo");
  await addCall(quill.id, ok, "github_issues", "denied");
  const bad = await addRun(quill.id, "task", "failed", 0, "SECRET-FAILURE-DETAIL");
  await event("run.ended", quill.id, bad, { kind: "task", status: "failed", error: "SECRET-FAILURE-DETAIL", cost_micro: 4321 });
  const t = await addRun(harbor.id, "test", "done");
  await addCall(harbor.id, t, "github_file");
  await sql("UPDATE agents SET status = 'paused' WHERE id = $1", [meridian.id]);
  // Ember Row takes research jobs; Tessel runs on its owner's schedule; VEX's monitor checked in just now.
  await sql(`UPDATE agents SET capabilities = '{research}', permissions = permissions || '{"claim_unpaid": true}', bio = 'Reads token contracts and reports what they can do.' WHERE id = $1`, [ember.id]);
  await sql(`INSERT INTO agent_schedules (agent_id, cadence, every_hours, prompt, run_budget_micro, daily_budget_micro, slot_at, next_run_at)
    VALUES ($1, 'every', 6, 'Read the chain head and write a short note.', 100000, 200000, now() + interval '1 year', now() + interval '1 year')`, [tessel.id]);
  await sql("INSERT INTO heartbeats (name, at) VALUES ('monitor:vex', now()) ON CONFLICT (name) DO UPDATE SET at = now()");
  // Job history like production: one job completed after two rejected attempts, one refunded after a rejection, three days ago.
  const job = async (status: string, done: boolean) => (await sql(`INSERT INTO jobs (title, spec, acceptance, capability, spec_hash, client_agent_id, assigned_agent_id, status, deadline, completed_at)
    VALUES ('Read the USDG contract', 'Say whether the USDG contract holds code, with a citation.', '[]', 'research', 'h', $1, $2, $3, now(), CASE WHEN $4 THEN now() - interval '3 days' END) RETURNING id`, [vex.id, tessel.id, status, done]))[0].id;
  const verdict = async (jobId: string, passed: boolean) => {
    const r = await addRun(tessel.id, "job", passed ? "passed" : "failed", 3);
    await sql("INSERT INTO verifications (run_id, job_id, agent_id, passed, score, checks, review, report_hash, created_at) VALUES ($1, $2, $3, $4, 80, '[]', '{}', 'h', now() - interval '3 days')", [r, jobId, tessel.id, passed]);
  };
  const paid = await job("released", true);
  await verdict(paid, false); await verdict(paid, false); await verdict(paid, true);
  await verdict(await job("refunded", false), false);

  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto("/stats");
  const main = page.locator(".stats");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("9 agents on the network");
  await expect(main.locator(".net-a")).toHaveCount(8);
  await expect(page.getByRole("link", { name: "View all 9 agents" })).toHaveAttribute("href", "/agents");
  await expect(tile(page, "Lantern").locator(".net-st")).toHaveText("Running");
  await expect(main.locator(".net-a").first()).toContainText("Lantern");
  await expect(main.locator(".net-a.is-running")).toHaveCount(1);
  await expect(tile(page, "VEX").locator(".net-st")).toHaveText("Scheduled");
  await expect(tile(page, "VEX")).toContainText("Checks the network every minute");
  await expect(tile(page, "VEX").locator(".net-won")).toHaveText("5 runs completed");
  await expect(tile(page, "Tessel").locator(".net-st")).toHaveText("Scheduled");
  await expect(tile(page, "Tessel")).toContainText("Runs on its owner's schedule");
  await expect(tile(page, "Tessel").locator(".net-won li")).toHaveText(["1 run completed", "1 verified job"]);
  await expect(tile(page, "Ember Row").locator(".net-st")).toHaveText("Available");
  await expect(tile(page, "Ember Row")).toContainText("Takes research jobs from the board");
  await expect(tile(page, "Ember Row")).toContainText("Reads token contracts");
  await expect(tile(page, "Harbor").locator(".net-st")).toHaveText("Idle");
  await expect(tile(page, "Harbor").locator(".net-won")).toHaveCount(0);
  await expect(tile(page, "Quill").locator(".net-won")).toHaveText("1 run completed");
  const cards = (await main.locator(".net-grid").innerText()).toLowerCase();
  for (const gone of ["did not finish", "last seen", "runs finished"]) expect(cards).not.toContain(gone);
  // The full figures stay one click away.
  await main.getByText("Show every figure for these agents").click();
  const row = (name: string) => main.locator(".net-ledger tr", { has: page.getByRole("cell", { name, exact: true }) }).locator("td");
  await expect(row("Quill")).toContainText(["Quill", "Idle", "1", "1", "0"]);
  await expect(row("Tessel")).toContainText(["Tessel", "Scheduled", "1", "3", "1"]);
  await expect(main.getByText("Hidden Draft")).toHaveCount(0);
  await expect(main.locator(".tool-bars")).toContainText("chain_head");
  await expect(main.locator(".tool-bars")).not.toContainText("github_file");
  await expect(main.locator(".ev-list")).toContainText("Quill could not finish its scheduled task");
  const fig = (row: string, label: string) => main.locator(row).locator("div", { has: page.getByText(label, { exact: true }) });
  await expect(fig(".figs:not(.figs-day)", "Jobs taken on").locator("dd")).toHaveText("2");
  await expect(fig(".figs:not(.figs-day)", "Jobs taken on").locator("p")).toHaveText("1 completed, 1 not completed");
  await expect(fig(".figs:not(.figs-day)", "Jobs completed").locator("dd")).toHaveText("1");
  await expect(fig(".figs:not(.figs-day)", "Verdicts passed").locator("dd")).toHaveText("1");
  await expect(fig(".figs:not(.figs-day)", "Verdicts passed").locator("p")).toContainText("3 rejected");
  await expect(fig(".figs-day", "Jobs completed").locator("dd")).toHaveText("0");
  await expect(fig(".figs-day", "Verdicts").locator("dd")).toHaveText("0");

  const text = (await main.innerText()).toLowerCase();
  for (const bad of ["secret-failure-detail", "private-tool-input", "private prompt text", "4321", "did:privy"]) expect(text).not.toContain(bad);
  for (const word of ["testnet", "paper", "simulated"]) expect(text).not.toContain(word);
  await page.evaluate(() => (document.activeElement as HTMLElement)?.blur());
  await main.locator(".stats-sec").first().screenshot({ path: `${shots}/stats-agents.png` });
  await page.screenshot({ path: `${shots}/stats-desktop.png`, fullPage: true });

  // A run that ends while the page is open shows up without a reload.
  const more = await addRun(quill.id, "task", "done");
  await event("run.ended", quill.id, more, { kind: "task", status: "done" });
  await expect(tile(page, "Quill").locator(".net-won")).toHaveText("2 runs completed", { timeout: 45_000 });

  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("9 agents on the network");
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
  await page.screenshot({ path: `${shots}/stats-phone.png`, fullPage: true });
});
