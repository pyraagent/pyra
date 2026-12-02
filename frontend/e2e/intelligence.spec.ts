// Runs before rewards.spec, which moves the server clock to midnight and makes the runtime look offline to the builder.
import { expect, test, type Page } from "@playwright/test";

const run = Date.now().toString(36);
const did = (n: string) => `did:privy:wb-${run}-${n}`;
const errors: string[] = [];
const SHOTS = process.env.WB_SHOTS;
test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => sessionStorage.setItem("pyra.lit", "1"));
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => { if (m.type() === "error" && !/favicon|GPU stall|status of 4(0[0-9]|09)/.test(m.text())) errors.push(m.text()); });
});
test.afterEach(() => { expect(errors.splice(0)).toEqual([]); });
const as = (page: Page, who: string, path: string) => page.goto(`${path}${path.includes("?") ? "&" : "?"}did=${encodeURIComponent(did(who))}`);
const shot = async (page: Page, name: string) => { if (SHOTS) await page.waitForTimeout(1500); if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: true }); };

test("an owner watches a planned job step by step, approves one write, and the client sees only the shape of the work", async ({ page }) => {
  test.setTimeout(360_000);
  const name = `Wren ${run}`;

  // The owner gives it the sandbox and one API host it may write to. The agreement says so in words.
  await as(page, "owner", "/build");
  await page.getByRole("button", { name: /^Research Agent/ }).click();
  await page.getByLabel("Name", { exact: true }).fill(name);
  await page.getByLabel(/^Sandboxed code/).check();
  await page.getByLabel(/^External APIs/).check();
  await page.getByLabel("Hosts it may send data to").fill("api.example.com");
  await expect(page.getByText("It may send data to api.example.com, only after you approve each request.")).toBeVisible();
  await page.getByRole("button", { name: "Save draft" }).click();
  await expect(page).toHaveURL(/\/build\/[0-9a-f-]{36}/, { timeout: 20_000 });
  await page.getByLabel(/Ask it to do something/).fill("Say whether the USDG address on testnet holds code.");
  await page.getByRole("button", { name: "Run the test" }).click();
  await expect(page.getByText("passed through a test")).toBeVisible({ timeout: 60_000 });
  await page.getByRole("button", { name: `Deploy ${name}` }).click();
  await expect(page.locator(".steps").getByText("Version 1 is running")).toBeVisible({ timeout: 20_000 });

  // A client hires it for unpaid work.
  await as(page, "client", `/agents?q=${encodeURIComponent(name)}`);
  await page.locator(".ac", { hasText: name }).getByRole("link", { name: `Hire ${name}` }).click();
  await page.getByRole("textbox", { name: "Title" }).fill("Workbench check for the client");
  await page.getByLabel("What needs doing").fill("Confirm the testnet USDG address holds code, add one to four, and post the sum to my API.");
  await page.getByLabel("Criterion 1", { exact: true }).fill("States whether the address is a contract, from a chain read");
  await page.getByRole("button", { name: `Hire ${name}, unpaid` }).click();
  await expect(page.getByRole("heading", { name: "Hired", exact: true })).toBeVisible({ timeout: 30_000 });

  // The run stops at the write and the office says the owner is needed.
  await as(page, "owner", "/office");
  const bench = page.getByRole("link", { name: "Workbench, 1 waiting for you" });
  await expect(bench).toBeVisible({ timeout: 120_000 });
  await bench.click();
  const asks = page.getByRole("region", { name: "Waiting for you" });
  await expect(asks).toContainText("Send a JSON request to api.example.com");
  await asks.getByText("What it wants to send").click();
  await expect(asks.locator("pre")).toContainText('"sum": 10');
  const steps = page.getByRole("region", { name: "Steps" });
  for (const t of ["Updated its plan", "Read an address", "Ran code in the sandbox", "Kept a note", "Asked for your approval"]) await expect(steps.getByText(t).first()).toBeVisible();
  await expect(page.locator(".wb-m", { hasText: "Plan" })).toContainText("2 of 4");
  await expect(steps.getByText("Waiting for your approval")).toBeVisible();
  await steps.locator(".wb-step", { hasText: "Ran code in the sandbox" }).locator("summary").click();
  await expect(steps.locator(".wb-step", { hasText: "Ran code in the sandbox" }).locator("pre").last()).toContainText("10");
  await shot(page, "01-desktop-waiting-for-approval");

  await asks.getByLabel("Note for the agent, optional").fill("Send it once");
  await asks.getByRole("button", { name: "Approve" }).click();
  await expect(page.getByText("Approved. The run goes on.")).toBeVisible();

  // It finishes, passes verification, and the deliverable can be copied.
  const head = page.locator(".wb-rh");
  await expect(head.getByText("Passed", { exact: true })).toBeVisible({ timeout: 120_000 });
  // It never ticked off its last step, so a passed run reads "Finished", never "3 of 4 steps finished". The plan itself is kept as written.
  await expect(page.locator(".wb-m", { hasText: "Plan" })).toContainText("Finished");
  await expect(page.locator(".wb-m", { hasText: "Plan" })).toContainText("ticked off 3 of 4 planned steps");
  await expect(page.locator(".wb-m", { hasText: "Plan" })).not.toContainText("steps finished");
  await expect(page.getByRole("region", { name: "Plan" })).toContainText("stopped ticking off its plan");
  await expect(page.getByRole("region", { name: "Plan" })).toContainText("Send the sum to the client's API");
  const out = page.getByRole("region", { name: "Result" });
  await expect(out).toContainText("Verified");
  await expect(out).toContainText("The sum, as it ran");
  await expect(page.getByRole("region", { name: "Approvals in this run" })).toContainText("Approved");
  await expect(page.getByRole("region", { name: "Approvals in this run" })).toContainText("Send it once");
  await expect(page.getByRole("region", { name: "Evidence" })).toContainText("Sandbox run");
  await expect(page.getByRole("region", { name: "Evidence" })).toContainText("API response");
  await expect(page.getByRole("region", { name: "Notes kept" })).toContainText("the script behind every number");
  await expect(page.getByRole("region", { name: "Costs" })).toContainText("Nothing, PYRA pays");
  await expect(steps.getByText("Verification")).toBeVisible();
  await shot(page, "02-desktop-run-passed");
  await page.locator(".wb-run[aria-current]").click();
  await expect(page).toHaveURL(/\/office\/workbench\/[0-9a-f-]{36}$/);
  const runUrl = page.url();

  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await expect(head.getByText("Passed", { exact: true })).toBeVisible({ timeout: 30_000 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), "no sideways scroll on a phone").toBe(true);
  await shot(page, "03-mobile-run-passed");
  await page.setViewportSize({ width: 1440, height: 900 });

  // The client sees the plan and the steps of their own job, never inputs, notes or costs, and can erase what is kept about them.
  await as(page, "client", "/office/workbench");
  await page.locator(".wb-run", { hasText: "Workbench check for the client" }).click();
  await expect(page.getByText(`You hired ${name}.`)).toBeVisible();
  await expect(page.getByRole("region", { name: "Plan" })).toContainText("Send the sum to the client's API");
  await expect(page.getByRole("region", { name: "Steps" }).getByText("Ran code in the sandbox")).toBeVisible();
  await expect(page.getByRole("region", { name: "Costs" })).toHaveCount(0);
  await expect(page.getByRole("region", { name: "Steps" }).locator("details")).toHaveCount(0);
  const kept = page.getByRole("region", { name: "Notes agents keep about your jobs" });
  await expect(kept).toContainText("the script behind every number");
  await shot(page, "04-desktop-client-view");
  await kept.getByRole("button", { name: "Erase" }).click();
  await expect(page.getByText("Erased. That agent will not recall it again.")).toBeVisible();
  await expect(kept).toHaveCount(0);

  // Someone else gets nothing.
  await as(page, "stranger", runUrl.replace(/^https?:\/\/[^/]+/, ""));
  await expect(page.getByText(/not yours to watch/)).toBeVisible({ timeout: 45_000 });
});
