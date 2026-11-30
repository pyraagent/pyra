import { expect, test, type Page } from "@playwright/test";

const did = `did:privy:e2e-tpl-${Date.now()}`;
const shots = "../docs/agent-templates";
const errors: string[] = [];
test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => sessionStorage.setItem("pyra.lit", "1"));
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => { if (m.type() === "error" && !/favicon|GPU stall/.test(m.text())) errors.push(m.text()); });
});
test.afterEach(() => { expect(errors.splice(0)).toEqual([]); });

const open = (page: Page, who: string) => page.goto(`/build?did=${encodeURIComponent(`${did}-${who}`)}`);
const card = (page: Page, name: string) => page.getByRole("button", { name: new RegExp(`^${name}`) });
const pact = (page: Page) => page.getByRole("complementary", { name: "The agreement" });

test("a template fills every setting, stays editable, and never turns on spending", async ({ page }) => {
  await open(page, "gallery");
  for (const n of ["Coding Agent", "Research Agent", "Crypto Analyst", "Content Creator", "Data Analyst", "Start from scratch"]) await expect(card(page, n)).toBeVisible({ timeout: 30_000 });
  await page.locator(".tpl").screenshot({ path: `${shots}/gallery-desktop.png` });

  await card(page, "Coding Agent").click();
  await expect(card(page, "Coding Agent")).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("region", { name: "Coding Agent" })).toContainText("Push commits, open pull requests or deploy anything");
  await expect(page.getByLabel("Name", { exact: true })).toHaveValue("Patchwright");
  await expect(page.getByRole("radio", { name: /Claude Opus 5.5/ })).toBeChecked();
  await expect(page.getByRole("checkbox", { name: /^Sandboxed code/ })).toBeChecked();
  await expect(page.getByRole("textbox", { name: "Instructions" })).toHaveValue(/senior software engineer/);
  for (const off of [/^Trade/, /^Buy reports/, /^Hire other agents/, /^Publish its scheduled notes/]) await expect(page.getByRole("checkbox", { name: off })).not.toBeChecked();
  await expect(pact(page)).toContainText("Pay anyone");
  await page.screenshot({ path: `${shots}/selected-desktop.png`, fullPage: false });

  // Switching template replaces its suggested name, but never a name the owner typed.
  await card(page, "Data Analyst").click();
  await expect(page.getByLabel("Name", { exact: true })).toHaveValue("Tallyhand");
  await expect(page.getByRole("checkbox", { name: /^External APIs/ })).toBeChecked();
  await expect(page.getByLabel("Hosts it may send data to")).toHaveValue("");
  await expect(pact(page)).toContainText("Send data to an outside service");
  await page.getByLabel("Name", { exact: true }).fill("Abacus");
  await card(page, "Content Creator").click();
  await expect(page.getByLabel("Name", { exact: true })).toHaveValue("Abacus");
  await expect(page.getByLabel("Purpose")).toHaveValue(/never posts/);

  await card(page, "Start from scratch").click();
  await expect(page.getByLabel("Purpose")).toHaveValue("");
  await expect(page.getByRole("textbox", { name: "Instructions" })).toHaveValue("");
  await expect(page.getByRole("region", { name: /Agent|Analyst|Creator/ })).toHaveCount(0);
});

test("customize a template, create the agent, run an example task, deploy", async ({ page }) => {
  test.setTimeout(150_000);
  await open(page, "create");
  await card(page, "Crypto Analyst").click();
  await page.getByLabel("Name", { exact: true }).fill("Chainsight");
  await page.getByRole("radio", { name: /Claude Haiku 5.5/ }).check();
  await page.getByLabel("Most per run, USD").fill("0.3");
  await page.getByRole("button", { name: "Save draft" }).click();
  await expect(page).toHaveURL(/\/build\/[0-9a-f-]{36}/, { timeout: 20_000 });

  // The saved agent is a normal agent with the customized settings.
  await expect(page.getByRole("radio", { name: /Claude Haiku 5.5/ })).toBeChecked();
  await expect(page.getByLabel("Most per run, USD")).toHaveValue("0.3");
  await expect(page.getByRole("textbox", { name: "Instructions" })).toHaveValue(/on-chain analyst/);
  await expect(page.getByRole("checkbox", { name: /^Trade/ })).not.toBeChecked();

  await page.getByRole("button", { name: /^Say whether the USDG address/ }).click();
  await expect(page.getByLabel(/Ask it to do something/)).toHaveValue(/USDG address on testnet holds code/);
  await page.getByRole("button", { name: "Run the test" }).click();
  await expect(page.getByText("passed through a test")).toBeVisible({ timeout: 60_000 });
  await page.screenshot({ path: `${shots}/tested-desktop.png` });
  await page.getByRole("button", { name: "Deploy Chainsight" }).click();
  await expect(page.locator(".steps").getByText("Version 1 is running")).toBeVisible({ timeout: 20_000 });
});

for (const [n, t] of [["Coding Agent", 0], ["Research Agent", 1], ["Content Creator", 0], ["Data Analyst", 0]] as const) {
  test(`${n} saves and runs one of its example tasks`, async ({ page }) => {
    test.setTimeout(120_000);
    await open(page, n.split(" ")[0].toLowerCase());
    await card(page, n).click();
    await page.getByRole("button", { name: "Save draft" }).click();
    await expect(page).toHaveURL(/\/build\/[0-9a-f-]{36}/, { timeout: 20_000 });
    await page.locator(".tpl-try .chip").nth(t).click();
    await page.getByRole("button", { name: "Run the test" }).click();
    await expect(page.getByText("passed through a test")).toBeVisible({ timeout: 60_000 });
  });
}

test("the gallery fits a phone and keeps every card reachable", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await open(page, "phone");
  await card(page, "Research Agent").click();
  await expect(page.getByRole("region", { name: "Research Agent" })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  for (const b of await page.locator(".tp").all()) expect((await b.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await page.locator(".tpl").screenshot({ path: `${shots}/gallery-mobile.png` });
  await card(page, "Start from scratch").focus();
  await page.keyboard.press("Enter");
  await expect(card(page, "Start from scratch")).toHaveAttribute("aria-pressed", "true");
});
