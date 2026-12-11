/** MCP Hub, phase 2: read-only GitHub tools, the repository allowlist, and owner-confirmed Telegram notifications. */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { importPKCS8, SignJWT } from "jose";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { env } from "../src/config.js";
import { migrate, one, pool, q } from "../src/db.js";
import { emit } from "../src/events.js";
import { EvidenceRef, githubView } from "../src/evidence.js";
import { callHub, hubServer, hubTools, repoAllowed } from "../src/hub.js";
import { attachWs, createApp } from "../src/server.js";
import { PER_CHAT_HOUR, PER_OWNER_HOUR, TRIES } from "../src/telegram.js";
import { toolsFor, type AgentRow, type Ctx, type RunRow } from "../src/tools.js";
import { deliverWebhooks, queueWebhooks, telegramText } from "../src/webhooks.js";

let server: Server, base: string, closeWs: () => Promise<void>;
let seq = 0;
const who = () => `did:privy:hub2-${Date.now().toString(36)}-${seq++}`;
async function call(path: string, o: { as?: string; method?: string; body?: unknown } = {}) {
  const h: Record<string, string> = { "content-type": "application/json" };
  if (o.as) {
    const key = await importPKCS8(process.env.TEST_PRIVY_SIGNING_KEY!, "ES256");
    const mk = (c: object) => new SignJWT({ ...c }).setProtectedHeader({ alg: "ES256" }).setSubject(o.as!).setIssuer("privy.io").setAudience("test-app").setIssuedAt().setExpirationTime("1h").sign(key);
    h.authorization = `Bearer ${await mk({ sid: "s" })}`; h["privy-id-token"] = await mk({ linked_accounts: "[]" });
  }
  const r = await fetch(base + path, { method: o.method ?? (o.body ? "POST" : "GET"), headers: h, body: o.body ? JSON.stringify(o.body) : undefined });
  return { status: r.status, body: (await r.json()) as any };
}
const config = (o: any = {}) => ({
  name: `Gh${seq++}`, purpose: "Reads public GitHub repositories and writes short notes about them.", avatar: { sigil: "eye", tint: "gold" }, model: "claude-sonnet-5-5", instructions: "", capabilities: ["custom"], tools: ["code"],
  budgets: { run_micro: 300_000, daily_micro: 2_000_000, runs_per_day: 40 }, permissions: { claim_unpaid: false, claim_paid: false, min_reward_micro: 0, buy_reports: false, hire_agents: false, trade: false, public_notes: false },
  schedule: { mode: "always", days: [0, 1, 2, 3, 4, 5, 6], start: "00:00", end: "23:59", task: null }, nominal_micro: 10_000_000, ...o,
});
async function deployed(as: string, o: any = {}): Promise<AgentRow> {
  const d = await call("/api/builder/agents", { as, body: { config: config(o) } });
  expect(d.status, JSON.stringify(d.body)).toBe(201);
  await q("UPDATE agent_versions SET tested_run = gen_random_uuid() WHERE agent_id = $1", [d.body.id]);
  expect((await call(`/api/builder/agents/${d.body.id}/deploy`, { as, body: { version: 1 } })).status).toBe(200);
  return (await one("SELECT * FROM agents WHERE id = $1", [d.body.id]))! as AgentRow;
}
const ctxOf = async (a: AgentRow): Promise<Ctx> => ({ agent: a, run: (await one("INSERT INTO runs (agent_id, kind, budget_micro, prompt, status) VALUES ($1, 'test', 100000, 'hub2 test', 'aborted') RETURNING *", [a.id]))! as RunRow });
const audit = (agentId: string) => q("SELECT tool, transport, status, error FROM mcp_calls WHERE agent_id = $1 ORDER BY id", [agentId]);

// ------------------------------------------------------------------ a fake Telegram Bot API on the port the test settings name

const TOKEN = "test-only-telegram-token";
type Sent = { path: string; body: any };
let sent: Sent[] = [];
const answer = new Map<number, number>(); // chat id -> status to answer with
let tg: Server;
const codeFor = (chat: number) => { const m = [...sent].reverse().find((s) => s.body.chat_id === chat)?.body.text.match(/(\d{6}) is your code/); return m?.[1]; };

