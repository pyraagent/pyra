import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AiCap, capped, worstOf } from "../src/aicap.js";
import { PRICES, RetryableLlmError } from "../src/llm.js";
import { describe, expect, it } from "vitest";
import { agentIdToBytes32, bytes32ToAgentId } from "../src/indexer.js";
import { BaseError, ContractFunctionExecutionError, ContractFunctionRevertedError, ContractFunctionZeroDataError, encodeErrorResult, HttpRequestError, parseAbi } from "viem";
import { callOutcome, compileSolidity, EvidenceRef, htmlToText, isBlockedIp, RpcRef, safeGet } from "../src/evidence.js";
import { canon, excerpt } from "../src/verify.js";
import { computeScore } from "../src/score.js";
import { spotFromSqrt } from "../src/chain.js";

describe("outbound fetches", () => {
  it("blocks private, loopback, link-local and mapped addresses", () => {
    for (const ip of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "::1", "fd00::1", "fe80::1", "::ffff:127.0.0.1", "::ffff:7f00:1", "224.0.0.1"]) expect(isBlockedIp(ip), ip).toBe(true);
    for (const ip of ["1.1.1.1", "8.8.8.8", "2606:4700:4700::1111"]) expect(isBlockedIp(ip), ip).toBe(false);
  });
  it("refuses unsafe URLs", async () => {
    for (const u of ["http://example.com", "https://127.0.0.1", "https://[::1]/", "https://user:pw@example.com", "https://example.com:8443", "file:///etc/passwd", "https://localhost/"]) await expect(safeGet(u), u).rejects.toThrow();
  });
  it("turns HTML into readable text", () => {
    expect(htmlToText("<script>x()</script><h1>A &amp; B</h1><p>one<br>two</p>")).toBe("A & B\none\ntwo");
  });
});

describe("evidence references", () => {
  it("rejects malformed chain reads", () => {
    expect(RpcRef.safeParse({ method: "tx", hash: "0x1" }).success).toBe(false);
    expect(RpcRef.safeParse({ method: "eth_sendTransaction" }).success).toBe(false);
    expect(EvidenceRef.safeParse({ kind: "source", repo: "a/../../b" }).success).toBe(false);
  });
  it("accepts a signature written without its keyword, and leaves one written with it alone", () => {
    const at = "0x0000000000000000000000000000000000000001";
    expect((RpcRef.parse({ method: "call", address: at, signature: "symbol() view returns (string)" }) as any).signature).toBe("function symbol() view returns (string)");
    expect((RpcRef.parse({ method: "call", address: at, signature: " function symbol() view returns (string)" }) as any).signature).toBe("function symbol() view returns (string)");
    expect((RpcRef.parse({ method: "logs", address: at, event: "Transfer(address indexed from, address indexed to, uint256 value)", from_block: "1", to_block: "2" }) as any).event).toBe("event Transfer(address indexed from, address indexed to, uint256 value)");
    expect(RpcRef.safeParse({ method: "block", block: "latest" }).success).toBe(false);
  });
  it("keeps what the chain said when a view call fails, and nothing a node may word differently", () => {
    const abi = parseAbi(["function owner() view returns (address)", "error NotAllowed(uint256 code)"]);
    const wrap = (cause: BaseError) => new ContractFunctionExecutionError(cause, { abi, functionName: "owner", args: [], contractAddress: "0x0000000000000000000000000000000000000001" });
    expect(callOutcome(wrap(new ContractFunctionRevertedError({ abi, functionName: "owner", message: "execution reverted" })))).toEqual({ outcome: "reverted", reason: null, error: null, errorArgs: null, selector: null });
    const custom = encodeErrorResult({ abi, errorName: "NotAllowed", args: [7n] });
    expect(callOutcome(wrap(new ContractFunctionRevertedError({ abi, functionName: "owner", data: custom, message: "execution reverted: custom error" })))).toEqual({ outcome: "reverted", reason: null, error: "NotAllowed", errorArgs: [7n], selector: null });
    const plain = encodeErrorResult({ abi: parseAbi(["error Error(string)"]), errorName: "Error", args: ["not allowed"] });
    expect(callOutcome(wrap(new ContractFunctionRevertedError({ abi, functionName: "owner", data: plain })))).toMatchObject({ outcome: "reverted", reason: "not allowed", error: null });
    expect(callOutcome(wrap(new ContractFunctionZeroDataError({ functionName: "owner" })))).toEqual({ outcome: "returned no data" });
    expect(callOutcome(wrap(new HttpRequestError({ url: "https://rpc.invalid", status: 503 })))).toBeNull();
    expect(callOutcome(new Error("timed out"))).toBeNull();
  });
});

