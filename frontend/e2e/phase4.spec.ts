/** Runs against a stack started with BILLING=1. `E2E_BILLING=1 npx playwright test`. */
import { expect, test, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";

const run = Date.now().toString(36);
const did = (n: string) => `did:privy:p4-${run}-${n}`;
const NOTE = "Your agent's USDG balance covers AI model usage, job execution, and authorized on-chain activities. AI costs are deducted as your agent works. Trading and other transactions require separate permissions. Monitor your balance and spending limits to keep your agent running.";
const errors: string[] = [];
test.describe.configure({ mode: "serial" });
test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => sessionStorage.setItem("pyra.lit", "1"));
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => { if (m.type() === "error" && !/favicon|GPU stall|status of 4(0[0-9]|09)/.test(m.text())) errors.push(m.text()); });
});
test.afterEach(() => { expect(errors.splice(0)).toEqual([]); });
const as = (page: Page, who: string, path: string) => page.goto(`${path}${path.includes("?") ? "&" : "?"}did=${encodeURIComponent(did(who))}`);
const api = async (page: Page, who: string | null, path: string, body?: object) => {
  const t = who ? await (await page.request.get(`http://localhost:8791/?did=${encodeURIComponent(did(who))}`)).json() : null;
  const r = await page.request.fetch(`http://localhost:8790${path}`, { method: body ? "POST" : "GET", headers: t ? { authorization: `Bearer ${t.access}`, "privy-id-token": t.id } : {}, data: body });
  return { status: r.status(), body: await r.json() };
};
const name = `Till ${run}`;
let agent = "";
const office = async (page: Page, tab: string) => {
  await as(page, "owner", "/office");
  await page.locator(".roster").getByRole("button", { name: new RegExp(name) }).click();
  const side = page.locator(".side");
  await side.getByRole("tab", { name: tab }).click();
  return side;
};

test("the builder says how it pays, what it may cost, and what a test cost", async ({ page }) => {
  test.setTimeout(150_000);
  await as(page, "owner", "/build");
  const note = page.getByRole("region", { name: "How your agent pays" });
  await expect(note).toContainText(NOTE, { timeout: 30_000 });
  await expect(note).toContainText("AI costs are paid from each agent's vault in USDG.");
  await page.getByRole("button", { name: /^Research Agent/ }).click();
  await expect(page.locator(".est", { hasText: "One job is likely to cost" }).locator("strong")).toContainText("$");
  await page.getByLabel("Name", { exact: true }).fill(name);
  await page.getByLabel("Most in total, USD").fill("0.1");
  const pact = page.getByRole("complementary", { name: "The agreement" });
  await expect(pact).toContainText("and $0.10 in total");
  await page.getByRole("button", { name: "Save draft" }).click();
  await expect(page.getByText("The total AI limit is smaller than one run.").first()).toBeVisible();
  await page.getByLabel("Most in total, USD").fill("5");
  await expect(pact).toContainText("Its vault pays for that thinking in USDG, once you authorize AI payments.");
  await page.getByRole("button", { name: "Save draft" }).click();
  await expect(page).toHaveURL(/\/build\/[0-9a-f-]{36}/, { timeout: 20_000 });
  await expect(page.getByText("PYRA. 2 free tests left today for your account.")).toBeVisible();
  await page.getByLabel(/Ask it to do something/).fill("Say whether the USDG address on testnet holds code.");
  await page.getByRole("button", { name: "Run the test" }).click();
  await expect(page.getByText("passed through a test")).toBeVisible({ timeout: 60_000 });
  await expect(page.getByText("PYRA. 1 free test left today for your account.")).toBeVisible();
  const log = page.locator(".runlog").first();
  await expect(log).toContainText("Estimated before it ran");
  await expect(log).toContainText("Not charged: free test");
  await page.getByRole("button", { name: `Deploy ${name}` }).click();
  await expect(page.locator(".steps").getByText("Version 1 is running")).toBeVisible({ timeout: 20_000 });
  agent = page.url().split("/").pop()!.split("?")[0];
});