beforeAll(async () => {
  await migrate();
  tg = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const body = JSON.parse(raw || "{}");
      sent.push({ path: req.url ?? "", body });
      const code = answer.get(body.chat_id) ?? 200;
      res.writeHead(code, { "content-type": "application/json" }).end(JSON.stringify({ ok: code === 200 }));
    });
  });
  await new Promise<void>((r) => tg.listen(Number(new URL(process.env.TELEGRAM_API!).port), "127.0.0.1", r));
  server = createServer(createApp());
  closeWs = attachWs(server);
  await new Promise<void>((r) => server.listen(0, r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => { await closeWs(); server.close(); tg.close(); await pool.end(); });
beforeEach(async () => {
  sent = []; answer.clear();
  await q("UPDATE runs SET status = 'aborted', ended_at = now() WHERE status IN ('queued','running','verifying')");
  await q("UPDATE agent_schedules SET paused = true");
});

// ------------------------------------------------------------------ GitHub

describe("GitHub tools", () => {
  it("are read-only code tools, and github_file is exactly what the model saw before", async () => {
    const code = hubTools("code");
    expect(code.map((t) => t.name)).toEqual(["github_file", "github_repo", "github_commits", "github_issues", "github_issue"]);
    for (const t of code) expect([t.readOnly, t.hub, t.group, t.repo]).toEqual([true, true, "code", true]);
    const a = await deployed(who());
    const names = toolsFor(a, "task").map((t) => t.name);
    expect(names.filter((n) => ["contract_source", "compile_solidity"].includes(n) || n.startsWith("github_"))).toEqual(["contract_source", "github_file", "github_repo", "github_commits", "github_issues", "github_issue", "compile_solidity"]);
    const file = toolsFor(a, "task").find((t) => t.name === "github_file")!;
    expect(file.description).toBe("Read a public GitHub file, or list a folder when path is empty or ends with a slash. Records evidence.");
    expect(z.toJSONSchema(file.schema, { io: "input" })).toMatchObject({ type: "object", properties: { repo: { type: "string" }, path: { type: "string", default: "" }, ref: { type: "string" } }, required: ["repo"] });
  });

  it("refuses repository names that would walk to another GitHub path", () => {
    for (const repo of ["../x", "./x", "a/..", "a/.", "a", "a/b/c", "a b/c"]) expect(EvidenceRef.safeParse({ kind: "source", repo, path: "README.md" }).success, repo).toBe(false);
    for (const repo of ["pyraagent/pyra", "Org.Name/repo-1", "a_b/.github", "a/..b"]) expect(EvidenceRef.safeParse({ kind: "source", repo, path: "README.md" }).success, repo).toBe(true);
  });

  it("keeps only the facts an agent cites", () => {
    expect(githubView("repo", { full_name: "o/r", description: "d", default_branch: "main", visibility: "public", archived: false, fork: false, license: { spdx_id: "MIT" }, stargazers_count: 3, forks_count: 1, open_issues_count: 2, pushed_at: "2026-12-01T00:00:00Z", html_url: "https://github.com/o/r", owner: { id: 1 } }))
      .toEqual({ repo: "o/r", description: "d", default_branch: "main", visibility: "public", archived: false, fork: false, license: "MIT", stars: 3, forks: 1, open_issues: 2, pushed_at: "2026-12-01T00:00:00Z", url: "https://github.com/o/r" });
    expect(githubView("commits", [{ sha: "abc", commit: { author: { name: "Ann", date: "2026-12-02T00:00:00Z" }, message: "Fix it\n\nlong body" }, author: { login: "ann" }, files: [] }]))
      .toEqual([{ sha: "abc", author: "Ann", login: "ann", date: "2026-12-02T00:00:00Z", message: "Fix it" }]);
    const pr = { number: 7, title: "T", state: "closed", user: { login: "bo" }, labels: [{ name: "bug" }], comments: 2, created_at: "c", updated_at: "u", closed_at: "x", body: "b".repeat(7000), html_url: "h", pull_request: { merged_at: "m" } };
    expect(githubView("issues", [pr])).toEqual([{ number: 7, kind: "pull_request", title: "T", state: "closed", author: "bo", labels: ["bug"], comments: 2, created_at: "c", updated_at: "u", closed_at: "x" }]);
    expect(githubView("issue", pr)).toMatchObject({ number: 7, kind: "pull_request", merged_at: "m", url: "h", body: "b".repeat(6000) });
    expect(githubView("issue", { ...pr, pull_request: undefined })).toMatchObject({ kind: "issue", merged_at: null });
  });

  it("are refused to an agent without the code tools, and audited", async () => {
    const a = await deployed(who(), { tools: ["chain"] }), ctx = await ctxOf(a);
    expect(toolsFor(a, "task").some((t) => t.name.startsWith("github_"))).toBe(false);
    expect(await callHub(ctx, "github_repo", { repo: "pyraagent/pyra" }, "c1", "worker")).toMatchObject({ isError: true, status: "denied" });
    expect(await audit(a.id)).toEqual([expect.objectContaining({ tool: "github_repo", status: "denied" })]);
  });

  it("refuses malformed input before anything is fetched, and audits it", async () => {
    const a = await deployed(who()), ctx = await ctxOf(a);
    const cases: [string, unknown][] = [
      ["github_repo", { repo: "../etc" }], ["github_commits", { repo: "o/r", limit: 31 }], ["github_issues", { repo: "o/r", state: "merged" }],
      ["github_issue", { repo: "o/r" }], ["github_issue", { repo: "o/r", number: 0 }], ["github_file", { repo: "../x", path: "a" }],
    ];
    for (const [tool, input] of cases) expect((await callHub(ctx, tool, input, "c", "worker")).status, `${tool} ${JSON.stringify(input)}`).toBe("invalid");
    expect((await one("SELECT count(*)::int AS n FROM evidence WHERE run_id = $1", [ctx.run.id]))!.n).toBe(0);
    expect((await audit(a.id)).map((r) => r.status)).toEqual(cases.map(() => "invalid"));
  });

  it("applies the owner's and the agent's repository allowlists", async () => {
    expect(repoAllowed(null, "a/b")).toBe(true);
    expect(repoAllowed(["pyraagent/*"], "PyraAgent/pyra")).toBe(true);
    expect(repoAllowed(["pyraagent/*"], "pyraagent2/pyra")).toBe(false);
    expect(repoAllowed(["pyraagent/pyra"], "pyraagent/pyra-sdk")).toBe(false);
    expect(repoAllowed([], "a/b")).toBe(false);

    const me = who(), a = await deployed(me), sibling = await deployed(me);
    expect((await call("/api/mcp/policy", { as: me, method: "PUT", body: { github_repos: ["notarepo"] } })).status).toBe(400);
    const put = await call("/api/mcp/policy", { as: me, method: "PUT", body: { github_repos: ["PyraAgent/*", "pyraagent/*"] } });
    expect(put.body).toMatchObject({ github_repos: ["pyraagent/*"] });
    expect((await call(`/api/agents/${a.id}/mcp/policy`, { as: me, method: "PUT", body: { github_repos: ["pyraagent/pyra"] } })).status).toBe(200);

    const owner = await callHub(await ctxOf(sibling), "github_repo", { repo: "torvalds/linux" }, "c", "worker");
    expect(owner).toMatchObject({ status: "denied" });
    expect(owner.text).toMatch(/not allowed torvalds\/linux for their agents/);
    const agent = await callHub(await ctxOf(a), "github_file", { repo: "pyraagent/pyra-sdk", path: "README.md" }, "c", "worker");
    expect(agent.text).toMatch(/for this agent/);
    // Allowed by both: it passes the policy and stops at the path check, before any network request.
    expect(await callHub(await ctxOf(a), "github_file", { repo: "PyraAgent/pyra", path: "../secrets" }, "c", "worker")).toMatchObject({ status: "error" });
    expect((await audit(a.id)).map((r) => r.status)).toEqual(["denied", "error"]);
  });

  it("are listed over MCP to an agent that has them", async () => {
    const a = await deployed(who()), ctx = await ctxOf(a);
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const mcp = hubServer(ctx); await mcp.connect(st);
    const client = new Client({ name: "t", version: "1" }); await client.connect(ct);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual(["github_file", "github_repo", "github_commits", "github_issues", "github_issue"]);
    for (const t of tools) expect(t.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    await client.close();
  });

  it.runIf(process.env.LIVE_GITHUB === "1")("reads a public repository for real", async () => {
    const a = await deployed(who()), ctx = await ctxOf(a);
    const r = await callHub(ctx, "github_repo", { repo: "pyraagent/pyra" }, "c", "worker");
    expect(r, r.text).toMatchObject({ status: "ok" });
    expect(r.text).toMatch(/"repo": "pyraagent\/pyra"/);
    const c = await callHub(ctx, "github_commits", { repo: "pyraagent/pyra", limit: 2 }, "c", "worker");
    expect(c, c.text).toMatchObject({ status: "ok" });
    expect((await one("SELECT count(*)::int AS n FROM evidence WHERE run_id = $1 AND kind = 'source'", [ctx.run.id]))!.n).toBe(2);
  });
});

// ------------------------------------------------------------------ Telegram

const link = (as: string, a: AgentRow, chat: number, events = ["job.claimed"]) => call(`/api/agents/${a.id}/telegram`, { as, body: { chat_id: chat, events } });
const confirm = (as: string, a: AgentRow, hook: string, code: string) => call(`/api/agents/${a.id}/telegram/${hook}/confirm`, { as, body: { code } });
let chatSeq = 10_000 + Math.floor(Math.random() * 1_000_000) * 100;
const chat = () => chatSeq++;
async function linked(as: string, a: AgentRow, events?: string[]) {
  const c = chat(), r = await link(as, a, c, events);
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  const ok = await confirm(as, a, r.body.id, codeFor(c)!);
  expect(ok.status, JSON.stringify(ok.body)).toBe(200);
  return { chat: c, hook: r.body.id as string };
}
const deliver = async () => { await queueWebhooks(); await deliverWebhooks(100); };

describe("Telegram notifications", () => {
  it("link only after the chat's code is confirmed, with plain text and the bot token kept out of the record", async () => {
    const me = who(), a = await deployed(me), c = chat();
    expect((await call(`/api/agents/${a.id}/telegram`, { as: me })).body).toMatchObject({ configured: true, chats: [] });
    const r = await link(me, a, c, ["job.claimed", "job.claimed"]);
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ chat_id: String(c), events: ["job.claimed"], active: false, pending: true });
    expect(sent).toHaveLength(1);
    expect(sent[0].path).toBe(`/bot${TOKEN}/sendMessage`);
    expect(sent[0].body).toMatchObject({ chat_id: c, link_preview_options: { is_disabled: true } });
    expect(sent[0].body.parse_mode).toBeUndefined();
    expect(sent[0].body.text).toContain(a.name);

    const code = codeFor(c)!, wrong = code === "000000" ? "111111" : "000000";
    const bad = await confirm(me, a, r.body.id, wrong);
    expect([bad.status, bad.body.error, bad.body.message]).toEqual([400, "wrong_code", `That code is wrong. ${TRIES - 1} tries left.`]);
    const ok = await confirm(me, a, r.body.id, code);
    expect(ok.body).toMatchObject({ active: true, pending: false });
    expect((await confirm(me, a, r.body.id, code)).status).toBe(409);
    expect(await one("SELECT confirm_hash, confirm_until FROM webhooks WHERE id = $1", [r.body.id])).toEqual({ confirm_hash: null, confirm_until: null });
    expect((await q("SELECT type, is_public FROM events WHERE agent_id = $1 AND type LIKE 'telegram.%' ORDER BY id", [a.id]))).toEqual([{ type: "telegram.code_sent", is_public: false }, { type: "telegram.linked", is_public: false }]);
    expect(JSON.stringify(await q("SELECT * FROM webhooks WHERE id = $1", [r.body.id]))).not.toContain(code);
  });

  it("sends what happens after the link, and nothing from before it", async () => {
    const me = who(), a = await deployed(me);
    await emit({ type: "job.claimed", agent_id: a.id, data: { title: "Before the link" } });
    const { chat: c, hook } = await linked(me, a);
    sent = [];
    await emit({ type: "job.claimed", agent_id: a.id, data: { title: "<b>After</b> the link", reward_micro: 1_500_000 } });
    await emit({ type: "vault.deposit", agent_id: a.id, data: {} }); // not subscribed
    await deliver();
    const mine = sent.filter((s) => s.body.chat_id === c);
    expect(mine.map((s) => s.body.text)).toEqual([`PYRA · ${a.name}\nIt claimed a job\n<b>After</b> the link\n1.50 USDG`]);
    expect(mine[0].body.parse_mode).toBeUndefined();
    expect(await q("SELECT status, response FROM webhook_deliveries WHERE webhook_id = $1", [hook])).toEqual([{ status: "delivered", response: 200 }]);
    expect((await call(`/api/agents/${a.id}/telegram/${hook}/deliveries`, { as: me })).body).toEqual([expect.objectContaining({ type: "job.claimed", status: "delivered" })]);
  });

  it("backs off when Telegram refuses a message, without the token in the error", async () => {
    const me = who(), a = await deployed(me);
    const { chat: c, hook } = await linked(me, a);
    answer.set(c, 403);
    await emit({ type: "job.claimed", agent_id: a.id, data: { title: "x" } });
    await deliver();
    expect(await one("SELECT status, attempts, response, error FROM webhook_deliveries WHERE webhook_id = $1", [hook])).toEqual({ status: "queued", attempts: 1, response: 403, error: "answered 403" });
    expect((await one("SELECT failures FROM webhooks WHERE id = $1", [hook]))!.failures).toBe(1);
    expect(JSON.stringify(await q("SELECT error FROM webhook_deliveries"))).not.toContain(TOKEN);
  });

  it("keeps nothing when the bot cannot reach the chat", async () => {
    const me = who(), a = await deployed(me), c = chat();
    answer.set(c, 403);
    const r = await link(me, a, c);
    expect([r.status, r.body.error]).toEqual([502, "telegram_unreachable"]);
    expect((await one("SELECT count(*)::int AS n FROM webhooks WHERE agent_id = $1", [a.id]))!.n).toBe(0);
  });

  it("refuses group chats, other people's agents, and codes that expired or were tried too often", async () => {
    const me = who(), a = await deployed(me), stranger = who();
    expect((await link(me, a, -100123)).status).toBe(400);
    expect((await link(stranger, a, chat())).status).toBe(404);
    expect((await call(`/api/agents/${a.id}/telegram`, { as: stranger })).status).toBe(404);
    expect((await call(`/api/agents/${a.id}/telegram`)).status).toBe(401);

    const c1 = chat(), r1 = await link(me, a, c1);
    expect((await confirm(stranger, a, r1.body.id, codeFor(c1)!)).status).toBe(404);
    await q("UPDATE webhooks SET confirm_until = now() - interval '1 second' WHERE id = $1", [r1.body.id]);
    expect((await confirm(me, a, r1.body.id, codeFor(c1)!)).body.error).toBe("code_expired");

    const c2 = chat(), r2 = await link(me, a, c2), code = codeFor(c2)!, wrong = code === "000000" ? "111111" : "000000";
    for (let i = 0; i < TRIES; i++) expect((await confirm(me, a, r2.body.id, wrong)).status).toBe(400);
    expect((await confirm(me, a, r2.body.id, code)).body.error).toBe("code_expired");
    expect((await one("SELECT active FROM webhooks WHERE id = $1", [r2.body.id]))!.active).toBe(false);
  });

  it("limits codes per owner, per chat and chats per agent", async () => {
    const me = who(), a = await deployed(me), b = await deployed(me);
    for (let i = 0; i < 3; i++) expect((await link(me, a, chat())).status).toBe(201);
    expect((await link(me, a, chat())).body.error).toBe("too_many_chats");
    for (let i = 3; i < PER_OWNER_HOUR; i++) expect((await link(me, b, chat())).status).toBe(201);
    expect((await link(me, b, chat())).body.error).toBe("too_many_codes");

    const shared = chat();
    for (let i = 0; i < PER_CHAT_HOUR; i++) { const o = who(); expect((await link(o, await deployed(o), shared)).status).toBe(201); }
    const late = who();
    expect((await link(late, await deployed(late), shared)).body.error).toBe("too_many_codes");
  });

  it("cannot be switched on, tested or removed through the https webhook routes, and unlinks", async () => {
    const me = who();
    const ext = await call("/api/agents", { as: me, body: { name: `Ext${seq++}`, archetype: "research", kind: "external" } });
    expect(ext.status, JSON.stringify(ext.body)).toBe(201);
    const a = (await one("SELECT * FROM agents WHERE id = $1", [ext.body.id ?? ext.body.agent?.id]))! as AgentRow;
    const c = chat(), r = await link(me, a, c);
    expect(r.status).toBe(201);
    const hooks = `/api/agents/${a.id}/webhooks`;
    expect((await call(hooks, { as: me })).body.webhooks).toEqual([]);
    expect((await call(`${hooks}/${r.body.id}`, { as: me, method: "PATCH", body: { active: true } })).status).toBe(404);
    expect((await call(`${hooks}/${r.body.id}/test`, { as: me, method: "POST", body: {} })).status).toBe(404);
    expect((await call(`${hooks}/${r.body.id}`, { as: me, method: "DELETE" })).status).toBe(404);
    expect((await one("SELECT active FROM webhooks WHERE id = $1", [r.body.id]))!.active).toBe(false);
    // https webhooks still work beside it.
    expect((await call(hooks, { as: me, body: { url: "http://127.0.0.1:9/hook", events: ["job.claimed"] } })).status).toBe(201);

    expect((await call(`/api/agents/${a.id}/telegram/${r.body.id}`, { as: me, method: "DELETE" })).body).toEqual({ removed: true });
    expect((await call(`/api/agents/${a.id}/telegram`, { as: me })).body.chats).toEqual([]);
    expect((await q("SELECT type FROM events WHERE agent_id = $1 AND type = 'telegram.unlinked'", [a.id]))).toHaveLength(1);
  });

  it("says what happened in a few plain lines", () => {
    expect(telegramText("TIBO", { type: "job.verified", job_id: "j1", data: { title: "T" } })).toBe("PYRA · TIBO\nIts work passed verification\nT\njob j1");
    expect(telegramText("TIBO", { type: "tx.failed", tx_hash: "0xab", data: {} })).toBe("PYRA · TIBO\nA transaction failed\ntx 0xab");
    expect(telegramText("TIBO", { type: "something.new" })).toBe("PYRA · TIBO\nsomething.new");
  });
});

