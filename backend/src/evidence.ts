import { createHash } from "node:crypto";
import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import https from "node:https";
import { createRequire } from "node:module";
import { BlockList, isIP } from "node:net";
import { Worker } from "node:worker_threads";
import { BaseError, ContractFunctionRevertedError, ContractFunctionZeroDataError, formatEther, getAddress, isAddress, isHash, parseAbiItem, toFunctionSelector, type AbiEvent, type AbiFunction, type Hex } from "viem";
import { z } from "zod";
import { erc20Abi, poolManagerAbi } from "./abi.js";
import { network, UNIV4, USDG } from "./config.js";
import { poolId, poolState, publicClient, quote, spotFromSqrt } from "./chain.js";
import { one } from "./db.js";

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const MAX_CONTENT = 120_000;

export const json = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x), 1);

// ------------------------------------------------------------------ safe HTTP

const blocked = new BlockList();
for (const [net, bits] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4]] as const) blocked.addSubnet(net, bits, "ipv4");
for (const [net, bits] of [["::", 96], ["fc00::", 7], ["fe80::", 10], ["ff00::", 8], ["fec0::", 10], ["64:ff9b::", 96], ["64:ff9b:1::", 48], ["100::", 64], ["2001::", 32], ["2001:db8::", 32], ["2002::", 16]] as const) blocked.addSubnet(net, bits, "ipv6");

export function isBlockedIp(ip: string): boolean {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (mapped) return blocked.check(mapped[1], "ipv4");
  if (/^::ffff:/i.test(ip)) return true;
  return blocked.check(ip, isIP(ip) === 6 ? "ipv6" : "ipv4");
}

/** Resolution is checked at connect time, so a DNS answer cannot change between check and use. */
export const guardedLookup = (host: string, opts: any, cb: any) =>
  dnsLookup(host, { ...opts, all: true }, (err, addrs) => {
    if (err) return cb(err);
    const list = addrs as unknown as LookupAddress[];
    if (!list.length || list.some((a) => isBlockedIp(a.address))) return cb(new Error("address is not public"));
    if (opts.all) cb(null, list);
    else cb(null, list[0].address, list[0].family);
  });

export const safeGet = (url: string, redirects = 3) => safeRequest(url, { redirects });
/**
 * One https request to a public address. A write (POST) is sent once and never follows a redirect, because a
 * redirected write would land somewhere nobody approved.
 */
export async function safeRequest(url: string, o: { method?: "GET" | "POST"; body?: string; redirects?: number } = {}): Promise<{ url: string; type: string; body: string; status: number }> {
  const method = o.method ?? "GET", redirects = o.redirects ?? 3;
  const u = new URL(url);
  if (u.protocol !== "https:" || u.username || u.password || (u.port && u.port !== "443")) throw new Error("only plain https URLs are allowed");
  const bare = u.hostname.replace(/^\[|\]$/g, "");
  if (isIP(bare) && isBlockedIp(bare)) throw new Error("address is not public");
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { "user-agent": "evidence-fetcher/1.0", accept: method === "GET" ? "text/html,text/plain,application/json;q=0.9,*/*;q=0.5" : "application/json" };
    if (o.body !== undefined) Object.assign(headers, { "content-type": "application/json", "content-length": String(Buffer.byteLength(o.body)) });
    const req = https.request(u, { method, lookup: guardedLookup, timeout: 12_000, headers }, (res) => {
      const code = res.statusCode ?? 0;
      if (code >= 300 && code < 400 && res.headers.location) {
        res.resume();
        if (method !== "GET") return reject(new Error(`HTTP ${code}, a redirect that a write does not follow`));
        if (redirects <= 0) return reject(new Error("too many redirects"));
        return resolve(safeRequest(new URL(res.headers.location, u).toString(), { redirects: redirects - 1 }));
      }
      if (method === "GET" ? code !== 200 : code < 200 || code >= 300) { res.resume(); return reject(new Error(`HTTP ${code}`)); }
      const type = String(res.headers["content-type"] ?? "");
      if (code !== 204 && !/text\/|json|xml|javascript/.test(type)) { res.resume(); return reject(new Error(`unsupported content type ${type || "unknown"}`)); }
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("data", (c: Buffer) => { size += c.length; if (size > 2_000_000) req.destroy(new Error("response is larger than 2 MB")); else chunks.push(c); });
      res.on("end", () => resolve({ url: u.toString(), type, body: Buffer.concat(chunks).toString("utf8"), status: code }));
      res.on("error", reject);
    });
    req.end(o.body);
    req.on("timeout", () => req.destroy(new Error("timed out")));
    req.on("error", reject);
    setTimeout(() => req.destroy(new Error("timed out")), 25_000).unref();
  });
}

