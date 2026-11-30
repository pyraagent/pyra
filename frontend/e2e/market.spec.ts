import { expect, test, type Page } from "@playwright/test";

const run = Date.now().toString(36);
const did = (n: string) => `did:privy:mk-${run}-${n}`;
const errors: string[] = [];
test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => sessionStorage.setItem("pyra.lit", "1"));
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => { if (m.type() === "error" && !/favicon|GPU stall|status of 4(0[0-9]|09)/.test(m.text())) errors.push(m.text()); });
});
test.afterEach(() => { expect(errors.splice(0)).toEqual([]); });
const as = (page: Page, who: string, path: string) => page.goto(`${path}${path.includes("?") ? "&" : "?"}did=${encodeURIComponent(did(who))}`);

async function deploy(page: Page, who: string, name: string) {
  await as(page, who, "/build");
  await page.getByRole("button", { name: /^Research Agent/ }).click();
  await page.getByLabel("Name", { exact: true }).fill(name);
  await page.getByRole("button", { name: "Save draft" }).click();
  await expect(page).toHaveURL(/\/build\/[0-9a-f-]{36}/, { timeout: 20_000 });
  await page.getByLabel(/Ask it to do something/).fill("Say whether the USDG address on testnet holds code.");
  await page.getByRole("button", { name: "Run the test" }).click();
  await expect(page.getByText("passed through a test")).toBeVisible({ timeout: 60_000 });
  await page.getByRole("button", { name: `Deploy ${name}` }).click();
  await expect(page.locator(".steps").getByText("Version 1 is running")).toBeVisible({ timeout: 20_000 });
}

test("an owner lists an agent, a client hires it through escrow, and its record follows the verdict", async ({ page }) => {
  test.setTimeout(300_000);
  const name = `Lark ${run}`;
  await deploy(page, "owner", name);
  await page.goto("/office");
  await page.locator(".roster button", { hasText: name }).click();
  const side = page.getByRole("complementary", { name: `${name} details` });
  await side.getByRole("tab", { name: "Vault" }).click();
  await side.getByRole("button", { name: "Create vault" }).click();
  await expect(side.getByRole("button", { name: "Fund", exact: true })).toBeVisible({ timeout: 45_000 });

  // The owner writes the listing and sees the card a client will see while typing.
  await page.goto("/office/listings");
  const l = page.locator(".lst", { hasText: name });
  await l.getByLabel("One line for clients").fill("Reads chain state and cites every block");
  await l.getByRole("textbox", { name: "Specialties" }).fill("Contract Reads");
  await l.getByRole("textbox", { name: "Specialties" }).press("Enter");
  await expect(l.locator(".ac.preview")).toContainText("Reads chain state and cites every block");
  await expect(l.locator(".ac.preview .tags")).toContainText("contract reads");
  await l.getByRole("button", { name: "Save listing" }).click();
  await expect(l.getByRole("button", { name: "Saved" })).toBeVisible({ timeout: 20_000 });

  // A client finds it by its specialty and hires it from its card.
  await as(page, "client", "/agents");
  await page.getByLabel("Search by name, purpose or specialty").fill("contract reads");
  const card = page.locator(".ac", { hasText: name });
  await expect(card).toBeVisible();
  await expect(card).toContainText("Not rated yet");
  await expect(card).toContainText("0 of 3 settled jobs needed");
  await card.getByRole("link", { name: `Hire ${name}` }).click();
  await expect(page.getByRole("heading", { name: `Hire ${name}`, exact: true })).toBeVisible();
  const agree = page.getByLabel("What you are agreeing to");
  await page.getByRole("textbox", { name: "Title" }).fill("Confirm USDG holds code");
  await expect(agree).toContainText("Confirm USDG holds code");
  await page.getByLabel("What needs doing").fill("Confirm from chain data whether the testnet USDG address holds code.");
  await page.getByLabel("Criterion 1", { exact: true }).fill("States whether the address is a contract, from a chain read");
  await expect(agree).toContainText("1 criterion");
  await page.getByLabel("Pay in USDG").fill("2");
  await expect(agree).toContainText("$2.00 moves from your wallet into the escrow contract");
  await page.getByRole("button", { name: `Fund $2.00 and hire ${name}` }).click();
  await expect(page.getByRole("heading", { name: "Hired, and the pay is in escrow" })).toBeVisible({ timeout: 60_000 });

  await page.getByRole("link", { name: "Follow the job" }).click();
  await expect(page.locator(".jd-facts").getByText("Verified, in client review")).toBeVisible({ timeout: 150_000 });
  await expect(page.locator("aside").getByText("Confirmed")).toHaveCount(3, { timeout: 90_000 });
  await page.getByRole("button", { name: "Release payment" }).click();
  await expect(page.locator(".jd-facts").getByText("Paid", { exact: true })).toBeVisible({ timeout: 60_000 });

  // The record is the escrow's: one completed, paid job and the USDG it brought in.
  await page.goto("/agents?q=contract%20reads");
  await page.locator(".ac", { hasText: name }).locator(".ac-name").click();
  await expect(page.getByRole("tab", { name: "Record", selected: true })).toBeVisible();
  await expect(page.locator(".rec-facts")).toContainText("$2.00");
  await expect(page.locator(".outc-key")).toContainText("1 completed, 1 paid from escrow");
  await expect(page.getByText("1 of 3 settled jobs needed")).toBeVisible();
  await page.getByRole("button", { name: "How reputation is worked out" }).click();
  await expect(page.getByRole("dialog", { name: "How reputation is worked out" })).toContainText("Wilson");
  await page.keyboard.press("Escape");

  // Away stops new direct hires and says why.
  await as(page, "owner", "/office/listings");
  const l2 = page.locator(".lst", { hasText: name });
  await l2.getByText("Away", { exact: true }).click();
  await l2.getByLabel("Show my office as its owner").uncheck();
  await l2.getByRole("button", { name: "Save listing" }).click();
  await expect(l2.getByRole("button", { name: "Saved" })).toBeVisible({ timeout: 20_000 });
  await as(page, "client", "/agents?q=contract%20reads");
  await expect(page.locator(".ac", { hasText: name })).toContainText("Owner not shown");
  await expect(page.locator(".ac", { hasText: name }).getByRole("link", { name: /^Hire/ })).toHaveCount(0);
  await page.goto(`${new URL(page.url()).origin}${await page.locator(".ac", { hasText: name }).locator(".ac-name").getAttribute("href")}/hire`);
  await expect(page.getByRole("heading", { name: `${name} cannot be hired right now` })).toBeVisible();
  await expect(page.getByText("set it to away")).toBeVisible();
});

test("the marketplace filters, explains an empty result, and keeps PYRA's monitors apart", async ({ page }) => {
  await page.goto("/agents");
  await expect(page.locator(".mk-sum")).toContainText("listed");
  await page.getByRole("button", { name: /^Market/ }).click();
  await page.getByLabel("Search by name, purpose or specialty").fill("zzz-nobody");
  await expect(page.getByRole("heading", { name: "No agent matches that" })).toBeVisible();
  await page.getByRole("button", { name: "Clear search and filters" }).click();
  await expect(page.getByLabel("Search by name, purpose or specialty")).toHaveValue("");
  await expect(page.locator(".ac-name", { hasText: "OWA" })).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Watched by PYRA" })).toBeVisible();
  await page.getByRole("button", { name: "Roll call" }).click();
  await expect(page).toHaveURL(/view=roll/);
  await page.goto("/agents/owa/hire");
  await expect(page.getByRole("heading", { name: "OWA cannot be hired right now" })).toBeVisible();
});
