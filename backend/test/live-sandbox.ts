/**
 * Live check of the provider's sandbox, run by hand only: `npx tsx test/live-sandbox.ts`. Never part of a suite.
 * Two model calls at most, with a hard spending stop. Reads ANTHROPIC_API_KEY from backend/.env and never prints it.
 * Checks what the runtime relies on: the tool version is accepted, the blocks have the shape recordServerTools reads,
 * the container id comes back and can be reused, and the cost is computed the way the meter computes it.
 */
import { readFileSync } from "node:fs";
import Anthropic from "@anthropic-ai/sdk";
import { COMPUTE_MICRO, computeUsed, PRICES } from "../src/llm.js";

const MODEL = "claude-sonnet-5-5", STOP_MICRO = 60_000, CAP_MICRO = 100_000;
const line = readFileSync(new URL("../.env", import.meta.url), "utf8").split(/\r?\n/).find((l) => l.startsWith("ANTHROPIC_API_KEY="));
const apiKey = line?.slice("ANTHROPIC_API_KEY=".length).trim().replace(/^["']|["']$/g, "");
if (!apiKey) throw new Error("no ANTHROPIC_API_KEY in backend/.env");
const client = new Anthropic({ apiKey, maxRetries: 0 });
const tools = [{ type: "code_execution_20260120", name: "code_execution" }] as any;
const price = (u: any, content: any[]) => { const p = PRICES[MODEL]; return Math.ceil(u.input_tokens * p[0] + u.output_tokens * p[1] + (u.cache_read_input_tokens ?? 0) * p[2] + (u.cache_creation_input_tokens ?? 0) * p[3] + computeUsed(content) * COMPUTE_MICRO); };
const check = (ok: boolean, what: string) => { console.log(`${ok ? "PASS" : "FAIL"} ${what}`); if (!ok) process.exitCode = 1; };

let spent = 0;
const turn = async (messages: any[], container?: string) => {
  const r = await client.beta.messages.create({ model: MODEL, max_tokens: 2000, system: "You are a careful analyst. Use the sandbox for any arithmetic. Be brief.", tools, messages, thinking: { type: "adaptive" }, output_config: { effort: "low" }, ...(container ? { container } : {}) } as any);
  const c = price(r.usage, r.content as any[]);
  spent += c;
  console.log(`call: stop=${r.stop_reason} in=${r.usage.input_tokens} out=${r.usage.output_tokens} sandbox=${computeUsed(r.content as any[])} cost=$${(c / 1e6).toFixed(4)} total=$${(spent / 1e6).toFixed(4)}`);
  return r as any;
};

const ask = "Write the numbers 1 to 4 to a file named nums.txt, then print their sum with Python.";
const r1 = await turn([{ role: "user", content: ask }]);
const blocks = r1.content.map((b: any) => b.type);
console.log("blocks:", blocks.join(", "));
const use = r1.content.find((b: any) => b.type === "server_tool_use");
const res = r1.content.find((b: any) => /code_execution_tool_result$/.test(b.type));
check(!!use && !!res, "the sandbox ran: a server_tool_use and its result came back");
check(res?.tool_use_id === use?.id, "the result names the call it answers (tool_use_id), which is how the runtime pairs them");
const out = r1.content.filter((b: any) => /code_execution_tool_result$/.test(b.type)).map((b: any) => b.content);
check(out.some((o: any) => typeof o?.stdout === "string" && typeof o?.return_code === "number"), "a result carries stdout and return_code, the fields recorded as evidence");
check(out.some((o: any) => /\b10\b/.test(o?.stdout ?? "")), "the sandbox printed 10");
check(typeof use?.input?.command === "string" || typeof use?.input?.code === "string" || !!use?.input, "the call's input is readable for the evidence record");
check(typeof r1.container?.id === "string", "a container id came back for reuse");
console.log("sample result keys:", JSON.stringify(Object.keys(out[0] ?? {})), "first call input keys:", JSON.stringify(Object.keys(use?.input ?? {})));

if (spent + 40_000 > STOP_MICRO) console.log(`SKIP second call: $${(spent / 1e6).toFixed(4)} spent, the stop is $${(STOP_MICRO / 1e6).toFixed(2)}`);
else if (r1.container?.id) {
  const r2 = await turn([{ role: "user", content: ask }, { role: "assistant", content: r1.content }, { role: "user", content: "Read nums.txt back from the sandbox and print how many lines it has." }], r1.container.id);
  const o2 = r2.content.filter((b: any) => /code_execution_tool_result$/.test(b.type)).map((b: any) => b.content);
  check(o2.some((o: any) => /\b4\b/.test(o?.stdout ?? "")), "the reused container still had the file from the first call");
  check(r2.container?.id === r1.container.id, "the same container answered");
}
check(spent <= CAP_MICRO, `total spend $${(spent / 1e6).toFixed(4)} is within the $0.10 cap (sandbox time charged at PYRA's flat rate, an upper bound)`);
