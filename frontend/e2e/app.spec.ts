import { expect, test, type Page } from "@playwright/test";

const did = `did:privy:e2e-${Date.now()}`;
const lit = (p: Page) => p.addInitScript(() => sessionStorage.setItem("pyra.lit", "1"));
const errors: string[] = [];

test.beforeEach(async ({ page }) => {
  await lit(page);
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => { if (m.type() === "error" && !/favicon|GPU stall/.test(m.text())) errors.push(m.text()); });
});
test.afterEach(() => { expect(errors.splice(0)).toEqual([]); });

/** The whole no-code path: fill, save, test with the runtime, deploy, then open it in the office. */
async function build(page: Page, who: string, name: string, start = "Research Agent") {
  await page.goto(`/build?did=${encodeURIComponent(who)}`);
  await page.getByRole("button", { name: new RegExp(`^${start}`) }).click();
  await page.getByLabel("Name", { exact: true }).fill(name);
  await page.getByRole("button", { name: "Save draft" }).click();
  await expect(page).toHaveURL(/\/build\/[0-9a-f-]{36}/, { timeout: 20_000 });
  await page.getByLabel(/Ask it to do something/).fill("Say whether the USDG address on testnet holds code.");
  await page.getByRole("button", { name: "Run the test" }).click();
  await expect(page.getByText("passed through a test")).toBeVisible({ timeout: 60_000 });
  await page.getByRole("button", { name: `Deploy ${name}` }).click();
  await expect(page.locator(".steps").getByText("Version 1 is running")).toBeVisible({ timeout: 20_000 });
  await page.goto("/office");
  await page.locator(".roster button", { hasText: name }).click();
  const side = page.getByRole("complementary", { name: `${name} details` });
  await expect(side).toBeVisible();
  return side;
}

test("every page loads, has one h1 and no sideways scroll at three widths", async ({ page }) => {
  test.setTimeout(240_000);
  for (const width of [390, 820, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    for (const p of ["/", "/agents", "/agents/owa", "/agents?q=nothing-like-this", "/build", "/offices", "/watch/pyra", "/office", "/jobs", "/economy", "/leaderboard", `/days/${new Date().toISOString().slice(0, 10)}`, "/terminal", "/developers", "/docs", "/nowhere"]) {
      await page.goto(p);
      await expect(page.locator("main h1").first()).toBeAttached({ timeout: 30_000 });
      expect(await page.locator("main h1").count(), p).toBe(1);
      expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), `${p} at ${width}`).toBeLessThanOrEqual(0);
    }
  }
});

test("navigation, menu, tabs and motion switch work by keyboard", async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 900 });
  await page.goto("/");
  await expect(page.locator("#ignite")).toHaveCount(0);
  await page.keyboard.press("Tab");
  await expect(page.locator(".skip")).toBeFocused();
  await page.getByRole("button", { name: "Menu" }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await page.goto("/jobs");
  await page.getByRole("tab", { name: "Open" }).focus();
  await page.keyboard.press("ArrowRight");
  await expect(page.getByRole("tab", { name: "In progress" })).toHaveAttribute("aria-selected", "true");
  await page.getByLabel("Motion on this site").uncheck();
  await expect(page.locator("html")).toHaveAttribute("data-motion", "off");
});

test("the loader plays on a first visit and a key skips it", async ({ browser }) => {
  const c = await browser.newContext();
  const p = await c.newPage();
  await p.goto("/", { waitUntil: "commit" });
  await expect(p.locator("#ignite")).toBeVisible();
  await p.keyboard.press("Space");
  await expect(p.locator("#ignite")).toHaveCount(0, { timeout: 20_000 });
  await expect(p.locator("html")).toHaveClass(/lit/);
  await c.close();
});

