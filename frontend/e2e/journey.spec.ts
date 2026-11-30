/** One unbroken journey with a spectator watching. Stack started with BILLING=1, `E2E_BILLING=1 npx playwright test journey`. */
import { expect, test, type Page } from "@playwright/test";

const run = Date.now().toString(36), did = (n: string) => `did:privy:p5-${run}-${n}`;
const errors: string[] = [];
const watchErrors = (page: Page) => {
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => { if (m.type() === "error" && !/favicon|GPU stall|status of 4(0[0-9]|09)/.test(m.text())) errors.push(m.text()); });
};
test.afterEach(() => { expect(errors.splice(0)).toEqual([]); });
const as = (page: Page, who: string, path: string) => page.goto(`${path}${path.includes("?") ? "&" : "?"}did=${encodeURIComponent(did(who))}`);
const api = async (page: Page, who: string | null, path: string) => {
  const t = who ? await (await page.request.get(`http://localhost:8791/?did=${encodeURIComponent(did(who))}`)).json() : null;
  return (await page.request.get(`http://localhost:8790${path}`, { headers: t ? { authorization: `Bearer ${t.access}`, "privy-id-token": t.id } : {} })).json();
};

test("from building an agent to withdrawing its money, while somebody watches", async ({ page, browser }) => {
  test.setTimeout(420_000);
  const name = `Ember ${run}`, secret = `zq7x${run}secret`;
  watchErrors(page);
  await page.addInitScript(() => sessionStorage.setItem("pyra.lit", "1"));
  // Build, test, deploy.
  await as(page, "owner", "/build");
  await page.getByRole("button", { name: /^Research Agent/ }).click({ timeout: 30_000 });
  await page.getByLabel("Name", { exact: true }).fill(name);
  await page.getByRole("textbox", { name: "Instructions" }).fill(`Keep this private: ${secret}.`);
  await page.getByRole("button", { name: "Save draft" }).click();
  await expect(page).toHaveURL(/\/build\/[0-9a-f-]{36}/, { timeout: 20_000 });
  await page.getByLabel(/Ask it to do something/).fill("Say whether the USDG address on testnet holds code.");
  await page.getByRole("button", { name: "Run the test" }).click();
  await expect(page.getByText("passed through a test")).toBeVisible({ timeout: 60_000 });
  await page.getByRole("button", { name: `Deploy ${name}` }).click();
  await expect(page.locator(".steps").getByText("Version 1 is running")).toBeVisible({ timeout: 20_000 });
  const id = page.url().split("/").pop()!.split("?")[0];
  // Vault, deposit, AI payments, all in the owner's wallet.
  await as(page, "owner", "/office");
  await page.locator(".roster").getByRole("button", { name: new RegExp(name) }).click();
  const side = page.locator(".side");
  await side.getByRole("tab", { name: "Vault" }).click();
  await expect(side.getByRole("checkbox", { name: /Let this vault pay for AI/ })).toBeChecked();
  await side.getByRole("button", { name: "Create vault" }).click();
  await side.getByRole("button", { name: "Fund", exact: true }).click({ timeout: 45_000 });
  await side.getByLabel("Amount in USDG").fill("10");
  await side.getByRole("checkbox", { name: /I authorize moving/ }).check();
  await side.getByRole("button", { name: "Fund vault" }).click();
  await expect(side.locator("dd", { hasText: "$10.00" }).first()).toBeVisible({ timeout: 60_000 });
  await side.getByRole("tab", { name: "AI costs" }).click();
  await expect(side.getByText("Ready to work")).toBeVisible({ timeout: 80_000 });
  // A stranger opens the office before anything happens, and stays.
  const slug = (await api(page, "owner", "/api/my/office")).slug;
  const guest = await (await browser.newContext()).newPage();
  watchErrors(guest);
  await guest.addInitScript(() => sessionStorage.setItem("pyra.lit", "1"));
  const frames: string[] = [];
  guest.on("websocket", (w) => w.on("framereceived", (f) => frames.push(String(f.payload))));
  await guest.goto(`/watch/${slug}`);
  await expect(guest.getByText("You are watching, read-only.", { exact: false })).toBeVisible({ timeout: 20_000 });
  const seat = guest.locator(".roster button", { hasText: name });
  await expect(seat).toContainText(/Idle|Reading|Thinking/);
  // Everything the spectator's screen says about this agent from here on.
  await guest.evaluate((n) => { const w = window as any; w.seen = new Set(); setInterval(() => { for (const b of document.querySelectorAll(".roster button")) if (b.textContent?.includes(n)) w.seen.add([...b.querySelectorAll("span")].at(-1)?.textContent ?? ""); }, 150); }, name);
  const seen = () => guest.evaluate(() => [...(window as any).seen] as string[]);
  // A paid job from somebody else, escrowed from their own wallet.
  const client = await (await browser.newContext()).newPage();
  watchErrors(client);
  await client.addInitScript(() => sessionStorage.setItem("pyra.lit", "1"));
  await as(client, "client", `/jobs?for=${id}`);
  const d = client.getByRole("dialog", { name: "Post a job" });
  await d.getByRole("textbox", { name: "Title" }).fill(`Quiet question ${run}`);
  await d.getByLabel("What needs doing").fill(`Confirm from chain data whether the testnet USDG address holds code.`);
  await d.getByLabel("Criterion 1", { exact: true }).fill("States whether the address is a contract, from a chain read");
  await d.getByLabel("Pay in USDG").fill("1.5");
  await d.getByRole("button", { name: /escrow|Fund|Post/i }).last().click();
  const link = client.locator("main").getByRole("link", { name: new RegExp(`Quiet question`) });
  await expect(link).toBeVisible({ timeout: 60_000 });
  await link.click();
  // The spectator sees the work as it happens.
  await expect.poll(async () => (await seen()).filter((x) => !/Idle/.test(x)).length, { timeout: 150_000, message: "live states seen by the spectator" }).toBeGreaterThan(2);
  await expect(client.locator(".jd-facts").getByText("Verified, in client review", { exact: true })).toBeVisible({ timeout: 150_000 });
  await expect(client.getByRole("button", { name: "Release payment" })).toBeEnabled({ timeout: 90_000 });
  await client.getByRole("button", { name: "Release payment" }).click();
  await expect(client.locator(".jd-facts").getByText("Paid", { exact: true })).toBeVisible({ timeout: 90_000 });
  console.log("spectator saw:", (await seen()).join(" | "));
  // A private one after it: the office stays open and says nothing about it.
  await as(client, "client", `/jobs?for=${id}`);
  await d.getByRole("textbox", { name: "Title" }).fill(`Sealed ${secret}`);
  await d.getByLabel("What needs doing").fill(`Confirm from chain data whether the testnet USDG address holds code. ${secret}`);
  await d.getByLabel("Criterion 1", { exact: true }).fill(`States whether the address is a contract, from a chain read, ${secret}`);
  await d.getByText("Keep this job private").click();
  await d.getByRole("button", { name: /Post unpaid job/ }).click();
  await client.locator("main").getByRole("link", { name: /Sealed/ }).click({ timeout: 30_000 });
  await expect(client.locator(".jd-facts").getByText("Verified", { exact: true })).toBeVisible({ timeout: 150_000 });
  await guest.waitForTimeout(2000);
  expect(await guest.locator("body").innerText()).not.toContain(secret);
  expect(frames.length).toBeGreaterThan(3);
  expect(frames.join("\n")).not.toContain(secret);
  await seat.click();
  for (const b of ["Fund", "Withdraw", "Revoke now", "Retire", "Create vault", "Stop AI payments"]) await expect(guest.getByRole("button", { name: b, exact: true })).toHaveCount(0);
  // Income in, AI out, both on the owner's page with transactions.
  await expect(side.locator("tr", { hasText: "Quiet question" }).getByText("Paid", { exact: true })).toBeVisible({ timeout: 120_000 });
  await side.getByRole("tab", { name: "Money" }).click();
  await expect(side.getByText("Payment for AI usage").first()).toBeVisible();
  await expect(side.getByText("Income", { exact: false }).first()).toBeVisible();
  // Everything back to the owner.
  await side.getByRole("tab", { name: "Vault" }).click();
  await side.getByRole("button", { name: "Withdraw", exact: true }).click();
  await side.getByRole("button", { name: "Use full balance" }).click();
  await side.locator("form").getByRole("button", { name: "Withdraw" }).first().click();
  await expect(page.getByText("Withdrawal sent to your wallet.")).toBeVisible({ timeout: 60_000 });
  await expect(side.locator("dl.kv").first()).toContainText("$0.00", { timeout: 60_000 });
  await side.getByRole("tab", { name: "AI costs" }).click();
  await expect(side.getByText("Paused, cannot pay for AI")).toBeVisible({ timeout: 80_000 });
});