const ENT: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", mdash: "-", ndash: "-", rsquo: "'", lsquo: "'", ldquo: '"', rdquo: '"' };
const RAW = new Set(["script", "style", "noscript", "svg", "template"]);
const BLOCK = new Set(["p", "div", "li", "tr", "h1", "h2", "h3", "h4", "h5", "h6", "section", "article", "br", "pre", "table"]);
/** One pass. A page is untrusted, so nothing here may take longer than its length: patterns that look back for a match let a small page stop the server. */
export function htmlToText(html: string): string {
  const out: string[] = [], lower = html.toLowerCase(), name = /<\/?([a-z][a-z0-9]*)/y;
  let i = 0;
  while (i < html.length) {
    const lt = html.indexOf("<", i);
    if (lt < 0) { out.push(html.slice(i)); break; }
    out.push(html.slice(i, lt));
    if (html.startsWith("<!--", lt)) {
      const e = html.indexOf("-->", lt + 4);
      out.push(" ");
      if (e < 0) break;
      i = e + 3;
      continue;
    }
    name.lastIndex = lt;
    const t = name.exec(lower)?.[1];
    const declared = lower[lt + 1] === "!" || lower[lt + 1] === "?";
    if (!t && !declared) { out.push("<"); i = lt + 1; continue; }
    let gt = html.indexOf(">", lt);
    if (gt < 0) break;
    if (t && RAW.has(t) && lower[lt + 1] !== "/") {
      const close = lower.indexOf(`</${t}`, gt);
      if (close < 0) break;
      gt = html.indexOf(">", close);
      if (gt < 0) break;
      out.push(" ");
    } else out.push(t && BLOCK.has(t) ? "\n" : " ");
    i = gt + 1;
  }
  return out.join("")
    .replace(/&#(\d{1,7});/g, (_m, d) => { const n = Number(d); return n < 0x110000 ? String.fromCodePoint(n) : " "; })
    .replace(/&([a-z]{2,8});/gi, (m, n) => ENT[n.toLowerCase()] ?? m)
    .replace(/[ \t\r\f]+/g, " ")
    .replace(/\n\s*\n+/g, "\n")
    .trim();
}

// -------------------------------------------------------------- replayable RPC

const addr = z.string().refine((s) => isAddress(s, { strict: false }), "not an address").transform((s) => getAddress(s.toLowerCase()));
const blk = z.string().regex(/^\d+$/);
/** "symbol() view returns (string)" and "Transfer(address indexed from, ...)" mean what they say: the keyword is optional. */
const prefixed = (word: "function" | "event") => z.string().max(300).transform((s) => (new RegExp(`^\\s*${word}\\s`).test(s) ? s.trim() : `${word} ${s.trim()}`));

export const RpcRef = z.discriminatedUnion("method", [
  z.object({ method: z.literal("tx"), hash: z.string().refine((s) => isHash(s), "not a transaction hash") }),
  z.object({ method: z.literal("address"), address: addr, block: blk.optional() }),
  z.object({ method: z.literal("call"), address: addr, signature: prefixed("function"), args: z.array(z.union([z.string(), z.number(), z.boolean()])).max(8).default([]), block: blk.optional() }),
  z.object({ method: z.literal("logs"), address: addr, event: prefixed("event"), from_block: blk, to_block: blk }),
  z.object({ method: z.literal("pool"), block: blk.optional() }),
  z.object({ method: z.literal("pool_swaps"), from_block: blk, to_block: blk }),
  z.object({ method: z.literal("block"), block: blk }),
]);
export type RpcRef = z.infer<typeof RpcRef>;

async function pin(ref: RpcRef): Promise<RpcRef> {
  if ((ref.method === "address" || ref.method === "call" || ref.method === "pool") && !ref.block) {
    return { ...ref, block: String((await publicClient.getBlockNumber()) - 2n) };
  }
  return ref;
}

function range(a: string, b: string) {
  const f = BigInt(a), t = BigInt(b);
  if (t < f || t - f > 20_000n) throw new Error("block range must be 0 to 20000 blocks");
  return [f, t] as const;
}

/** Same ref, same output. Verification replays this and compares hashes. */
export async function rpcRead(ref: RpcRef): Promise<string> {
  switch (ref.method) {
    case "tx": {
      const hash = ref.hash as Hex;
      const [t, r] = await Promise.all([publicClient.getTransaction({ hash }), publicClient.getTransactionReceipt({ hash })]);
      return json({ chainId: network.chain.id, hash, from: t.from, to: t.to, valueEth: formatEther(t.value), input: t.input.length > 2000 ? t.input.slice(0, 2000) + "..." : t.input, status: r.status, block: r.blockNumber, gasUsed: r.gasUsed, logs: r.logs.slice(0, 40).map((l) => ({ address: l.address, topics: l.topics, data: l.data.slice(0, 600) })) });
    }
    case "address": {
      const block = BigInt(ref.block!);
      const [bal, nonce, code, usdg] = await Promise.all([
        publicClient.getBalance({ address: ref.address, blockNumber: block }),
        publicClient.getTransactionCount({ address: ref.address, blockNumber: block }),
        publicClient.getCode({ address: ref.address, blockNumber: block }),
        publicClient.readContract({ address: USDG, abi: erc20Abi, functionName: "balanceOf", args: [ref.address], blockNumber: block }),
      ]);
      return json({ chainId: network.chain.id, address: ref.address, block: ref.block, eth: formatEther(bal), usdg: Number(usdg) / 1e6, nonce, isContract: !!code && code !== "0x", codeBytes: code ? (code.length - 2) / 2 : 0, selectors: code ? selectors(code) : [] });
    }
    case "call": {
      const fn = parseAbiItem(ref.signature) as AbiFunction;
      if (fn.type !== "function" || !["view", "pure"].includes(fn.stateMutability)) throw new Error("signature must be a view function, for example: function symbol() view returns (string)");
      const head = { chainId: network.chain.id, address: ref.address, block: ref.block, signature: ref.signature, args: ref.args };
      try {
        const result = await publicClient.readContract({ address: ref.address, abi: [fn], functionName: fn.name, args: ref.args as any, blockNumber: BigInt(ref.block!) });
        return json({ ...head, result });
      } catch (e) {
        const outcome = callOutcome(e);
        if (!outcome) throw e;
        return json({ ...head, ...outcome });
      }
    }
    case "logs": {
      const [f, t] = range(ref.from_block, ref.to_block);
      const ev = parseAbiItem(ref.event) as AbiEvent;
      if (ev.type !== "event") throw new Error("event must look like: event Transfer(address indexed from, address indexed to, uint256 value)");
      const logs = await publicClient.getLogs({ address: ref.address, event: ev, fromBlock: f, toBlock: t });
      return json({ chainId: network.chain.id, address: ref.address, event: ref.event, from: ref.from_block, to: ref.to_block, total: logs.length, shown: logs.slice(0, 100).map((l: any) => ({ block: l.blockNumber, tx: l.transactionHash, args: l.args })) });
    }
    case "pool": {
      const s = await poolState(BigInt(ref.block!));
      return json({ chainId: network.chain.id, pool: poolId, pair: "ETH/USDG 0.30% Uniswap v4", block: ref.block, usdgPerEth: s.usdgPerEth, tick: s.tick, liquidity: s.liquidity, note: "Spot price of one shallow testnet pool. Not a market price for ETH." });
    }
    case "block": {
      const b = await publicClient.getBlock({ blockNumber: BigInt(ref.block) });
      return json({ chainId: network.chain.id, block: ref.block, hash: b.hash, parentHash: b.parentHash, timestamp: b.timestamp, time: new Date(Number(b.timestamp) * 1000).toISOString() });
    }
    case "pool_swaps": {
      const [f, t] = range(ref.from_block, ref.to_block);
      const logs = await publicClient.getLogs({ address: UNIV4.poolManager, event: poolManagerAbi[0], args: { id: poolId }, fromBlock: f, toBlock: t });
      return json({ chainId: network.chain.id, pool: poolId, from: ref.from_block, to: ref.to_block, total: logs.length, swaps: logs.slice(-80).map((l) => ({ block: l.blockNumber, tx: l.transactionHash, ethDelta: formatEther(l.args.amount0!), usdgDelta: Number(l.args.amount1!) / 1e6, usdgPerEth: spotFromSqrt(l.args.sqrtPriceX96!) })) });
    }
  }
}

/**
 * A view call that reverts, or returns nothing, at a pinned block does so every time: that is a fact about the contract and
 * worth citing. Only what the chain itself returned is kept, never the node's wording, so a replay on another node matches.
 * Anything else (timeouts, a node that is down) is not a fact about the contract and still fails the read.
 */
export function callOutcome(e: unknown): { outcome: "reverted"; reason: string | null; error: string | null; errorArgs: unknown[] | null; selector: string | null } | { outcome: "returned no data" } | null {
  if (!(e instanceof BaseError)) return null;
  const reverted = e.walk((x) => x instanceof ContractFunctionRevertedError) as ContractFunctionRevertedError | null;
  if (reverted) {
    // viem fills `reason` with the node's message when the revert carried no data, so it is read from the decoded data only.
    const d = reverted.data, builtIn = d?.errorName === "Error" || d?.errorName === "Panic";
    const reason = d?.errorName === "Error" ? String(d.args?.[0] ?? "") : d?.errorName === "Panic" ? `panic ${String(d.args?.[0] ?? "")}` : null;
    return { outcome: "reverted", reason, error: d && !builtIn ? d.errorName : null, errorArgs: d && !builtIn && d.args ? [...d.args] : null, selector: d ? null : (reverted.signature ?? null) };
  }
  if (e.walk((x) => x instanceof ContractFunctionZeroDataError)) return { outcome: "returned no data" };
  return null;
}

function selectors(code: string): string[] {
  const known = ["transfer(address,uint256)", "approve(address,uint256)", "owner()", "upgradeTo(address)", "upgradeToAndCall(address,bytes)", "mint(address,uint256)", "pause()", "withdraw(uint256)", "transferOwnership(address)"];
  return known.filter((k) => code.includes(toFunctionSelector(`function ${k}`).slice(2)));
}

// ------------------------------------------------------------------ compiler

const SOLC_WORKER = `
const { parentPort, workerData } = require("node:worker_threads");
const solc = require(workerData.solc);
const input = { language: "Solidity", sources: { "Input.sol": { content: workerData.source } }, settings: { optimizer: { enabled: true, runs: 200 }, outputSelection: { "*": { "*": ["abi", "evm.deployedBytecode.object", "evm.methodIdentifiers"] } } } };
const out = JSON.parse(solc.compile(JSON.stringify(input)));
parentPort.postMessage({ version: solc.version(), errors: (out.errors || []).map(e => ({ severity: e.severity, message: e.formattedMessage.slice(0, 800) })), contracts: Object.entries((out.contracts || {})["Input.sol"] || {}).map(([name, c]) => ({ name, deployedBytes: c.evm.deployedBytecode.object.length / 2, functions: Object.keys(c.evm.methodIdentifiers) })) });
`;
const solcPath = createRequire(import.meta.url).resolve("solc");

/** Each compiler may take half a gigabyte, so two run at once and a few wait. More are turned away. */
let compiling = 0;
const queue: (() => void)[] = [];
export async function compileSolidity(source: string): Promise<unknown> {
  if (compiling >= 2) {
    if (queue.length >= 6) throw new Error("the compiler is busy, try again in a minute");
    await new Promise<void>((go) => queue.push(go));
  }
  compiling++;
  try { return await compileNow(source); } finally { compiling--; queue.shift()?.(); }
}
function compileNow(source: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const w = new Worker(SOLC_WORKER, { eval: true, workerData: { source, solc: solcPath }, resourceLimits: { maxOldGenerationSizeMb: 512 } });
    const t = setTimeout(() => { void w.terminate(); reject(new Error("compiler timed out after 45s")); }, 45_000);
    w.once("message", (m) => { clearTimeout(t); resolve(m); void w.terminate(); });
    w.once("error", (e) => { clearTimeout(t); reject(e); });
  });
}