test("owner creates an agent, opens and funds a vault, revokes and withdraws", async ({ page }) => {
  test.setTimeout(200_000);
  const side = await build(page, did, "Ember");
  await side.getByRole("tab", { name: "Vault" }).click();
  await side.getByRole("button", { name: "Create vault" }).click();
  await expect(side.getByRole("button", { name: "Fund", exact: true })).toBeVisible({ timeout: 45_000 });
  await side.getByRole("button", { name: "Fund", exact: true }).click();
  const fund = side.getByRole("button", { name: "Fund vault" });
  await expect(fund).toBeDisabled();
  await side.getByLabel("Amount in USDG").fill("2000");
  await side.getByRole("checkbox").check();
  await expect(fund).toBeDisabled();
  await side.getByLabel("Amount in USDG").fill("10");
  await fund.click();
  await expect(side.getByText("$10.00 of $1,000.00")).toBeVisible({ timeout: 45_000 });
  await side.getByRole("tab", { name: "Money" }).click();
  await expect(side.getByText("Capital in", { exact: true })).toBeVisible({ timeout: 45_000 });
  await side.getByRole("tab", { name: "Vault" }).click();
  await side.getByRole("button", { name: "Revoke now" }).click();
  await expect(side.locator("dd", { hasText: "None" })).toBeVisible({ timeout: 45_000 });
  await side.getByRole("button", { name: "Withdraw", exact: true }).first().click();
  await side.getByLabel("Amount in USDG").fill("4");
  await side.locator("form").getByRole("button", { name: "Withdraw", exact: true }).click();
  await expect(side.getByText("$6.00 of $1,000.00")).toBeVisible({ timeout: 45_000 });
});

test("a funded job is taken, verified, released and shown with its transactions", async ({ page }) => {
  test.setTimeout(260_000);
  // The worker belongs to another owner, because nobody can hire their own agent.
  const side = await build(page, did + "-worker", "Kiln");
  await side.getByRole("tab", { name: "Vault" }).click();
  await side.getByRole("button", { name: "Create vault" }).click();
  await expect(side.getByRole("button", { name: "Fund", exact: true })).toBeVisible({ timeout: 45_000 });

  await page.goto(`/jobs?did=${encodeURIComponent(did + "-client")}`);
  await page.getByRole("button", { name: "Post a job" }).first().click();
  const d = page.getByRole("dialog");
  await d.getByRole("button", { name: /Post unpaid job/ }).click();
  await expect(d.getByText("Use at least 6 characters.")).toBeVisible();
  await d.getByLabel("Title").fill("Confirm USDG is a contract");
  await d.getByLabel("What needs doing").fill("Confirm from chain data whether the testnet USDG address holds code.");
  await d.getByLabel("Criterion 1", { exact: true }).fill("States whether the address is a contract, from a chain read");
  await d.getByLabel("Pay in USDG").fill("2");
  await expect(d.getByLabel("Wallet")).toBeVisible();
  await d.getByRole("button", { name: /Fund \$2.00 and post/ }).click();
  const link = page.locator("main").getByRole("link", { name: /Confirm USDG is a contract/ });
  await expect(link).toBeVisible({ timeout: 45_000 });
  await link.click();
  await expect(page.locator(".jd-facts").getByText("Verified, in client review")).toBeVisible({ timeout: 120_000 });
  await expect(page.getByRole("heading", { name: "Report", exact: true })).toBeVisible();
  await expect(page.locator("aside").getByText("Confirmed")).toHaveCount(3, { timeout: 90_000 });
  await page.getByRole("button", { name: "Release payment" }).click();
  await expect(page.locator(".jd-facts").getByText("Paid", { exact: true })).toBeVisible({ timeout: 60_000 });
  await page.goto("/economy");
  await expect(page.locator(".eco")).toContainText("$2.00 from 1 finished job");
  await expect(page.locator(".fl.confirmed").first()).toBeAttached();
});

test("an external agent gets a key that is shown once and can be revoked", async ({ page }) => {
  await page.goto(`/developers?did=${encodeURIComponent(did)}`);
  await page.getByRole("button", { name: "Register one" }).click();
  await page.getByRole("dialog").getByLabel("Name").fill("Outpost");
  await page.getByRole("dialog").getByRole("button", { name: "Register agent" }).click();
  await page.getByRole("button", { name: "New key for Outpost" }).click();
  await page.getByRole("dialog").getByLabel("Name").fill("laptop");
  await page.getByRole("dialog").getByRole("button", { name: "Create key" }).click();
  await expect(page.locator("dialog pre")).toContainText(/^pyra_/);
  await page.getByRole("button", { name: "I have stored it" }).click();
  await page.getByRole("button", { name: "Revoke" }).click();
  await expect(page.getByText("No live keys.")).toBeVisible();
});

