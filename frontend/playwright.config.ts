import { defineConfig } from "@playwright/test";

/** Uses the Chrome already installed. Start backend `npx tsx test/stack.ts` and `npx vite -c vite.e2e.config.ts` first. */
export default defineConfig({
  testDir: "e2e",
  // The billing tests need a stack started with BILLING=1, and the others need one without it.
  testMatch: process.env.E2E_BILLING ? /(journey|phase4)\.spec/ : /(app|phase3|rewards|market|intelligence|guests|templates|scheduler|integrations|stats)\.spec/,
  timeout: 90_000,
  workers: 1,
  use: { baseURL: process.env.PYRA_WEB ?? "http://localhost:5174", channel: "chrome", launchOptions: { args: ["--use-angle=d3d11", "--ignore-gpu-blocklist"] } },
});