// ------------------------------------------------------------------- GitHub

/** owner/name, where neither part is "." or "..", so a name can never walk to another api.github.com path. */
export const REPO = /^(?!\.\.?\/)[\w.-]+\/(?!\.\.?$)[\w.-]+$/;
export const GITHUB_VIEWS = ["repo", "commits", "issues", "issue"] as const;
type GithubView = (typeof GITHUB_VIEWS)[number];

const line = (s: unknown) => String(s ?? "").split("\n")[0].slice(0, 300);
const issue = (i: any) => ({ number: i.number, kind: i.pull_request ? "pull_request" : "issue", title: i.title, state: i.state, author: i.user?.login ?? null, labels: (i.labels ?? []).map((l: any) => l.name), comments: i.comments, created_at: i.created_at, updated_at: i.updated_at, closed_at: i.closed_at });

/** Keeps only the facts an agent cites, so GitHub evidence stays small and quotable. */
export function githubView(view: GithubView, body: any): unknown {
  switch (view) {
    case "repo": return { repo: body.full_name, description: body.description, default_branch: body.default_branch, visibility: body.visibility, archived: body.archived, fork: body.fork, license: body.license?.spdx_id ?? null, stars: body.stargazers_count, forks: body.forks_count, open_issues: body.open_issues_count, pushed_at: body.pushed_at, url: body.html_url };
    case "commits": return (body as any[]).map((c) => ({ sha: c.sha, author: c.commit?.author?.name ?? null, login: c.author?.login ?? null, date: c.commit?.author?.date ?? null, message: line(c.commit?.message) }));
    case "issues": return (body as any[]).map(issue);
    case "issue": return { ...issue(body), body: String(body.body ?? "").slice(0, 6000), merged_at: body.pull_request?.merged_at ?? null, url: body.html_url };
  }
}

