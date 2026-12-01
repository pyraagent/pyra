import { expect, test, type Page } from "@playwright/test";

const did = `did:privy:e2e-sch-${Date.now()}`;
const shots = "../docs/scheduler";
const errors: string[] = [];
test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => sessionStorage.setItem("pyra.lit", "1"));
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => { if (m.type() === "error" && !/favicon|GPU stall/.test(m.text())) errors.push(m.text()); });
});
test.afterEach(() => { expect(errors.splice(0)).toEqual([]); });
test.describe.configure({ mode: "serial" });

/** Builds, tests and deploys an agent from a template, the way an owner does. */
async function deploy(page: Page, name: string) {
  await page.goto(`/build?did=${encodeURIComponent(did)}`);
  await page.getByRole("button", { name: /^Research Agent/ }).click({ timeout: 30_000 });
  await page.getByLabel("Name", { exact: true }).fill(name);
  await page.getByRole("button", { name: "Save draft" }).click();
  await expect(page).toHaveURL(/\/build\/[0-9a-f-]{36}/, { timeout: 20_000 });
  await page.locator(".tpl-try .chip").first().click();
  await page.getByRole("button", { name: "Run the test" }).click();
  await expect(page.getByText("passed through a test")).toBeVisible({ timeout: 60_000 });
  await page.getByRole("button", { name: `Deploy ${name}` }).click();
  await expect(page.locator(".steps").getByText("Version 1 is running")).toBeVisible({ timeout: 20_000 });
}

test("schedule an agent, run it now, watch the run, pause and resume", async ({ page }) => {
  test.setTimeout(240_000);
  await page.setViewportSize({ width: 1440, height: 1000 });
  await deploy(page, "Almanac");

  await page.goto("/office/schedule");
  await expect(page.getByRole("heading", { name: "One standing task, on time" })).toBeVisible({ timeout: 20_000 });
  const tile = page.getByRole("button", { name: /Almanac/ });
  await expect(tile).toContainText("No schedule");
  await expect(page.getByRole("heading", { name: "Set a schedule" })).toBeVisible();

  // Every option is a real radio; the daily one asks for a UTC time.
  for (const o of ["Every hour", "Every 6 hours", "Every 12 hours", "Every 24 hours", "Daily at a time"]) await expect(page.getByRole("radio", { name: o })).toBeVisible();
  await page.getByRole("radio", { name: "Daily at a time" }).check();
  await page.getByLabel("Time, UTC").fill("06:30");
  await page.getByLabel("The task").fill("Read the USDG token address on the chain and write one line about whether it holds code.");
  await page.getByLabel("Most per run, USD").fill("0.10");
  await page.getByLabel("Most per day, USD").fill("0.40");
  await expect(page.locator(".sc-deal")).toContainText("Daily at 06:30 UTC, Almanac does this task");
  await expect(page.locator(".sc-deal")).toContainText("It cannot take jobs, trade, pay, hire or move money.");
  await page.getByRole("button", { name: "Schedule it" }).click();

  await expect(tile).toContainText("Scheduled");
  await expect(page.locator(".sc-big")).toHaveText(/^\d+h \d{2}m$|^\d+m \d{2}s$/);
  await expect(page.locator(".sc-now")).toContainText("Next run");
  await expect(page.locator(".sc-now")).toContainText("UTC");
  await expect(page.locator(".sc-prompt")).toHaveText(/USDG token address/);
  await page.waitForTimeout(1500);
  await page.screenshot({ path: `${shots}/scheduled-desktop.png` });

  // Run now goes through the normal runtime and opens in the Workbench.
  await page.getByRole("button", { name: "Run now" }).click();
  await expect(page).toHaveURL(/\/office\/workbench\/[0-9a-f-]{36}/, { timeout: 20_000 });
  await expect(page.getByText("Published a note").first()).toBeVisible({ timeout: 90_000 });
  await page.screenshot({ path: `${shots}/run-in-workbench.png` });

  await page.goto("/office/schedule");
  const row = page.locator(".sc-row").first();
  await expect(row).toContainText("Run now", { timeout: 20_000 });
  await expect(row).toContainText("Done", { timeout: 60_000 });
  await expect(row).toContainText("Note: USDG is a live contract");
  await expect(page.locator(".sc-facts")).toContainText("of $0.40");
  await page.waitForTimeout(1500);
  await page.screenshot({ path: `${shots}/history-desktop.png` });

  await page.getByRole("button", { name: "Pause" }).click();
  await expect(tile).toContainText("Paused");
  await expect(page.locator(".sc-big")).toHaveText("Paused");
  await page.getByRole("button", { name: "Resume" }).click();
  await expect(tile).toContainText("Scheduled");

  // Edit keeps the task and changes the cadence.
  await page.getByRole("button", { name: "Edit" }).click();
  await page.getByRole("radio", { name: "Every 6 hours" }).check();
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.locator(".sc-now")).toContainText("every 6 hours");
});

test("the scheduler fits a phone", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`/office/schedule?did=${encodeURIComponent(did)}`);
  await expect(page.getByRole("button", { name: /Almanac/ })).toBeVisible({ timeout: 20_000 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  for (const b of await page.locator(".sc-acts .btn, .sc-tile").all()) expect((await b.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await page.waitForTimeout(1500);
  await page.screenshot({ path: `${shots}/scheduled-mobile.png`, fullPage: true });
  await page.getByRole("button", { name: "Edit" }).click();
  await expect(page.getByRole("radio", { name: "Every 6 hours" })).toBeChecked();
  await page.locator(".sc-edit").screenshot({ path: `${shots}/editor-mobile.png` });
});

test("the short address, the site menu and the office lead to the Scheduler, signed out and in", async ({ page }) => {
  const heading = page.getByRole("heading", { name: "One standing task, on time" });
  // Signed out: /scheduler is the Scheduler, asking to sign in, never the "No page here" screen.
  await page.goto("/scheduler");
  await expect(page).toHaveURL(/\/office\/schedule$/);
  await expect(heading).toBeVisible({ timeout: 20_000 });
  await expect(page.getByRole("heading", { name: "Sign in to schedule your agents" })).toBeVisible();
  await expect(page.getByText("No page here")).toHaveCount(0);
  await page.goto("/office");
  await page.getByRole("link", { name: "Scheduler", exact: true }).first().click();
  await expect(page).toHaveURL(/\/office\/schedule$/);
  // Signed in: the short address keeps an agent id, and the menu lists the Scheduler.
  await page.goto(`/scheduler?did=${encodeURIComponent(did)}`);
  await expect(page).toHaveURL(/\/office\/schedule/);
  await expect(page.getByRole("button", { name: /Almanac/ })).toBeVisible({ timeout: 20_000 });
  await page.goto("/scheduler/00000000-0000-4000-8000-000000000000");
  await expect(page).toHaveURL(/\/office\/schedule\/00000000-0000-4000-8000-000000000000$/);
  // At 1280 px wide the header collapses its links into Menu, the "All pages" list.
  await page.getByRole("button", { name: "Menu", exact: true }).click();
  await page.getByRole("navigation", { name: "All pages" }).getByRole("link", { name: "Scheduler" }).click();
  await expect(page).toHaveURL(/\/office\/schedule$/);
  await expect(heading).toBeVisible();
});
