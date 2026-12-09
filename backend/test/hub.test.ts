/** MCP Hub, phase 1: registry, authorization and isolation, malformed input, limits, timeouts, the audit, MCP, the worker and the owner API. */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { importPKCS8, SignJWT } from "jose";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { USDG } from "../src/config.js";
import { migrate, one, pool, q } from "../src/db.js";
import { callHub, hubServer, hubTools, MAX_INPUT, OWNER_PER_MINUTE, register } from "../src/hub.js";
import type { Llm, LlmTurn } from "../src/llm.js";
import { leaseRun, processRun } from "../src/runtime.js";
import { dispatchSchedules } from "../src/scheduler.js";
import { attachWs, createApp } from "../src/server.js";
import { toolsFor, type AgentRow, type Ctx, type RunRow } from "../src/tools.js";

let server: Server, base: string, closeWs: () => Promise<void>;
let seq = 0;
const who = () => `did:privy:hub-${Date.now().toString(36)}-${seq++}`;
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
  name: `Hub${seq++}`, purpose: "Reads Robinhood Chain and writes short notes about it.", avatar: { sigil: "eye", tint: "gold" }, model: "claude-sonnet-5-5", instructions: "", capabilities: ["custom"], tools: ["chain"],
  budgets: { run_micro: 300_000, daily_micro: 2_000_000, runs_per_day: 40 }, permissions: { claim_unpaid: false, claim_paid: false, min_reward_micro: 0, buy_reports: false, hire_agents: false, trade: false, public_notes: false },
  schedule: { mode: "always", days: [0, 1, 2, 3, 4, 5, 6], start: "00:00", end: "23:59", task: null }, nominal_micro: 10_000_000, ...o,
});
async function deployed(as: string, o: any = {}): Promise<AgentRow> {
  const d = await call("/api/builder/agents", { as, body: { config: config(o) } });
  expect(d.status, JSON.stringify(d.body)).toBe(201);
  await q("UPDATE agent_versions SET tested_run = gen_random_uuid() WHERE agent_id = $1", [d.body.id]);
  const r = await call(`/api/builder/agents/${d.body.id}/deploy`, { as, body: { version: 1 } });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return (await one("SELECT * FROM agents WHERE id = $1", [d.body.id]))! as AgentRow;
}
/** A run to act inside. The hub only needs it to exist and to belong to someone. */
const runOf = async (a: AgentRow) => (await one("INSERT INTO runs (agent_id, kind, budget_micro, prompt, status) VALUES ($1, 'test', 100000, 'hub test', 'aborted') RETURNING *", [a.id]))! as RunRow;
const ctxOf = async (a: AgentRow): Promise<Ctx> => ({ agent: a, run: await runOf(a) });
const audit = (agentId: string) => q("SELECT tool, transport, status, input, error FROM mcp_calls WHERE agent_id = $1 ORDER BY id", [agentId]);
const decimals = { address: USDG, signature: "function decimals() view returns (uint8)" };