function githubUrl(ref: { repo: string; view: GithubView; ref?: string; path?: string; state?: string; number?: number; limit?: number }) {
  const api = `https://api.github.com/repos/${ref.repo}`, n = ref.limit ?? 10;
  switch (ref.view) {
    case "repo": return api;
    case "commits": return `${api}/commits?per_page=${n}${ref.ref ? `&sha=${encodeURIComponent(ref.ref)}` : ""}${ref.path ? `&path=${encodeURIComponent(ref.path)}` : ""}`;
    case "issues": return `${api}/issues?state=${ref.state ?? "open"}&sort=updated&per_page=${n}`;
    case "issue": if (!ref.number) throw new Error("give an issue number"); return `${api}/issues/${ref.number}`;
  }
}

// ------------------------------------------------------------------- collect

export const EvidenceRef = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("url"), url: z.string().url().max(2000) }),
  z.object({ kind: z.literal("rpc"), rpc: RpcRef }),
  z.object({
    kind: z.literal("source"), repo: z.string().regex(REPO, "owner/name of a public GitHub repository").optional(), path: z.string().max(400).optional(), ref: z.string().max(100).optional(), contract: addr.optional(),
    // GitHub facts other than a file: what the hub's GitHub tools read. Absent means a file or folder, as before.
    view: z.enum(GITHUB_VIEWS).optional(), state: z.enum(["open", "closed", "all"]).optional(), number: z.number().int().min(1).max(100_000_000).optional(), limit: z.number().int().min(1).max(30).optional(),
  }),
  z.object({ kind: z.literal("compile"), source: z.string().min(20).max(80_000) }),
  z.object({ kind: z.literal("market"), side: z.enum(["buy", "sell"]), amount: z.string().regex(/^\d{1,30}$/) }),
  z.object({ kind: z.literal("api"), method: z.enum(["GET", "POST"]), url: z.string().url().max(2000), body: z.string().max(8000).optional() }),
]);
export type EvidenceRef = z.infer<typeof EvidenceRef>;