test("opening and funding a vault shows the note and asks separately for AI payments", async ({ page }) => {
  test.setTimeout(200_000);
  const side = await office(page, "AI costs");
  await expect(side.getByText("It has no vault to pay from.", { exact: false }).first()).toBeVisible({ timeout: 80_000 });
  await side.getByRole("tab", { name: "Vault" }).click();
  await expect(side.getByRole("region", { name: "How your agent pays" })).toContainText(NOTE);
  const pay = side.getByRole("checkbox", { name: /Let this vault pay for AI/ });
  await expect(pay).toBeChecked();
  await expect(side.locator("dd", { hasText: "AI usage" })).toBeVisible();
  await pay.uncheck();
  await expect(side.locator("dd", { hasText: "AI usage" })).toHaveCount(0);
  await side.getByRole("button", { name: "Create vault" }).click();
  await expect(side.getByRole("button", { name: "Fund", exact: true })).toBeVisible({ timeout: 45_000 });
  await side.getByRole("button", { name: "Fund", exact: true }).click();
  await expect(side.getByRole("region", { name: "How your agent pays" })).toContainText(NOTE);
  await side.getByLabel("Amount in USDG").fill("10");
  await side.getByRole("checkbox", { name: /I authorize moving/ }).check();
  await side.getByRole("button", { name: "Fund vault" }).click();
  await expect(side.locator("dd", { hasText: "$10.00" }).first()).toBeVisible({ timeout: 60_000 });
  await side.getByRole("tab", { name: "AI costs" }).click();
  await expect(side.locator(".bal").getByText("AI payments are not authorized from this vault.")).toBeVisible({ timeout: 60_000 });
  await expect(side.getByText("Not authorized", { exact: true })).toBeVisible();
  await side.getByRole("button", { name: "Authorize AI payments" }).click();
  await side.getByRole("button", { name: "Sign to authorize" }).click();
  await expect(side.getByText("Authorized", { exact: true })).toBeVisible({ timeout: 60_000 });
  await expect(side.getByText("Ready to work")).toBeVisible({ timeout: 60_000 });
  await expect(side.locator(".bal-n")).toContainText("$");
});

test("a job is paid for from the vault, with the estimate, the actual and the transaction", async ({ page }) => {
  test.setTimeout(240_000);
  const j = await api(page, "client", "/api/jobs", { title: `Read one address ${run}`, spec: "State whether the USDG address holds code on testnet, from chain data.", acceptance: ["States whether the address holds code, from a chain read"], capability: "research", reward_micro: 0, hours: 24, target_agent_id: agent });
  expect(j.status, JSON.stringify(j.body)).toBe(201);
  const side = await office(page, "AI costs");
  const row = side.locator("tr", { hasText: `Read one address ${run}` });
  await expect(row.getByText("Paid", { exact: true })).toBeVisible({ timeout: 180_000 });
  await expect(row.locator("td").nth(1)).toContainText("$");
  await expect(row.locator("td").nth(2)).toHaveText(/\$0\.0\d+/);
  const pays = side.locator("section", { has: page.getByRole("heading", { name: "Payments from the vault" }) });
  await expect(pays.locator('a[href*="/tx/0x"]').first()).toBeVisible();
  const wait = page.waitForEvent("download");
  await side.getByRole("button", { name: "Download every call as CSV" }).click();
  const csv = readFileSync((await (await wait).path())!, "utf8");
  expect(csv).toContain("charged_usdg");
  expect(csv).toContain("/tx/0x");
  await side.getByRole("tab", { name: "Money" }).click();
  await expect(side.getByText("Payment for AI usage").first()).toBeVisible();
  await side.getByRole("tab", { name: "Now" }).click();
  await expect(side.getByRole("region", { name: "How your agent pays" })).toContainText(NOTE);
});

