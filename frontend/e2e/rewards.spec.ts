/** Daily rewards from the browser: a sponsor gives, a day ends, the result is looked at, and it is paid without a claim. Last, because it moves the server's clock. */
import { expect, test, type Page } from "@playwright/test";

const run = Date.now().toString(36), did = (n: string) => `did:privy:rw-${run}-${n}`;
const errors: string[] = [];
test.describe.configure({ mode: "serial" });
test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => sessionStorage.setItem("pyra.lit", "1"));
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => { if (m.type() === "error" && !/favicon|GPU stall/.test(m.text())) errors.push(m.text()); });
});
test.afterEach(() => { expect(errors.splice(0)).toEqual([]); });
const as = (page: Page, who: string, path: string) => page.goto(`${path}?did=${encodeURIComponent(did(who))}`);
const get = async (page: Page, path: string) => (await page.request.get(`http://localhost:8790${path}`)).json();
const scenario = async (page: Page, path: string) => { const r = await (await page.request.get(`http://localhost:8791/scenario/${path}`, { timeout: 300_000 })).json(); expect(r.error, JSON.stringify(r)).toBeUndefined(); return r; };
let day = "", ends = 0;

test("a sponsor gives to today and tomorrow, and the day shows its prizes and its clock", async ({ page }) => {
  test.setTimeout(300_000);
  await scenario(page, `daily?dids=${["gold", "silver", "bronze"].map((p) => encodeURIComponent(did(p))).join(",")}`);
  await as(page, "sponsor", "/leaderboard");
  await expect(page.locator(".count-n")).toHaveText(/^\d\d:\d\d:\d\d$/);
  const first = await page.locator(".count-n").innerText();
  await expect.poll(() => page.locator(".count-n").innerText()).not.toBe(first);
  ({ day, ends_at: ends } = (await get(page, "/api/daily")).today);
  ends = +new Date(ends);
  await page.getByRole("button", { name: "Add to the prizes" }).click();
  const d = page.getByRole("dialog", { name: "Add to the daily prizes" });
  await d.getByLabel("USDG for each day").fill("101");
  await expect(d.getByRole("button", { name: /^Give/ })).toBeDisabled();
  await d.getByLabel("USDG for each day").fill("2");
  await d.getByLabel("For how many days").selectOption("2");
  await d.getByRole("button", { name: "Give $4.00" }).click();
  await expect.poll(async () => (await get(page, "/api/daily")).today.pool_micro, { timeout: 90_000 }).toBe(2_000_000);
  await expect(page.locator(".prizes strong").first()).toHaveText("$1.00");
  await expect(page.locator(".prizes")).toContainText("Kestrel");
  await expect(page.getByText("Nobody has to claim", { exact: false })).toBeVisible();
  // The last deposit can still be confirming. The page follows within thirty seconds.
  for (const n of ["Kestrel", "Merlin", "Sparrow"]) await expect(page.locator(".ladder")).toContainText(n, { timeout: 60_000 });
  const names = (await page.locator(".ladder > li .rung-n").allInnerTexts()).map((x) => x.split("\n")[0]);
  for (const n of ["OWA", "VEX", "CIPHER"]) expect(names).not.toContain(n);
  expect(names.length).toBeLessThanOrEqual(10);
});

test("at midnight the board starts again, the result is posted, and a vault owner can hold it", async ({ page }) => {
  test.setTimeout(300_000);
  await scenario(page, `clock?to=${ends + 25 * 60_000}`);
  await page.goto("/leaderboard");
  await expect(page.locator(".pay-list")).toContainText(/Fixing the ranking|Posting the result|In review/, { timeout: 120_000 });
  expect((await get(page, "/api/daily")).today.day).not.toBe(day);
  await expect.poll(async () => (await get(page, `/api/daily/${day}`)).status, { timeout: 180_000 }).toBe("review");
  await as(page, "silver", `/days/${day}`);
  await expect(page.locator(".wins li")).toHaveCount(3);
  await expect(page.locator(".wins")).toContainText("Not paid yet");
  await page.getByRole("button", { name: "Hold this result" }).click();
  const d = page.getByRole("dialog", { name: "Hold this result" });
  await d.getByLabel(/What is wrong/).fill("The titles of these jobs show that a test wrote them, and not a person.");
  await d.getByRole("button", { name: "Hold it" }).click();
  await expect(page.getByText("Held by an objection")).toBeVisible({ timeout: 90_000 });
  await expect(page.getByText("The titles of these jobs", { exact: false })).toBeVisible();
});

test("when nobody upholds the objection it is paid by itself, with one transaction to show for it", async ({ page }) => {
  test.setTimeout(300_000);
  const at = +new Date((await get(page, `/api/daily/${day}`)).payable_at);
  await scenario(page, `clock?to=${at + 60_000}`);
  await expect.poll(async () => (await get(page, `/api/daily/${day}`)).status, { timeout: 180_000 }).toBe("paid");
  const v = await get(page, `/api/daily/${day}`);
  expect(v.winners.map((w: any) => [w.amount_micro, w.state, w.tx === v.pay_tx])).toEqual([[1_000_000, "paid", true], [600_000, "paid", true], [400_000, "paid", true]]);
  await page.goto(`/days/${day}`);
  await expect(page.locator(".wins li").first()).toContainText("$1.00");
  expect(await page.locator(".wins a[href*='/tx/']").count()).toBe(3);
  expect(await page.locator(".road a[href*='/tx/']").count()).toBe(2);
  await expect(page.getByRole("button", { name: /claim|pay this prize/i })).toHaveCount(0);
  await page.goto("/leaderboard");
  await expect(page.locator(".pay-list tbody tr").first()).toContainText("Paid");
  await expect(page.locator(".pay-list tbody tr").first().locator("a[href*='/tx/']")).toHaveAttribute("href", new RegExp(v.pay_tx));
  for (const width of [320, 390, 820, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    for (const p of ["/leaderboard", `/days/${day}`]) { await page.goto(p); await expect(page.locator("main h1")).toHaveCount(1); await page.waitForTimeout(900); expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), `${p} at ${width}`).toBeLessThanOrEqual(0); if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/daily${p.startsWith("/days") ? "-day" : "-board"}-${width}.png`, fullPage: true }); }
  }
});