/** Input this server refuses to fetch is the caller's mistake, not something observed, so it is not recorded. */
const REFUSED = /only plain https|address is not public|give either contract|give an issue number|bad path|invalid url/i;
/** Failures of the network rather than of the source. Worth one more try. */
export const TRANSIENT = /ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|socket hang up|timed out|HTTP 5\d\d|HTTP 429/i;

/**
 * A fetch this server made and that failed is a record like any other page it fetched: what was asked, when, and the error.
 * It lets work say "the source could not be retrieved" with something to cite. It proves only that failure, never a page's content.
 */
async function gather(ref: EvidenceRef, keepFailures: boolean): Promise<{ ref: object; content: string }> {
  try {
    try {
      return await gatherNow(ref);
    } catch (e) {
      // A network blip is not a finding. A read is tried once more; a write is never sent twice.
      const write = ref.kind === "api" && ref.method === "POST";
      if (write || !TRANSIENT.test(String((e as Error)?.message))) throw e;
      await new Promise((ok) => setTimeout(ok, 1500));
      return await gatherNow(ref);
    }
  } catch (e) {
    const message = String((e as Error)?.message ?? "unknown error").split("\n")[0].slice(0, 300);
    if (!keepFailures || (ref.kind !== "url" && ref.kind !== "source" && ref.kind !== "api") || REFUSED.test(message)) throw e;
    const { kind: _k, ...asked } = ref;
    return { ref: { ...asked, failed: true }, content: json({ ...asked, fetched: false, error: message, at: new Date().toISOString() }) };
  }
}