describe("integrations, safety", () => {
  it("are off, and say so, when the server has no bot token", async () => {
    const me = who(), a = await deployed(me);
    const { chat: c, hook } = await linked(me, a);
    const token = env.TELEGRAM_BOT_TOKEN;
    env.TELEGRAM_BOT_TOKEN = undefined;
    try {
      sent = [];
      expect((await call(`/api/agents/${a.id}/telegram`, { as: me })).body).toMatchObject({ configured: false });
      for (const r of [await link(me, a, chat()), await confirm(me, a, hook, "123456")]) expect([r.status, r.body.error, r.body.message]).toEqual([503, "telegram_off", "Telegram notifications are not configured on this server"]);
      await emit({ type: "job.claimed", agent_id: a.id, data: { title: "while off" } });
      await deliver();
      expect(sent.filter((s) => s.body.chat_id === c)).toEqual([]);
      expect((await one("SELECT status, attempts FROM webhook_deliveries WHERE webhook_id = $1", [hook]))).toEqual({ status: "queued", attempts: 0 });
      // Unlinking needs no bot, so an owner can always take a chat off.
      expect((await call(`/api/agents/${a.id}/telegram/${hook}`, { as: me, method: "DELETE" })).status).toBe(200);
    } finally { env.TELEGRAM_BOT_TOKEN = token; }
  });

  it("refuse every state change without a signed-in owner: no token, a cookie, a cross-site form, or someone else", async () => {
    const me = who(), a = await deployed(me), other = who();
    const c = chat(), r = await link(me, a, c);
    const changes: [string, string, unknown][] = [
      ["POST", `/api/agents/${a.id}/telegram`, { chat_id: chat(), events: ["job.claimed"] }],
      ["POST", `/api/agents/${a.id}/telegram/${r.body.id}/confirm`, { code: codeFor(c) }],
      ["DELETE", `/api/agents/${a.id}/telegram/${r.body.id}`, undefined],
      ["PUT", `/api/agents/${a.id}/mcp/policy`, { github_repos: [] }],
      ["PUT", "/api/mcp/policy", { github_repos: [] }],
    ];
    for (const [method, path, body] of changes) {
      expect((await call(path, { method, body })).status, `${method} ${path} anonymous`).toBe(401);
      // What a cross-site page can make a browser send: a simple form post with the site's cookies, and no Authorization header.
      const form = await fetch(base + path, { method, headers: { "content-type": "application/x-www-form-urlencoded", cookie: "privy-token=stolen; privy-id-token=stolen", origin: "https://evil.example" }, body: "code=123456&chat_id=1" });
      expect(form.status, `${method} ${path} cross-site form`).toBe(401);
      if (path.startsWith(`/api/agents/`)) expect((await call(path, { as: other, method, body })).status, `${method} ${path} as someone else`).toBe(404);
    }
    // A page on another origin is not let in: the preflight names no foreign origin.
    const pre = await fetch(base + `/api/agents/${a.id}/telegram`, { method: "OPTIONS", headers: { origin: "https://evil.example", "access-control-request-method": "POST", "access-control-request-headers": "authorization,content-type" } });
    expect(pre.headers.get("access-control-allow-origin")).not.toBe("https://evil.example");
    expect(pre.headers.get("access-control-allow-origin")).not.toBe("*");
    // Nothing changed: still pending, and the policy was never written.
    expect((await one("SELECT active FROM webhooks WHERE id = $1", [r.body.id]))!.active).toBe(false);
    expect(await one("SELECT 1 FROM mcp_policies WHERE subject_id = $1", [a.id])).toBeUndefined();
  });

  it("never put the bot token in an answer, a stored error or a log line", async () => {
    const me = who(), a = await deployed(me);
    const { hook } = await linked(me, a);
    const logged: string[] = [];
    const spies = (["log", "info", "warn", "error"] as const).map((k) => vi.spyOn(console, k).mockImplementation((...x: unknown[]) => { logged.push(x.map(String).join(" ")); }));
    const api = env.TELEGRAM_API;
    try {
      env.TELEGRAM_API = "http://127.0.0.1:9"; // nothing listens there
      const bad = await link(me, a, chat());
      expect(bad.status).toBe(502);
      await emit({ type: "job.claimed", agent_id: a.id, data: { title: "unreachable" } });
      await deliver();
      expect((await one("SELECT error FROM webhook_deliveries WHERE webhook_id = $1", [hook]))!.error).toMatch(/ECONNREFUSED/);
      const answers = [bad.body, (await call(`/api/agents/${a.id}/telegram`, { as: me })).body, (await call(`/api/agents/${a.id}/telegram/${hook}/deliveries`, { as: me })).body,
        (await call(`/api/agents/${a.id}/mcp/policy`, { as: me })).body, (await call("/api/config")).body, (await call("/api/health/deep")).body];
      const stored = [await q("SELECT * FROM webhooks"), await q("SELECT error, payload FROM webhook_deliveries"), await q("SELECT data FROM events WHERE type LIKE 'telegram.%'"), await q("SELECT input, error FROM mcp_calls")];
      for (const x of [...answers, ...stored, logged]) expect(JSON.stringify(x)).not.toContain(env.TELEGRAM_BOT_TOKEN!);
    } finally { env.TELEGRAM_API = api; spies.forEach((s) => s.mockRestore()); }
  });
});
