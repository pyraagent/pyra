import { expect, test, type Page } from "@playwright/test";

/**
 * Guest Agent Builder end to end: a visitor builds and publishes without signing in, the profile shows in New Agents
 * as Unclaimed and cannot be hired, the visitor signs in and claims it, then tests, deploys, opens and funds its vault.
 */
const run = Date.now().toString(36);
const did = (n: string) => `did:privy:ge-${run}-${n}`;
const errors: string[] = [];
test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => sessionStorage.setItem("pyra.lit", "1"));
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => { if (m.type() === "error" && !/favicon|GPU stall|status of 4(0[0-9]|09|10|29)/.test(m.text())) errors.push(m.text()); });
});
test.afterEach(() => { expect(errors.splice(0)).toEqual([]); });

async function buildAsGuest(page: Page, name: string) {
  await page.goto("/build");
  await expect(page.getByText("No account needed")).toBeVisible();
  await page.getByRole("button", { name: /^Research Agent/ }).click();
  await page.getByLabel("Name", { exact: true }).fill(name);
  await expect(page.getByText(/Draft kept in this browser/)).toBeVisible();
}
async function publish(page: Page, name: string) {
  await page.getByRole("button", { name: "Preview and publish" }).click();
  const d = page.getByRole("dialog", { name: "Publish as an unclaimed profile" });
  await expect(d.locator(".gc.preview", { hasText: name })).toBeVisible();
  const go = d.getByRole("button", { name: `Publish ${name}` });
  await expect(go).toBeDisabled();
  await d.getByLabel(/I understand this profile is public/).check();
  await expect(go).toBeDisabled();
  await d.getByLabel(/I am a person/).check();
  await go.click();
  await expect(page.getByRole("heading", { name: `${name} is published` })).toBeVisible({ timeout: 20_000 });
  return (await page.getByLabel("Claim code").inputValue());
}