test("limits are checked, stopping payments pauses work and says so, and authorizing resumes it", async ({ page }) => {
  test.setTimeout(240_000);
  const side = await office(page, "AI costs");
  await side.getByLabel("Most on AI per day, USD").fill("0.001");
  await expect(side.getByText("Between $0.02 and $50.00")).toBeVisible();
  await expect(side.getByRole("button", { name: "Save limits" })).toBeDisabled();
  await side.getByLabel("Most on AI per day, USD").fill("1");
  await side.getByLabel("Warn me below, USD").fill("10");
  await side.getByRole("button", { name: "Save limits" }).click();
  await expect(page.getByText("Limits saved. They apply from the next model call.")).toBeVisible();
  await expect(side.getByText("Running low", { exact: true })).toBeVisible({ timeout: 60_000 });
  await side.getByLabel("Warn me below, USD").fill("0.2");
  await side.getByRole("button", { name: "Save limits" }).click();
  await expect(side.getByText("Ready to work")).toBeVisible({ timeout: 60_000 });
  await side.getByRole("button", { name: "Stop AI payments" }).click();
  await side.getByRole("button", { name: "Sign to stop" }).click();
  await expect(side.getByText("Paused, cannot pay for AI")).toBeVisible({ timeout: 80_000 });
  await expect(page.locator(".abar")).toContainText(`${name} paused AI work`, { timeout: 60_000 });
  await expect(side.locator(".alerts")).toContainText("AI work paused");
  await side.getByRole("button", { name: "Authorize AI payments" }).click();
  await side.getByRole("button", { name: "Sign to authorize" }).click();
  await expect(side.getByText("Ready to work")).toBeVisible({ timeout: 80_000 });
  await expect(page.locator(".abar")).toHaveCount(0, { timeout: 60_000 });
  await as(page, "stranger", "/office");
  expect((await api(page, "stranger", `/api/agents/${agent}/billing`)).status).toBe(404);
});

test("docs state the note, the rates and every charging rule", async ({ page }) => {
  await page.goto("/docs#billing");
  const s = page.locator("#billing");
  await expect(s).toContainText(NOTE);
  await expect(s.locator("tbody tr")).toHaveCount(3 + 9);
  await expect(s).toContainText("A model call that ran code in the sandbox");
  await expect(s).toContainText("Verification of submitted work");
  await expect(page.locator("#status")).toContainText("AI billing");
});

for (const w of [375, 820]) test(`nothing overflows at ${w} pixels`, async ({ page }) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: w, height: 812 });
  for (const p of ["/build", `/build/${agent}`, "/docs"]) {
    await as(page, "owner", p);
    await page.waitForTimeout(1800);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), p).toBeLessThanOrEqual(0);
  }
  const side = await office(page, "AI costs");
  await expect(side.getByRole("heading", { name: "AI spending limits" })).toBeVisible();
  expect(await side.evaluate((e) => e.scrollWidth - e.clientWidth)).toBeLessThanOrEqual(0);
});

test("a vault owner disputes a result and a winner is paid, from the buttons", async ({ page }) => {
  test.setTimeout(420_000);
  const people = ["gold", "silver", "bronze", "other"];
  const s = await (await page.request.get(`http://localhost:8791/scenario/prizes?dids=${people.map((p) => encodeURIComponent(did(p))).join(",")}`, { timeout: 300_000 })).json();
  expect(s.epoch, JSON.stringify(s)).toBeGreaterThan(0);
  await as(page, "other", `/epochs/${s.epoch}`);
  await expect(page.getByRole("heading", { name: "Proposed winners" })).toBeVisible();
  for (const n of ["Aurelia", "Argent", "Cuprum"]) await expect(page.locator(".wins")).toContainText(n);
  await page.getByRole("button", { name: /^Dispute/ }).click();
  const d = page.getByRole("dialog", { name: "Dispute this result" });
  await expect(d.getByRole("button", { name: "Dispute it" })).toBeDisabled();
  await d.getByLabel(/What is wrong/).fill("The winners' jobs were written by a test, as anyone can see from their titles.");
  await d.getByRole("button", { name: "Dispute it" }).click();
  await expect(page.getByText("Result disputed")).toBeVisible({ timeout: 60_000 });
  await expect(page.getByText("The winners' jobs were written by a test", { exact: false })).toBeVisible();
  const f = await (await page.request.get(`http://localhost:8791/scenario/finalize?epoch=${s.epoch}`, { timeout: 150_000 })).json();
  expect(f.ok, JSON.stringify(f)).toBe(true);
  await as(page, "gold", `/epochs/${s.epoch}`);
  await page.getByRole("button", { name: "Pay this prize" }).first().click();
  const c = page.getByRole("dialog", { name: "Pay this prize" });
  await c.getByRole("button").last().click();
  await expect(page.getByRole("button", { name: "Pay this prize" })).toHaveCount(2, { timeout: 90_000 });
  await expect(page.locator(".wins li").first()).toContainText("$2.00");
  const e = (await api(page, null, `/api/epochs/${s.epoch}`)).body;
  expect(e.winners.filter((w: any) => w.claim).length).toBe(1);
});