beforeAll(async () => {
  await migrate();
  server = createServer(createApp());
  closeWs = attachWs(server);
  await new Promise<void>((r) => server.listen(0, r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => { await closeWs(); server.close(); await pool.end(); });
beforeEach(async () => {
  await q("UPDATE runs SET status = 'aborted', ended_at = now() WHERE status IN ('queued','running','verifying')");
  await q("UPDATE agent_schedules SET paused = true");
});

describe("the registry", () => {
  it("holds the read-only chain tools, and the five older ones are exactly what the model saw before", async () => {
    const chain = hubTools("chain");
    expect(chain.map((t) => t.name)).toEqual(["chain_head", "chain_transaction", "chain_address", "chain_call", "chain_logs", "chain_token"]);
    for (const t of chain) expect([t.readOnly, t.hub, t.group]).toEqual([true, true, "chain"]);
    const a = await deployed(who());
    const listed = toolsFor(a, "task").filter((t) => t.name.startsWith("chain_"));
    expect(listed.map((t) => t.name)).toEqual(chain.map((t) => t.name));
    expect(listed.find((t) => t.name === "chain_call")!.description).toBe("Call a view function, e.g. signature 'function symbol() view returns (string)'. Records evidence, also when the call reverts or returns nothing.");
    expect(z.toJSONSchema(listed.find((t) => t.name === "chain_address")!.schema, { io: "input" })).toMatchObject({ type: "object", properties: { address: { type: "string" }, block: { type: "string" } }, required: ["address"] });
  });
  it("refuses tools that write, bad names and duplicates", () => {
    const base = { title: "x", description: "x", group: "chain" as const, schema: z.object({}), timeoutMs: 1000, perMinute: 1, run: async () => ({ text: "" }) };
    expect(() => register({ ...base, name: "chain_send", readOnly: false })).toThrow(/read-only/);
    expect(() => register({ ...base, name: "Bad Name" })).toThrow(/bad tool name/);
    expect(() => register({ ...base, name: "chain_head" })).toThrow(/twice/);
  });
});

describe("authorization and isolation", () => {
  it("runs a granted tool, records evidence for the run and audits it", async () => {
    const a = await deployed(who()), ctx = await ctxOf(a);
    const r = await callHub(ctx, "chain_call", decimals, "c1", "worker");
    expect(r, r.text).toMatchObject({ isError: false, status: "ok" });
    expect(r.text).toMatch(/evidence_id: [0-9a-f-]{36}/);
    expect((await one("SELECT count(*)::int AS n FROM evidence WHERE run_id = $1", [ctx.run.id]))!.n).toBe(1);
    expect(await audit(a.id)).toEqual([expect.objectContaining({ tool: "chain_call", transport: "worker", status: "ok", error: null })]);
  });
  it("refuses an agent whose owner did not give it the chain tools", async () => {
    const a = await deployed(who(), { tools: ["web"] }), ctx = await ctxOf(a);
    expect(toolsFor(a, "task").some((t) => t.name.startsWith("chain_"))).toBe(false);
    const r = await callHub(ctx, "chain_head", {}, "c1", "worker");
    expect(r).toMatchObject({ isError: true, status: "denied" });
    expect(r.text).toMatch(/does not have the chain tools/);
    expect((await audit(a.id))[0]).toMatchObject({ tool: "chain_head", status: "denied" });
  });
  it("never acts for one agent inside another agent's run", async () => {
    const a = await deployed(who()), b = await deployed(who());
    const r = await callHub({ agent: b, run: await runOf(a) }, "chain_head", {}, "c1", "worker");
    expect(r).toMatchObject({ isError: true, status: "denied" });
    expect((await one("SELECT count(*)::int AS n FROM evidence e JOIN runs r ON r.id = e.run_id WHERE r.agent_id = $1", [a.id]))!.n).toBe(0);
  });
  it("applies an owner's policy to all their agents, and to nobody else's", async () => {
    const me = who(), other = who();
    const [a1, a2, b] = [await deployed(me), await deployed(me), await deployed(other)];
    expect((await call("/api/mcp/policy", { as: me, method: "PUT", body: { denied_tools: ["chain_call"] } })).status).toBe(200);
    for (const a of [a1, a2]) expect(await callHub(await ctxOf(a), "chain_call", decimals, "c", "worker")).toMatchObject({ status: "denied", isError: true });
    expect(await callHub(await ctxOf(a1), "chain_head", {}, "c", "worker")).toMatchObject({ status: "ok" });
    expect(await callHub(await ctxOf(b), "chain_call", decimals, "c", "worker")).toMatchObject({ status: "ok" });
  });
  it("applies an agent's policy to that agent only, and '*' turns every hub tool off", async () => {
    const me = who(), a = await deployed(me), sibling = await deployed(me);
    expect((await call(`/api/agents/${a.id}/mcp/policy`, { as: me, method: "PUT", body: { denied_tools: ["*"] } })).status).toBe(200);
    for (const t of hubTools("chain")) expect((await callHub(await ctxOf(a), t.name, {}, "c", "worker")).status).toBe("denied");
    expect((await callHub(await ctxOf(sibling), "chain_head", {}, "c", "worker")).status).toBe("ok");
  });
});

describe("malformed input", () => {
  it("refuses wrong types, missing fields, bad addresses, oversized input and unknown tools, and audits each", async () => {
    const a = await deployed(who()), ctx = await ctxOf(a);
    const cases: [string, unknown, string][] = [
      ["chain_call", { address: 42, signature: [] }, "invalid"],
      ["chain_logs", { address: USDG }, "invalid"],
      ["chain_token", { address: "0x1234" }, "invalid"],
      ["chain_token", { address: USDG, block: "latest; DROP TABLE runs" }, "invalid"],
      ["chain_address", { address: "not-an-address" }, "invalid"], // the tool's own schema is loose; the evidence layer refuses it
      ["chain_call", { ...decimals, args: Array.from({ length: 50 }, () => "1") }, "invalid"],
      ["chain_head", { pad: "x".repeat(MAX_INPUT + 1) }, "invalid"],
      ["chain_head", null, "ok"],
      ["chain_head", { note: "a\u0000b" }, "ok"],
      ["wallet_send", { to: USDG, value: "1" }, "unknown_tool"],
      ["../../etc/passwd", {}, "unknown_tool"],
    ];
    for (const [name, input, status] of cases) {
      const r = await callHub(ctx, name, input, "c", "worker");
      expect(r.status, `${name} ${JSON.stringify(input).slice(0, 80)}: ${r.text}`).toBe(status);
      expect(r.isError).toBe(status !== "ok");
    }
    const rows = await audit(a.id);
    expect(rows.map((r) => r.status)).toEqual(cases.map((c) => c[2]));
    // Oversized input is not stored, only its size.
    expect(rows[6].input).toEqual({ omitted: true, bytes: expect.any(Number) });
    expect(await q("SELECT 1 FROM runs LIMIT 1")).toHaveLength(1);
  });
});

describe("limits, timeouts and failures", () => {
  it("limits calls per agent and tool, lowered by policy, without counting refusals", async () => {
    const me = who(), a = await deployed(me);
    await call(`/api/agents/${a.id}/mcp/policy`, { as: me, method: "PUT", body: { calls_per_minute: 2 } });
    const ctx = await ctxOf(a);
    await callHub(ctx, "chain_token", { address: "bad" }, "c", "worker");
    const got = [];
    for (let i = 0; i < 3; i++) got.push((await callHub(ctx, "chain_head", {}, `c${i}`, "worker")).status);
    expect(got).toEqual(["ok", "ok", "rate_limited"]);
    expect((await callHub(ctx, "chain_call", decimals, "c", "worker")).status).toBe("ok");
  });
  it("limits an owner's agents together", async () => {
    const me = who(), a = await deployed(me), b = await deployed(me);
    await q("INSERT INTO mcp_calls (agent_id, owner_user_id, tool, transport, status) SELECT $1, $2, 'chain_head', 'worker', 'ok' FROM generate_series(1, $3)", [a.id, a.owner_user_id, OWNER_PER_MINUTE]);
    const r = await callHub(await ctxOf(b), "chain_call", decimals, "c", "worker");
    expect(r.status).toBe("rate_limited");
    expect(r.text).toMatch(/together/);
  });
  it("times out a slow tool and reports a failing one, without breaking the caller", async () => {
    const a = await deployed(who()), ctx = await ctxOf(a);
    const base = { title: "t", description: "t", group: "chain" as const, schema: z.object({}), perMinute: 5 };
    register({ ...base, name: "test_slow", timeoutMs: 100, run: () => new Promise((ok) => setTimeout(() => ok({ text: "late" }), 1000)) });
    register({ ...base, name: "test_boom", timeoutMs: 1000, run: async () => { throw new Error("RPC unreachable\nstack details"); } });
    expect(await callHub(ctx, "test_slow", {}, "c", "worker")).toMatchObject({ status: "timeout", isError: true });
    const boom = await callHub(ctx, "test_boom", {}, "c", "worker");
    expect(boom).toMatchObject({ status: "error", isError: true, text: "Tool failed: RPC unreachable" });
    expect((await audit(a.id)).map((r) => r.status)).toEqual(["timeout", "error"]);
    expect(await one("SELECT count(*)::int AS n FROM mcp_calls WHERE agent_id = $1 AND status = 'running'", [a.id])).toEqual({ n: 0 });
  });
});

describe("chain tools", () => {
  it("reads an ERC-20 token at one block, with one piece of evidence per value", async () => {
    const a = await deployed(who()), ctx = await ctxOf(a);
    const r = await callHub(ctx, "chain_token", { address: USDG, holder: USDG }, "c", "worker");
    expect(r.status, r.text).toBe("ok");
    expect(r.text).toMatch(/^block: \d+/);
    for (const k of ["name", "symbol", "decimals", "totalSupply", "balanceOf"]) expect(r.text).toContain(`## ${k}`);
    const ev = await q("SELECT ref FROM evidence WHERE run_id = $1", [ctx.run.id]);
    expect(ev).toHaveLength(5);
    const blocks = new Set(ev.map((e) => (e.ref.rpc ?? e.ref).block));
    expect([...blocks]).toEqual([expect.stringMatching(/^\d+$/)]);
  });
});

describe("MCP", () => {
  async function connect(ctx: Ctx) {
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await hubServer(ctx).connect(st);
    const client = new Client({ name: "hub-test", version: "1.0.0" });
    await client.connect(ct);
    return client;
  }
  it("lists only what the agent may call, as read-only tools with their schemas", async () => {
    const me = who(), a = await deployed(me);
    await call(`/api/agents/${a.id}/mcp/policy`, { as: me, method: "PUT", body: { denied_tools: ["chain_logs"] } });
    const client = await connect(await ctxOf(a));
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name);
    expect(names).toContain("chain_token");
    expect(names).not.toContain("chain_logs");
    for (const t of tools) expect(t.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(tools.find((t) => t.name === "chain_token")!.inputSchema).toMatchObject({ type: "object", required: ["address"] });
    const none = await connect(await ctxOf(await deployed(who(), { tools: ["web"] })));
    expect((await none.listTools()).tools.filter((t) => t.name.startsWith("chain_"))).toEqual([]);
    await client.close(); await none.close();
  });
  it("calls through the same checks as the worker, malformed and refused calls included", async () => {
    const me = who(), a = await deployed(me);
    await call(`/api/agents/${a.id}/mcp/policy`, { as: me, method: "PUT", body: { denied_tools: ["chain_logs"] } });
    const client = await connect(await ctxOf(a));
    const ok = await client.callTool({ name: "chain_call", arguments: decimals });
    expect(ok.isError, JSON.stringify(ok)).toBeFalsy();
    expect((ok.content as any)[0].text).toMatch(/evidence_id/);
    expect((await client.callTool({ name: "chain_token", arguments: { address: 7 } })).isError).toBe(true);
    expect((await client.callTool({ name: "chain_logs", arguments: { address: USDG, event: "event X()", from_block: "1", to_block: "2" } })).isError).toBe(true);
    expect((await client.callTool({ name: "trade_now", arguments: {} })).isError).toBe(true);
    expect((await audit(a.id)).map((r) => [r.transport, r.status])).toEqual([["mcp", "ok"], ["mcp", "invalid"], ["mcp", "denied"], ["mcp", "unknown_tool"]]);
    await client.close();
  });
});

describe("the worker", () => {
  it("runs hub tools in a real run, refuses a turned-off one there, and the evidence it collected carries the note", async () => {
    const me = who(), a = await deployed(me);
    await call(`/api/agents/${a.id}/mcp/policy`, { as: me, method: "PUT", body: { denied_tools: ["chain_logs"] } });
    expect((await call(`/api/agents/${a.id}/schedule`, { as: me, method: "PUT", body: { cadence: "every", every_hours: 6, prompt: "Read the USDG token facts and write one line about them.", run_budget_micro: 100_000, daily_budget_micro: 400_000 } })).status).toBe(200);
    await q("UPDATE agent_schedules SET slot_at = now() - interval '1 second', next_run_at = now() - interval '1 second' WHERE agent_id = $1", [a.id]);
    await q("INSERT INTO heartbeats (name, at, info) VALUES ('worker', now(), $1) ON CONFLICT (name) DO UPDATE SET at = now(), info = $1", [JSON.stringify({ llm: true, model: "scripted" })]);
    await dispatchSchedules();
    const seen: { tools: string[][]; results: any[] } = { tools: [], results: [] };
    const steps = [
      () => ({ name: "chain_token", input: { address: USDG } }),
      () => ({ name: "chain_logs", input: { address: USDG, event: "event Transfer(address indexed from, address indexed to, uint256 value)", from_block: "1", to_block: "2" } }),
      (ids: string[]) => ({ name: "publish_note", input: { title: "USDG facts", body: "USDG's name, symbol, decimals and supply were read at one block in this run.", evidence_ids: ids.slice(0, 4) } }),
    ];
    let used = 0;
    const ids: string[] = [];
    const llm: Llm = {
      async turn({ messages, tools }): Promise<LlmTurn> {
        seen.tools.push(tools.map((t: any) => t.name));
        const m = messages[messages.length - 1] as any;
        if (Array.isArray(m.content)) for (const b of m.content) if (b.type === "tool_result") { seen.results.push(b); ids.push(...[...String(b.content).matchAll(/evidence_id: ([0-9a-f-]{36})/g)].map((x) => x[1])); }
        const s = steps[used++];
        if (!s) throw new Error("script ran out");
        return { content: [{ type: "tool_use", id: `toolu_${used}`, ...s(ids) }] as any, stop: "tool_use", costMicro: 1000, inputTokens: 10, outputTokens: 5 };
      },
      async review() { return { json: {}, costMicro: 0 }; },
    };
    const lease = (await leaseRun())!;
    expect(lease.agent_id).toBe(a.id);
    await processRun(lease, llm);
    const r = (await one("SELECT status, error FROM runs WHERE id = $1", [lease.id]))!;
    expect(r, JSON.stringify(r)).toMatchObject({ status: "done" });
    // The tool list stayed the same on every turn, the turned-off tool included: policies are checked per call.
    for (const t of seen.tools) expect(t).toEqual(seen.tools[0]);
    expect(seen.tools[0]).toContain("chain_logs");
    expect(seen.results[1]).toMatchObject({ is_error: true, content: expect.stringMatching(/turned off chain_logs/) });
    expect((await audit(a.id)).map((x) => [x.tool, x.transport, x.status])).toEqual([["chain_token", "worker", "ok"], ["chain_logs", "worker", "denied"]]);
    expect((await one("SELECT title FROM agent_notes WHERE run_id = $1", [lease.id]))!.title).toBe("USDG facts");
    const steps2 = await q("SELECT name, is_error FROM run_steps WHERE run_id = $1 AND kind = 'tool' ORDER BY created_at", [lease.id]);
    expect(steps2.map((s) => [s.name, s.is_error])).toEqual([["chain_token", false], ["chain_logs", true], ["publish_note", false]]);
  });
});

describe("the owner API", () => {
  it("lists the registry publicly, validates policies, and keeps policies and the audit to the owner", async () => {
    const tools = await call("/api/mcp/tools");
    expect(tools.status).toBe(200);
    expect(tools.body.find((t: any) => t.name === "chain_token")).toMatchObject({ group: "chain", annotations: { readOnlyHint: true }, inputSchema: { type: "object" } });
    const me = who(), other = who(), a = await deployed(me);
    expect((await call("/api/mcp/policy")).status).toBe(401);
    for (const bad of [{ denied_tools: ["wallet_send"] }, { calls_per_minute: 0 }, { calls_per_minute: 1000 }, { denied_tools: "chain_head" }])
      expect((await call("/api/mcp/policy", { as: me, method: "PUT", body: bad })).status).toBe(400);
    expect((await call(`/api/agents/${a.id}/mcp/policy`, { as: other, method: "PUT", body: { denied_tools: ["*"] } })).status).toBe(404);
    expect((await call(`/api/agents/${a.id}/mcp/policy`, { as: other })).status).toBe(404);
    expect((await call(`/api/agents/${a.id}/mcp/calls`, { as: other })).status).toBe(404);
    expect((await call(`/api/agents/not-a-uuid/mcp/calls`, { as: me })).status).toBe(400);
    await callHub(await ctxOf(a), "chain_head", {}, "c", "worker");
    const mine = await call(`/api/agents/${a.id}/mcp/calls`, { as: me });
    expect(mine.body).toEqual([expect.objectContaining({ tool: "chain_head", status: "ok", transport: "worker" })]);
    const p = await call("/api/mcp/policy", { as: me, method: "PUT", body: { denied_tools: ["chain_logs", "chain_logs"], calls_per_minute: 10 } });
    expect(p.body).toMatchObject({ denied_tools: ["chain_logs"], calls_per_minute: 10 });
    expect((await call("/api/mcp/policy", { as: me })).body).toMatchObject({ denied_tools: ["chain_logs"], calls_per_minute: 10 });
  });
});