describe("matching quotes against evidence", () => {
  it("keeps letter case in text and ignores it in hex", () => {
    expect(canon('"result":  "Pyra"')).not.toBe(canon('"result": "PYRA"'));
    expect(canon("to 0x6E2A35a7AD683cF634D91492D73bb7FF774c6919")).toBe(canon("to 0x6e2a35a7ad683cf634d91492d73bb7ff774c6919"));
    expect(canon("“quoted” ‘x’ a‒b")).toBe("\"quoted\" 'x' a-b");
  });
  it("shows the reviewer the opening of a long record as well as the part around the quote", () => {
    const content = JSON.stringify({ hash: "0xabc", from: "0xAb8D3528dac48aad8c3f11512c52f9b836be0cd0", to: "0x6E2A35a7AD683cF634D91492D73bb7FF774c6919", input: "0x" + "ab".repeat(1500), status: "success" }, null, 1);
    const shown = excerpt(content, '"status": "success"');
    expect(shown).toContain('"to": "0x6e2a35a7ad683cf634d91492d73bb7ff774c6919"');
    expect(shown).toContain('"status": "success"');
    expect(shown).toContain("[...]");
    expect(excerpt('{"a": 1}')).toBe('{"a": 1}');
  });
  it("compiles real Solidity and reports real errors", async () => {
    const ok = (await compileSolidity("// SPDX-License-Identifier: MIT\npragma solidity ^0.8.0; contract A { function f() external pure returns (uint) { return 1; } }")) as any;
    expect(ok.contracts[0]).toMatchObject({ name: "A", functions: ["f()"] });
    const bad = (await compileSolidity("pragma solidity ^0.8.0; contract A { function f() { } }")) as any;
    expect(bad.errors.some((e: any) => e.severity === "error")).toBe(true);
  });
});

describe("scoring", () => {
  const job = (client: string, score = 90, reward_micro = 0) => ({ client, score, reward_micro });
  it("is zero with no work", () => { expect(computeScore({ counted: [], passes: 0, attempts: 0, netMicro: null, principalMicro: 0 }).score).toBe(0); });
  it("caps what one client can contribute", () => {
    const three = computeScore({ counted: [1, 2, 3].map(() => job("a")), passes: 3, attempts: 3, netMicro: 0, principalMicro: 1e7 });
    const thirty = computeScore({ counted: Array.from({ length: 30 }, () => job("a")), passes: 3, attempts: 3, netMicro: 0, principalMicro: 1e7 });
    expect(thirty.performance).toBe(three.performance);
    expect(thirty.counted).toBe(3);
  });
  it("cannot be bought with a large reward", () => {
    const a = computeScore({ counted: [job("a", 90, 25e6)], passes: 1, attempts: 1, netMicro: 0, principalMicro: 1e7 });
    const b = computeScore({ counted: [job("a", 90, 1e9)], passes: 1, attempts: 1, netMicro: 0, principalMicro: 1e7 });
    expect(a.performance).toBe(b.performance);
  });
  it("gives no economics credit without funded capital", () => { expect(computeScore({ counted: [job("a")], passes: 1, attempts: 1, netMicro: 5e8, principalMicro: 0 }).economics).toBe(0); });
  it("falls when attempts fail", () => {
    const good = computeScore({ counted: [job("a")], passes: 1, attempts: 1, netMicro: 0, principalMicro: 1e7 });
    const bad = computeScore({ counted: [job("a")], passes: 1, attempts: 6, netMicro: 0, principalMicro: 1e7 });
    expect(bad.score).toBeLessThan(good.score);
  });
});

