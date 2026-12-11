import { createServer, type Server } from "node:http";
import { expect, test, type Page } from "@playwright/test";

/**
 * The Integrations tab: GitHub repository permissions, and linking a Telegram chat with the code the bot sends.
 * The stack points Telegram at 127.0.0.1:8597, where this file runs a fake Bot API that records every message.
 */
const did = `did:privy:e2e-int-${Date.now()}`;
const shots = "../docs/mcp-hub/integrations";
const errors: string[] = [];
const sent: { path: string; body: any }[] = [];
const refuse = new Set<number>();
let tg: Server;

test.beforeAll(async () => {
  tg = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const body = JSON.parse(raw || "{}");
      sent.push({ path: req.url ?? "", body });
      const code = refuse.has(body.chat_id) ? 403 : 200;
      res.writeHead(code, { "content-type": "application/json" }).end(JSON.stringify({ ok: code === 200 }));
    });
  });
  await new Promise<void>((r) => tg.listen(8597, "127.0.0.1", r));
});
test.afterAll(() => tg.close());
test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => sessionStorage.setItem("pyra.lit", "1"));
  page.on("pageerror", (e) => errors.push(e.message));
  // A refused request shows as a console error in Chrome; the UI's answer to it is what these tests check.
  page.on("console", (m) => { if (m.type() === "error" && !/favicon|GPU stall|status of 4\d\d|status of 502/.test(m.text())) errors.push(m.text()); });
});
test.afterEach(() => { expect(errors.splice(0)).toEqual([]); });
test.describe.configure({ mode: "serial" });

async function build(page: Page, name: string) {
  await page.goto(`/build?did=${encodeURIComponent(did)}`);
  await page.getByRole("button", { name: /^Coding Agent/ }).click({ timeout: 30_000 });
  await page.getByLabel("Name", { exact: true }).fill(name);
  await page.getByRole("button", { name: "Save draft" }).click();
  await expect(page).toHaveURL(/\/build\/[0-9a-f-]{36}/, { timeout: 20_000 });
  await page.locator(".tpl-try .chip").first().click();
  await page.getByRole("button", { name: "Run the test" }).click();
  await expect(page.getByText("passed through a test")).toBeVisible({ timeout: 60_000 });
  await page.getByRole("button", { name: `Deploy ${name}` }).click();
  await expect(page.locator(".steps").getByText("Version 1 is running")).toBeVisible({ timeout: 20_000 });
  await page.goto("/office");
  await page.locator(".roster button", { hasText: name }).click();
  const side = page.getByRole("complementary", { name: `${name} details` });
  await side.getByRole("tab", { name: "Connect" }).click();
  return side;
}
const codeFor = (chat: number) => [...sent].reverse().find((s) => s.body.chat_id === chat)?.body.text.match(/(\d{6}) is your code/)?.[1];

test("GitHub: any public repository, or only a list the owner keeps", async ({ page }) => {
  test.setTimeout(200_000);
  await page.setViewportSize({ width: 1440, height: 1000 });
  const side = await build(page, "Patchwork");
  const gh = side.getByRole("region", { name: "GitHub" });
  await expect(gh.getByText("Can read public repositories")).toBeVisible({ timeout: 20_000 });
  await expect(gh.getByRole("radio", { name: "Any public repository" })).toBeChecked();

  await gh.getByRole("radio", { name: "Only the ones I list" }).check();
  await expect(page.getByText("It reads only the repositories you list.")).toBeVisible();
  await expect(gh.getByText("No repository yet, so its GitHub tools refuse every read.")).toBeVisible();

  const add = gh.getByLabel("Add a repository");
  await add.fill("not a repo");
  await expect(gh.getByText("Use owner/name, like pyraagent/pyra.")).toBeVisible();
  await expect(gh.getByRole("button", { name: "Allow it" })).toBeDisabled();
  await add.fill("https://github.com/PyraAgent/pyra");
  await gh.getByRole("button", { name: "Allow it" }).click();
  await expect(page.getByText("pyraagent/pyra allowed.")).toBeVisible();
  await add.fill("pyraagent/*");
  await gh.getByRole("button", { name: "Allow it" }).click();
  const list = gh.getByRole("list", { name: "Allowed repositories" });
  await expect(list.locator("code")).toHaveText(["pyraagent/pyra", "pyraagent/*"]);
  await add.fill("PyraAgent/pyra");
  await expect(gh.getByText("Already on the list.")).toBeVisible();
  await page.screenshot({ path: `${shots}/github-list.png` });

  await gh.getByRole("button", { name: "Remove pyraagent/pyra" }).click();
  await expect(list.locator("code")).toHaveText(["pyraagent/*"]);
  // Saved on the server, not only on screen.
  await page.reload();
  await page.locator(".roster button", { hasText: "Patchwork" }).click();
  await page.getByRole("tab", { name: "Connect" }).click();
  await expect(page.getByRole("list", { name: "Allowed repositories" }).locator("code")).toHaveText(["pyraagent/*"], { timeout: 20_000 });
  await page.getByRole("radio", { name: "Any public repository" }).check();
  await expect(page.getByRole("list", { name: "Allowed repositories" })).toHaveCount(0);
});

