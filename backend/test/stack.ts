/**
 * Test-only. Boots Postgres, an anvil fork of Robinhood Chain testnet with the real contracts, the real API
 * and the real worker, then a token endpoint for the browser tests. Only the model is scripted.
 */
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import setup from "./global-setup.js";

const stop = await setup();
Object.assign(process.env, JSON.parse(readFileSync(new URL("./.env.test.json", import.meta.url), "utf8")), { CORS_ORIGINS: "http://localhost:5174", PORT: "8790", PUBLIC_RPC_URL: "http://127.0.0.1:8599", HOUSE_OWNER_DID: "did:privy:house", DAILY_PAYOUTS: "true", GUEST_PER_HOUR: "50", GUEST_PER_DAY: "200",
  // BILLING=1 runs the same stack with AI billing on, paid to an address nobody holds a key for.
  ...(process.env.BILLING ? { AI_BILLING_TREASURY: "0x00000000000000000000000000000000000a1b11", AI_FREE_TESTS: "2" } : {}) });

// LIVE_AI reads the provider key from backend/.env, the way test/live-sandbox.ts does. It is never printed.
if (process.env.LIVE_AI && !process.env.ANTHROPIC_API_KEY) {
  const line = readFileSync(new URL("../.env", import.meta.url), "utf8").split(/\r?\n/).find((l) => l.startsWith("ANTHROPIC_API_KEY="));
  process.env.ANTHROPIC_API_KEY = line?.slice("ANTHROPIC_API_KEY=".length).trim().replace(/^["']|["']$/g, "");
}

const { importPKCS8, SignJWT } = await import("jose");
const { createTestClient, http, publicActions } = await import("viem");
const { generatePrivateKey, privateKeyToAccount } = await import("viem/accounts");
const { migrate } = await import("../src/db.js");
const { network, USDG, UNIV4 } = await import("../src/config.js");
const { attachWs, createApp } = await import("../src/server.js");
const { startWorker } = await import("../src/worker.js");

const chain = { ...network.chain, rpcUrls: { default: { http: [process.env.RPC_URL!] } } };
const tc = createTestClient({ chain, mode: "anvil", transport: http(undefined, { timeout: 60_000 }), cacheTime: 0 }).extend(publicActions);
await migrate();
const server = createServer(createApp());
attachWs(server);
server.listen(8790);

const slow = (ms: number) => new Promise((r) => setTimeout(r, ms));
const call = (name: string, input: unknown) => ({ content: [{ type: "tool_use", id: `toolu_${Math.random().toString(36).slice(2)}`, name, input }] as any, stop: "tool_use", costMicro: 2400, inputTokens: 900, outputTokens: 120, id: `msg_${Math.random().toString(36).slice(2)}` });
/** A job titled "Workbench check": a plan, a chain read, a sandbox run, a note, a write that waits for the owner, then the work. */
function bench(messages: any[]) {
  const n = messages.filter((m) => m.role === "assistant").length;
  const texts = messages.filter((m) => m.role === "user" && Array.isArray(m.content)).flatMap((m) => m.content.map((b: any) => (typeof b.content === "string" ? b.content : b.text ?? "")));
  const chainEv = /evidence_id: ([0-9a-f-]{36})/.exec(texts.find((t) => t.includes('"isContract"')) ?? "")?.[1];
  const boxEv = /evidence_id: ([0-9a-f-]{36}) \(bash_code_execution/.exec(texts.join("\n"))?.[1];
  const plan = (...s: string[]) => call("update_plan", { steps: ["Read the USDG address", "Add the numbers in the sandbox", "Send the sum to the client's API", "Submit the work"].map((title, i) => ({ title, status: s[i] ?? "todo" })) });
  if (n === 0) return plan("doing");
  if (n === 1) return call("chain_address", { address: USDG });
  if (n === 2) {
    const t = call("remember", { content: "This client wants the script behind every number it is given.", kind: "preference" });
    return { ...t, costMicro: 7400, content: [
      { type: "server_tool_use", id: "srvtoolu_bench", name: "bash_code_execution", input: { command: "python3 -c \"print(sum([1, 2, 3, 4]))\"" } },
      { type: "bash_code_execution_tool_result", tool_use_id: "srvtoolu_bench", content: { type: "bash_code_execution_result", stdout: "10\n", stderr: "", return_code: 0 } },
      ...t.content] };
  }
  if (n === 3) return plan("done", "done", "doing");
  if (n === 4) return call("api_request", { method: "POST", url: "https://api.example.com/v1/results", body: { sum: 10 } });
  if (n === 5) return plan("done", "done", "done", "doing");
  return call("submit_result", {
    summary: "The USDG address on testnet holds contract code, and one to four sums to ten.",
    report_markdown: "# Findings\nThe USDG address holds bytecode at a pinned block. The sandbox added one to four and printed ten. ".repeat(2),
    claims: [{ statement: "The USDG address is a contract.", evidence: [{ id: chainEv, quote: '"isContract": true' }] }, { statement: "One to four sums to ten.", evidence: [{ id: boxEv, quote: "stdout: 10" }] }],
    deliverables: [{ kind: "code", title: "The sum, as it ran", language: "python", content: "print(sum([1, 2, 3, 4]))" }],
  });
}
const { createLlm } = await import("../src/llm.js");
/** LIVE_AI=1 uses the real model on the fork. It costs real cents and is never part of the normal suites. */
let live = process.env.LIVE_AI ? createLlm() : null;
if (live) {
  // A hard ceiling on what a live session can spend, counted in a file so a restart cannot reset it. LIVE_CAP_MICRO, default $0.30.
  const { AiCap, capped } = await import("../src/aicap.js"), { tmpdir } = await import("node:os"), { join } = await import("node:path");
  const cap = new AiCap(join(tmpdir(), "pyra-live-ai-cap.json"), Number(process.env.LIVE_CAP_MICRO ?? 300_000));
  const { env } = await import("../src/config.js");
  live = capped(live, cap, { turn: env.PYRA_MODEL, review: env.PYRA_REVIEW_MODEL });
  console.log(`live AI on, ceiling $${(cap.cap / 1e6).toFixed(2)}, $${(cap.total() / 1e6).toFixed(4)} counted so far`);
}
startWorker(live ?? {
  async turn({ messages, tools }) {
    await slow(Number(process.env.STEP_MS ?? 1500));
    const last = messages[messages.length - 1] as any;
    const text = typeof last.content === "string" ? last.content : last.content.map((b: any) => b.content ?? "").join("\n");
    const names = tools.map((t: any) => t.name);
    if (names.includes("claim_job")) {
      if (messages.length === 1) return call("list_jobs", {});
      const jobs = JSON.parse(text);
      const pick = jobs.find((j: any) => /Workbench check/.test(j.title)) ?? jobs[0];
      return jobs.length ? call("claim_job", { job_id: pick.id, plan: "Read the address from the chain and report what is there." }) : call("finish", { reason: "nothing fits" });
    }
    if (names.includes("finish_test")) return messages.length === 1 && names.includes("chain_address") ? call("chain_address", { address: USDG }) : call("finish_test", { answer: "The USDG address holds contract code, according to one chain read at a pinned block." });
    if (names.includes("publish_note")) {
      const id = /evidence_id: ([0-9a-f-]{36})/.exec(text)?.[1];
      return id ? call("publish_note", { title: "USDG is a live contract", body: "One chain read at a pinned block shows the USDG address holds contract code.", evidence_ids: [id] }) : call("chain_address", { address: USDG });
    }
    if (!names.includes("submit_result")) return call("finish", { reason: "holding" });
    if (/Workbench check/.test(typeof messages[0].content === "string" ? messages[0].content : "")) return bench(messages);
    if (messages.length === 1) return call("chain_head", {});
    const id = /"isContract"/.test(text) ? /evidence_id: ([0-9a-f-]{36})/.exec(text)?.[1] : undefined;
    if (!id) return call("chain_address", { address: USDG });
    return call("submit_result", { summary: "USDG on Robinhood Chain testnet is a deployed contract.", report_markdown: "The USDG address holds bytecode at a pinned block, read directly from the chain. ".repeat(2), claims: [{ statement: "The USDG address is a contract.", evidence: [{ id, quote: '"isContract": true' }] }] });
  },
  async review() {
    await slow(1500);
    return { json: { criteria: [{ index: 0, met: true, reason: "The chain read shows bytecode." }], unsupported_claims: [], score: 88, feedback: "" }, costMicro: 1800 };
  },
});
setInterval(() => void tc.mine({ blocks: 3 }).catch(() => {}), 1200);

const key = await importPKCS8(process.env.TEST_PRIVY_SIGNING_KEY!, "ES256");
const wallets = new Map<string, Promise<`0x${string}`>>();
let queue: Promise<unknown> = Promise.resolve();
async function create(): Promise<`0x${string}`> {
  const pk = generatePrivateKey();
  const a = privateKeyToAccount(pk).address;
  await tc.setBalance({ address: a, value: 10n ** 18n });
  await tc.impersonateAccount({ address: UNIV4.poolManager });
  for (let i = 0; i < 5; i++) {
    await tc.setBalance({ address: UNIV4.poolManager, value: 10n ** 18n });
    // The fork fetches a new address's state from the public testnet, which can be slow. A timed-out send is tried again.
    try {
      const hash = await (tc.request({ method: "eth_sendTransaction", params: [{ from: UNIV4.poolManager, to: USDG, gas: "0x493e0", data: `0xa9059cbb${a.slice(2).padStart(64, "0")}${(100_000_000).toString(16).padStart(64, "0")}` }] } as any, { retryCount: 0 }) as Promise<`0x${string}`>);
      const r = await tc.waitForTransactionReceipt({ hash, timeout: 60_000 });
      if (r.status === "success") return pk;
    } catch (e) { console.error("[stack] funding a test wallet:", (e as Error).message.split("\n")[0]); }
  }
  throw new Error("could not fund the test wallet");
}
// One at a time: every wallet is funded from the same impersonated account.
function walletFor(did: string) {
  let w = wallets.get(did);
  // A wallet that could not be funded is forgotten, so the next sign-in tries again instead of failing for good.
  if (!w) { w = queue.then(create, create); queue = w.catch(() => {}); wallets.set(did, w); w.catch(() => wallets.delete(did)); }
  return w;
}
const { scenario } = await import("./scenario.js");
const acts = scenario(tc, chain);
async function person(did: string) {
  const pk = await walletFor(did), address = privateKeyToAccount(pk).address;
  const mk = (c: object) => new SignJWT(c as any).setProtectedHeader({ alg: "ES256" }).setSubject(did).setIssuer("privy.io").setAudience("test-app").setIssuedAt().setExpirationTime("2h").sign(key);
  return { did, pk, address, access: await mk({ sid: "s" }), id: await mk({ linked_accounts: JSON.stringify([{ type: "wallet", address, chain_type: "ethereum", wallet_client_type: "privy" }]) }) };
}
createServer(async (req, res) => {
  const u = new URL(req.url!, "http://x"), say = (code: number, o: unknown) => { res.writeHead(code, { "content-type": "application/json", "access-control-allow-origin": "http://localhost:5174" }); res.end(JSON.stringify(o)); };
  try {
    if (u.pathname === "/scenario/prizes") return say(200, await acts.prizes(await Promise.all(u.searchParams.get("dids")!.split(",").map(person))));
    if (u.pathname === "/scenario/finalize") return say(200, await acts.finalize(Number(u.searchParams.get("epoch"))));
    if (u.pathname === "/scenario/daily") return say(200, await acts.daily(await Promise.all(u.searchParams.get("dids")!.split(",").map(person))));
    if (u.pathname === "/scenario/clock") return say(200, await acts.clock(Number(u.searchParams.get("to"))));
    say(200, await person(u.searchParams.get("did") ?? "did:privy:e2e"));
  } catch (e) { console.error("[stack]", (e as Error).message); say(500, { error: (e as Error).message }); }
}).listen(8791);
console.log("stack ready");
process.on("SIGTERM", async () => { await stop(); process.exit(0); });