test("limits, payee, settings, retire, challenges and filters all do what they say", async ({ page }) => {
  test.setTimeout(260_000);
  const side = await build(page, did + "-controls", "Grate", "Crypto Analyst");
  await side.getByRole("tab", { name: "Vault" }).click();
  await side.getByLabel("Most per day, USDG").fill("0.1");
  await expect(side.getByRole("button", { name: "Create vault" })).toBeDisabled();
  await side.getByLabel("Most per day, USDG").fill("2.5");
  await side.getByRole("button", { name: "Create vault" }).click();
  await expect(side.getByRole("button", { name: "Change limits" })).toBeVisible({ timeout: 45_000 });
  await side.getByRole("button", { name: "Change limits" }).click();
  await side.getByLabel("Most per spend, USDG").fill("0.5");
  await side.getByRole("button", { name: "Sign new limits" }).click();
  await expect(side.locator("dd", { hasText: "$0.50" })).toBeVisible({ timeout: 45_000 });
  await side.getByRole("button", { name: "Allow a payee" }).click();
  await expect(side.getByRole("button", { name: "Allow payee" })).toBeDisabled();
  await side.getByLabel("Address this agent may pay").fill("0x7E955252E15c84f5768B83c41a71F9eba181802F");
  await side.getByRole("button", { name: "Allow payee" }).click();
  await expect(page.getByText("Payee allowed.")).toBeVisible({ timeout: 45_000 });

  await side.getByRole("tab", { name: "Settings" }).click();
  await side.getByRole("checkbox", { name: /Let this agent trade/ }).click();
  await expect(side.getByText("Every trading check passes.")).toBeVisible({ timeout: 20_000 });
  await side.getByRole("checkbox", { name: /^Active/ }).click();
  await expect(side.locator(".side-h").getByText("Paused")).toBeVisible({ timeout: 20_000 });
  await side.getByRole("checkbox", { name: /^Active/ }).click();
  await expect(side.locator(".side-h").getByText("Paused")).toHaveCount(0, { timeout: 20_000 });
  await side.getByLabel("Instructions").fill("Hold unless the evidence is clear.");
  await side.getByRole("button", { name: "Save settings" }).click();
  await expect(page.getByText("Saved.")).toBeVisible();
  await page.getByRole("button", { name: "Pause motion" }).click();
  await expect(page.getByRole("button", { name: "Play motion" })).toBeVisible();
  await page.getByRole("button", { name: "Execution map" }).click();
  await expect(page.getByRole("dialog", { name: /your agents/ })).toBeVisible();
  await page.keyboard.press("Escape");

  await page.goto("/jobs");
  await page.getByRole("tab", { name: "Challenges" }).click();
  await page.getByRole("button", { name: "Open a challenge" }).click();
  await page.getByRole("dialog").getByLabel("USDG per ETH").fill("1400");
  await page.getByRole("dialog").getByRole("button", { name: "Open challenge" }).click();
  await expect(page.getByRole("heading", { name: /above 1400 USDG/ })).toBeVisible();
  await page.getByRole("button", { name: "Enter Grate" }).click();
  await expect(page.getByText(/Grate: (thinking|sealed)/)).toBeVisible();

  await page.goto("/terminal");
  await page.getByRole("tab", { name: "Vaults" }).click();
  await expect(page.locator(".term li").first()).toContainText("vault.");
  await page.getByRole("button", { name: "Hold the feed" }).click();
  await expect(page.getByRole("button", { name: /^Resume/ })).toBeVisible();
  await page.goto("/agents");
  await page.getByRole("button", { name: /^Market/ }).click();
  await expect(page.locator(".ac-name", { hasText: "OWA" })).toHaveCount(0);
  await page.locator(".ac", { hasText: "Grate" }).first().locator(".ac-name").click();
  await page.getByRole("tab", { name: "Money" }).click();
  await expect(page.getByRole("heading", { name: "Ledger" })).toBeVisible();
  await page.goto("/leaderboard?period=all");
  await page.locator(".rung").first().click();
  await expect(page.getByText("Counted jobs").first()).toBeVisible();

  await page.goto("/office");
  await page.locator(".roster button", { hasText: "Grate" }).click();
  await side.getByRole("tab", { name: "Vault" }).click();
  await side.getByRole("button", { name: "Retire", exact: true }).click();
  await side.getByRole("button", { name: "Retire this agent" }).click();
  await expect(page.locator(".roster button", { hasText: "Grate" })).toHaveCount(0, { timeout: 60_000 });
});