test("Telegram: link a chat with the bot's code, see a wrong code and an unreachable chat, then unlink", async ({ page }) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto(`/office?did=${encodeURIComponent(did)}`);
  await page.locator(".roster button", { hasText: "Patchwork" }).click();
  const side = page.getByRole("complementary", { name: "Patchwork details" });
  await side.getByRole("tab", { name: "Connect" }).click();
  const t = side.getByRole("region", { name: "Telegram" });
  await expect(t.getByText("No chat linked")).toBeVisible({ timeout: 20_000 });
  await expect(t.getByRole("link", { name: "@PyraAssistantBot" })).toHaveAttribute("href", "https://t.me/PyraAssistantBot");

  // The bot cannot reach the chat: a clear error, and nothing kept.
  refuse.add(777);
  await t.getByLabel("Chat id").fill("777");
  await t.getByRole("button", { name: "Send the code" }).click();
  await expect(t.getByRole("alert")).toHaveText("Telegram did not accept a message for that chat. Open the PYRA bot, send /start, then try again.");
  await expect(t.getByRole("list", { name: "Telegram chats" })).toHaveCount(0);

  await t.getByLabel("Chat id").fill("4242");
  await t.getByRole("button", { name: "Send the code" }).click();
  await expect(page.getByText("A code is on its way. Enter it here to finish.")).toBeVisible();
  await expect(t.getByText("Waiting for the code")).toBeVisible();
  const code = codeFor(4242)!;
  expect(code).toMatch(/^\d{6}$/);
  expect(sent.at(-1)!.path).toBe("/bottest-only-telegram-token/sendMessage");
  await page.screenshot({ path: `${shots}/telegram-code.png` });

  const box = t.getByLabel("Code from the bot");
  await box.fill(code === "000000" ? "111111" : "000000");
  await t.getByRole("button", { name: "Confirm" }).click();
  await expect(t.getByRole("alert")).toHaveText("That code is wrong. 4 tries left.");
  await box.fill(code);
  await t.getByRole("button", { name: "Confirm" }).click();
  await expect(page.getByText("Linked. Notifications start now.")).toBeVisible();
  await expect(t.getByText("Linked, 0 sent")).toBeVisible();
  await expect(t.getByText("1 chat linked")).toBeVisible();
  await expect(t.getByRole("alert")).toHaveCount(0);
  await page.screenshot({ path: `${shots}/telegram-linked.png` });

  // Nothing on the page or in its requests carries the bot token.
  expect(await page.content()).not.toContain("test-only-telegram-token");

  await t.getByRole("button", { name: "Unlink" }).click();
  await expect(page.getByText("Unlinked. That chat gets nothing more.")).toBeVisible();
  await expect(t.getByText("No chat linked")).toBeVisible();
});

test("the owner panel's tabs stay on one row on a desktop", async ({ page }) => {
  for (const width of [1440, 1280, 1024]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(`/office?did=${encodeURIComponent(did)}`);
    await page.locator(".roster button", { hasText: "Patchwork" }).click();
    const side = page.getByRole("complementary", { name: "Patchwork details" });
    await side.getByRole("tab", { name: "Connect" }).click();
    const m = await side.locator(".tabs").evaluate((el) => ({ row: el.clientWidth, tops: [...el.children].map((b) => Math.round((b as HTMLElement).offsetTop)), widths: [...el.children].map((b) => Math.round(b.getBoundingClientRect().width)), gap: getComputedStyle(el).columnGap }));
    console.log(`tabs at ${width}: ${JSON.stringify(m)}`);
    expect(new Set(m.tops).size, `one row at ${width}px`).toBe(1);
  }
  await page.screenshot({ path: `${shots}/tabs-1024.png` });
});

test("the panel fits a phone", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`/office?did=${encodeURIComponent(did)}`);
  await page.locator(".roster button", { hasText: "Patchwork" }).click();
  await page.getByRole("tab", { name: "Connect" }).click();
  await expect(page.getByRole("region", { name: "Telegram" })).toBeVisible({ timeout: 20_000 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
  await page.screenshot({ path: `${shots}/phone.png`, fullPage: true });
});