it("round-trips agent ids through bytes32", () => {
  const id = "3f2504e0-4f89-41d3-9a0c-0305e82c3301";
  expect(bytes32ToAgentId(agentIdToBytes32(id))).toBe(id);
  expect(bytes32ToAgentId(`0x${"f".repeat(64)}`)).toBeNull();
});
it("prices the pool in USDG per ETH", () => { expect(spotFromSqrt(2846340986058689581888416n)).toBeCloseTo(1290.7, 0); });

describe("a ceiling on everything the models may cost", () => {
  const file = () => join(mkdtempSync(join(tmpdir(), "pyra-cap-")), "cap.jsonl");
  const answer = (costMicro: number) => ({ content: [], stop: "end_turn", costMicro, inputTokens: 1, outputTokens: 1 }) as any;
  it("bounds a call by its bytes and its whole output allowance", () => {
    const p = PRICES["claude-haiku-5-5"];
    expect(worstOf("claude-haiku-5-5", "x".repeat(1000), 4000)).toBe(Math.ceil((1000 + 3000) * p[3] + 4000 * p[1]));
    expect(worstOf("claude-haiku-5-5", "\u00e9".repeat(10), 0) - worstOf("claude-haiku-5-5", "e".repeat(10), 0), "bytes, not letters").toBeGreaterThan(0);
    expect(() => worstOf("some-new-model", "x", 10)).toThrow("no published price");
  });
  it("never lets spent and running calls together pass it, however many run at once", async () => {
    const cap = new AiCap(file(), 10_000);
    let peak = 0, over = 0, done = 0, refused = 0;
    await Promise.all(Array.from({ length: 60 }, async (_, i) => {
      let id: string;
      try { id = await cap.hold(1500); } catch (e) { expect(e).toBeInstanceOf(RetryableLlmError); refused++; return; }
      peak = Math.max(peak, cap.total()); if (cap.total() > 10_000) over++;
      await new Promise((r) => setTimeout(r, 5 + (i % 7)));
      if (i % 5 === 0) cap.lose(id); else cap.settle(id, 200 + (i % 3) * 100);
      done++;
    }));
    expect(over).toBe(0); expect(peak).toBeLessThanOrEqual(10_000);
    expect(done).toBeGreaterThan(6); expect(refused).toBeGreaterThan(0); expect(done + refused).toBe(60);
  });
  it("remembers across restarts, and counts a call that was cut off at its worst", async () => {
    const f = file(), a = new AiCap(f, 5000);
    a.settle(await a.hold(1000), 300);
    await a.hold(2000);
    const b = new AiCap(f, 5000);
    expect([b.total(), b.held()]).toEqual([2300, 0]);
    await expect(b.hold(2701)).rejects.toThrow("does not leave room");
    b.settle(await b.hold(2700), 10);
    expect(new AiCap(f, 5000).total()).toBe(2310);
  });
  it("calls one model once, without search, inside the allowance, and counts a failure in full", async () => {
    const f = file(), cap = new AiCap(f, 200_000), seen: any[] = [];
    let fail = false;
    const llm = capped({ async turn(r) { seen.push(r); if (fail) throw new RetryableLlmError("overloaded"); return answer(700); }, async review(r) { seen.push(r); return { json: {}, costMicro: 900 }; } }, cap, { turn: "claude-haiku-5-5", review: "claude-sonnet-5-5" });
    await llm.turn({ system: "s", tools: [{ type: "web_search_20260209", name: "web_search" } as any, { name: "chain_head" } as any], messages: [], maxTokens: 16_000 });
    expect([seen[0].maxTokens, seen[0].model, seen[0].tools.map((t: any) => t.name)]).toEqual([4000, "claude-haiku-5-5", ["chain_head"]]);
    await llm.review({ system: "s", prompt: "p", schema: {} });
    expect([seen[1].maxTokens, cap.total()]).toEqual([4000, 1600]);
    fail = true;
    await expect(llm.turn({ system: "s", tools: [], messages: [] })).rejects.toThrow("overloaded");
    expect(cap.total()).toBe(1600 + worstOf("claude-haiku-5-5", "s[][]", 4000));
    await expect(llm.turn({ system: "s", tools: [], messages: [], model: "claude-unknown" })).rejects.toThrow("no published price");
  });
});