async function gatherNow(ref: EvidenceRef): Promise<{ ref: object; content: string }> {
  switch (ref.kind) {
    case "url": {
      const r = await safeGet(ref.url);
      return { ref: { url: ref.url, finalUrl: r.url }, content: /html/.test(r.type) ? htmlToText(r.body) : r.body };
    }
    case "rpc": {
      const pinned = await pin(ref.rpc);
      return { ref: pinned, content: await rpcRead(pinned) };
    }
    case "source": {
      if (ref.contract) {
        const r = await safeGet(`${network.chain.blockExplorers.default.url}/api/v2/smart-contracts/${ref.contract}`);
        const j = JSON.parse(r.body) as any;
        if (!j.is_verified) return { ref: { contract: ref.contract }, content: json({ contract: ref.contract, verified: false, note: "Source is not verified on the explorer. Only bytecode is available." }) };
        const files = [{ file_path: j.file_path ?? "Main.sol", source_code: j.source_code }, ...(j.additional_sources ?? [])];
        return { ref: { contract: ref.contract }, content: `contract ${j.name}, compiler ${j.compiler_version}, proxy ${j.proxy_type ?? "none"}\n` + files.map((f: any) => `// FILE ${f.file_path}\n${f.source_code}`).join("\n\n") };
      }
      if (!ref.repo) throw new Error("give either contract, or repo and path");
      if (ref.view) return { ref, content: json(githubView(ref.view, JSON.parse((await safeGet(githubUrl({ ...ref, repo: ref.repo, view: ref.view }))).body))) };
      const path = (ref.path ?? "").split("/").map(encodeURIComponent).join("/");
      if (path.includes("..")) throw new Error("bad path");
      if (!ref.path || ref.path.endsWith("/")) {
        const r = await safeGet(`https://api.github.com/repos/${ref.repo}/contents/${path}${ref.ref ? `?ref=${encodeURIComponent(ref.ref)}` : ""}`);
        return { ref, content: json((JSON.parse(r.body) as any[]).map((f) => ({ path: f.path, type: f.type, size: f.size }))) };
      }
      const r = await safeGet(`https://raw.githubusercontent.com/${ref.repo}/${encodeURIComponent(ref.ref ?? "HEAD")}/${path}`);
      return { ref, content: r.body };
    }
    case "compile":
      return { ref: { sourceSha256: sha256(ref.source), source: ref.source }, content: json(await compileSolidity(ref.source)) };
    case "api": {
      const r = await safeRequest(ref.url, { method: ref.method, body: ref.body });
      let body = r.body;
      try { body = json(JSON.parse(r.body)); } catch { /* not JSON: kept as it came */ }
      return { ref: { method: ref.method, url: ref.url, finalUrl: r.url, status: r.status, ...(ref.body ? { bodySha256: sha256(ref.body) } : {}) }, content: `HTTP ${r.status} ${r.type}\n${body}` };
    }
    case "market": {
      const [out, block, s] = await Promise.all([quote(ref.side, BigInt(ref.amount)), publicClient.getBlockNumber(), poolState()]);
      return { ref: { side: ref.side, amount: ref.amount }, content: json({ side: ref.side, amountIn: ref.amount, amountOut: out, block, spotUsdgPerEth: s.usdgPerEth, units: ref.side === "buy" ? "in: micro USDG, out: wei" : "in: wei, out: micro USDG" }) };
    }
  }
}

/** `keepFailures` records a failed fetch instead of throwing. The public API leaves it off and still answers 422. */
export async function collect(runId: string, ref: EvidenceRef, opts: { keepFailures?: boolean } = {}): Promise<{ id: string; content: string; truncated: boolean }> {
  const g = await gather(ref, opts.keepFailures ?? false);
  const truncated = g.content.length > MAX_CONTENT;
  const content = (truncated ? g.content.slice(0, MAX_CONTENT) : g.content).replaceAll("\u0000", "");
  const row = (await one<{ id: string }>(
    "INSERT INTO evidence (run_id, kind, ref, content, sha256) VALUES ($1, $2, $3, $4, $5) RETURNING id",
    [runId, ref.kind, json(g.ref), content, sha256(content)],
  ))!;
  return { id: row.id, content, truncated };
}

export const hashOf = sha256;