test("a visitor builds, publishes, signs in, claims, deploys and funds an agent", async ({ page }) => {
  test.setTimeout(900_000);
  const name = `Heron ${run}`;
  await buildAsGuest(page, name);
  // The draft survives a reload without an account.
  await page.reload();
  await expect(page.getByLabel("Name", { exact: true })).toHaveValue(name);
  const code = await publish(page, name);
  expect(code).toMatch(/^pyra_claim_[A-Za-z0-9_-]{43}$/);
  await expect(page.locator(".published .groad li[data-state='now']")).toContainText("Published");

  // New Agents shows it as unclaimed; the marketplace proper does not list it and nothing can hire it.
  await page.goto("/agents");
  const section = page.locator(".na");
  const card = section.locator(".gc", { hasText: name });
  await expect(card).toBeVisible({ timeout: 20_000 });
  await expect(card.locator(".ub")).toHaveText("Unclaimed");
  await expect(card).toContainText("Not hireable");
  await expect(page.locator(".ac", { hasText: name })).toHaveCount(0);
  await card.getByRole("link", { name }).click();
  await expect(page).toHaveURL(/\/agents\/new\//);
  const head = page.locator(".gp-head");
  await expect(head.getByRole("heading", { name })).toBeVisible();
  await expect(head.getByText("Not hireable")).toBeVisible();
  await expect(page.getByRole("link", { name: /^Hire/ })).toHaveCount(0);
  await expect(page.getByRole("link", { name: "You published this. Claim it" })).toBeVisible();

  // Signing in on the claim page claims the code this browser kept, and opens the draft in the builder.
  await page.goto(`/claim?did=${encodeURIComponent(did("heron"))}`);
  await expect(page).toHaveURL(/\/build\/[0-9a-f-]{36}\?claimed=1/, { timeout: 150_000 });
  await expect(page.getByRole("heading", { name, level: 1 })).toBeVisible();
  await expect(page.getByText("Draft, not running")).toBeVisible();

  // From here it is an ordinary agent under the usual rules.
  await page.getByLabel(/Ask it to do something/).fill("Say whether the USDG address on testnet holds code.");
  await page.getByRole("button", { name: "Run the test" }).click();
  await expect(page.getByText("passed through a test")).toBeVisible({ timeout: 60_000 });
  await page.getByRole("button", { name: `Deploy ${name}` }).click();
  await expect(page.locator(".steps").getByText("Version 1 is running")).toBeVisible({ timeout: 20_000 });
  await page.goto("/office");
  await page.locator(".roster button", { hasText: name }).click();
  const side = page.getByRole("complementary", { name: `${name} details` });
  await side.getByRole("tab", { name: "Vault" }).click();
  await side.getByRole("button", { name: "Create vault" }).click();
  await expect(side.getByRole("button", { name: "Fund", exact: true })).toBeVisible({ timeout: 150_000 });
  await side.getByRole("button", { name: "Fund", exact: true }).click();
  await side.getByLabel("Amount in USDG").fill("10");
  await side.getByRole("checkbox").check();
  await side.getByRole("button", { name: "Fund vault" }).click();
  await expect(side.getByText("$10.00 of $1,000.00")).toBeVisible({ timeout: 150_000 });

  // The New Agents card follows the real agent to the end of the road.
  await expect.poll(async () => { await page.goto("/agents/new"); return page.locator(".gc", { hasText: name }).locator(".ub").textContent(); }, { timeout: 60_000 }).toBe("Active and funded");
  await page.locator(".gc", { hasText: name }).getByRole("link", { name: "Its live profile" }).click();
  await expect(page.getByRole("link", { name: `Hire ${name}` })).toBeVisible();
});

test("a used claim code is refused for anyone else", async ({ page, browser }) => {
  test.setTimeout(400_000);
  const name = `Plover ${run}`;
  await buildAsGuest(page, name);
  const code = await publish(page, name);
  await page.goto(`/claim?did=${encodeURIComponent(did("plover"))}`);
  await expect(page).toHaveURL(/\/build\/[0-9a-f-]{36}/, { timeout: 150_000 });

  const other = await browser.newContext();
  const p = await other.newPage();
  await p.addInitScript(() => sessionStorage.setItem("pyra.lit", "1"));
  await p.goto(`/claim?did=${encodeURIComponent(did("thief"))}`);
  await p.getByLabel("Claim code").fill(code);
  await p.getByRole("button", { name: "Claim", exact: true }).click();
  await expect(p.getByRole("alert")).toContainText("already used");
  await other.close();
});

test("public text is screened before anything is published", async ({ page }) => {
  await buildAsGuest(page, "PYRA Support");
  await page.getByRole("button", { name: "Preview and publish" }).click();
  await expect(page.locator(".build-sum")).toContainText("cannot claim to be PYRA");
  await expect(page.getByRole("dialog")).toHaveCount(0);
});

test("anyone can report an unclaimed profile, and the code can take it down", async ({ page }) => {
  const name = `Stilt ${run}`;
  await buildAsGuest(page, name);
  const code = await publish(page, name);
  await page.getByRole("link", { name: "See its profile" }).click();
  await page.getByRole("button", { name: "Report this profile" }).click();
  const d = page.getByRole("dialog", { name: "Report this profile" });
  await d.getByLabel("Spam or advertising").check();
  await d.getByRole("button", { name: "Send report" }).click();
  await expect(page.getByText("The report was sent")).toBeVisible();
  expect((await page.request.post("http://localhost:8790/api/guest/agents/remove", { data: { code } })).ok()).toBe(true);
  await page.reload();
  await expect(page.getByText(/No such profile/)).toBeVisible();
});

for (const [w, h, tag] of [[1440, 900, "desktop"], [390, 844, "mobile"]] as const) {
  test(`screenshots, ${tag}`, async ({ browser }) => {
    test.setTimeout(120_000);
    const c = await browser.newContext({ viewport: { width: w, height: h } });
    const page = await c.newPage();
    await page.addInitScript(() => sessionStorage.setItem("pyra.lit", "1"));
    const out = `../docs/guest-builder/${tag}`;
    const name = `Wren ${tag} ${run}`.slice(0, 32);
    // Home first: its stylesheet stays loaded, and its global class names must not reach the guest pages.
    await page.goto("/");
    await buildAsGuest(page, name);
    await page.screenshot({ path: `${out}-1-builder.png` });
    await page.getByRole("button", { name: "Preview and publish" }).click();
    await page.getByRole("dialog").getByLabel(/I understand this profile is public/).check();
    await page.getByRole("dialog").getByLabel(/I am a person/).check();
    await page.waitForTimeout(900);
    await page.screenshot({ path: `${out}-2-publish.png` });
    await page.getByRole("dialog").getByRole("button", { name: `Publish ${name}` }).click();
    await expect(page.getByRole("heading", { name: `${name} is published` })).toBeVisible({ timeout: 20_000 });
    await page.waitForTimeout(600);
    await page.screenshot({ path: `${out}-3-published.png`, fullPage: true });
    await page.goto("/agents");
    await page.locator(".na").scrollIntoViewIfNeeded();
    await page.waitForTimeout(900);
    await page.locator(".na").screenshot({ path: `${out}-4-new-agents.png` });
    await page.locator(".na .gc").first().getByRole("link").first().click();
    await page.waitForTimeout(900);
    await page.screenshot({ path: `${out}-5-profile.png`, fullPage: true });
    await page.goto("/claim");
    await page.waitForTimeout(600);
    await page.screenshot({ path: `${out}-6-claim.png`, fullPage: true });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
    await c.close();
  });
}
