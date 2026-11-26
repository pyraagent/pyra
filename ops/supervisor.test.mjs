/** Real processes, small fake services, no database. `npm run test:ops` in backend. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { cleanEnv } from "./config.mjs";
import { Log, Supervisor } from "./supervisor.mjs";

const dir = mkdtempSync(join(tmpdir(), "pyra-ops-")), sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let n = 0;
const until = async (what, fn, ms = 15_000) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(25)) { const r = await fn(); if (r) return r; } throw new Error(`timed out: ${what}`); };
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const svc = (name, code, extra = {}) => { const f = join(dir, `${name}-${++n}.mjs`); writeFileSync(f, code); return { name, command: process.execPath, args: [f], cwd: dir, env: process.env, ...extra }; };
const GOOD = `setInterval(()=>process.connected&&process.send({beat:1}),50);process.send({ready:true});process.on("message",m=>{if(m==="shutdown"){console.log("bye");process.exit(0)}});process.on("disconnect",()=>process.exit(0));console.log("hello from",process.pid);`;
const FAST = { backoffMin: 60, backoffMax: 400, stableAfter: 700, hangAfter: 900, stopGrace: 900, watchEvery: 100, checkEvery: 80, checkFails: 3, checkWarmup: 0, orderWait: 2000 };
const pipe = () => (process.platform === "win32" ? `\\\\.\\pipe\\pyra-test-${process.pid}-${++n}` : join(dir, `s${++n}`));
const make = async (services, opts = {}) => { const s = new Supervisor({ services, pipe: pipe(), logDir: join(dir, `logs${++n}`), opts: { ...FAST, ...opts } }); await s.start(); return s; };
const st = (s, name) => s.status().services.find((x) => x.name === name);
const up = (s, name) => until(`${name} up`, () => st(s, name).state === "up");
const talk = (p, text) => new Promise((ok) => { const c = connect(p); let b = ""; c.on("connect", () => c.write(text)); c.on("data", (d) => { b += d; }); c.on("close", () => ok(b)); c.on("error", () => ok(null)); });

test("restarts a service that is killed, and leaves the other one alone", async () => {
  const s = await make([svc("api", GOOD), svc("worker", GOOD)]);
  await up(s, "api"); await up(s, "worker");
  const a = st(s, "api").pid, w = st(s, "worker").pid;
  process.kill(w, "SIGKILL");
  await until("a new worker", () => st(s, "worker").pid && st(s, "worker").pid !== w && st(s, "worker").state === "up");
  assert.equal(st(s, "api").pid, a);
  assert.equal(st(s, "worker").restarts, 1);
  assert.equal(alive(w), false);
  await s.shutdown("test"); s.server.close();
});

test("waits longer after each quick failure, and forgives after a stable run", async () => {
  const s = await make([svc("api", `setTimeout(()=>process.exit(3),20)`)]);
  await until("four failures", () => st(s, "api").restarts >= 4);
  assert.equal(st(s, "api").last.code, 3);
  const waits = readFileSync(join(s.logDir, "supervisor.log"), "utf8").match(/restarts in ([\d.]+)s/g).map((x) => Number(/[\d.]+/.exec(x)[0]));
  assert.deepEqual(waits.slice(0, 4), [0.06, 0.12, 0.24, 0.4]);
  await s.shutdown("test"); s.server.close();
  const t = await make([svc("api", `process.send({ready:true});setInterval(()=>process.send({beat:1}),50);setTimeout(()=>process.exit(1),1000)`)]);
  await until("two ends", () => st(t, "api").restarts >= 2);
  assert.ok(!/restarts in 0.12s/.test(readFileSync(join(t.logDir, "supervisor.log"), "utf8")));
  await t.shutdown("test"); t.server.close();
});

test("ends a service that is stuck and starts it again", async () => {
  const flag = join(dir, `stuck${++n}`).replaceAll("\\", "/");
  const s = await make([svc("worker", `import{existsSync,writeFileSync}from"node:fs";${GOOD}if(!existsSync("${flag}")){writeFileSync("${flag}","1");setTimeout(()=>{for(;;);},200)}`)]);
  await up(s, "worker");
  const p = st(s, "worker").pid;
  await until("replaced", () => st(s, "worker").pid && st(s, "worker").pid !== p && st(s, "worker").state === "up");
  assert.match(readFileSync(join(s.logDir, "supervisor.log"), "utf8"), /silent for/);
  await s.shutdown("test"); s.server.close();
});

test("restarts a service whose check keeps failing, and not one that fails once", async () => {
  let fails = 1;
  const s = await make([svc("api", GOOD, { check: async () => (fails-- > 0 ? "no answer" : null) })]);
  await up(s, "api"); const p = st(s, "api").pid;
  await sleep(700);
  assert.equal(st(s, "api").pid, p);
  fails = 3;
  await until("replaced", () => st(s, "api").pid && st(s, "api").pid !== p);
  assert.match(readFileSync(join(s.logDir, "api.log"), "utf8"), /bye/);
  await s.shutdown("test"); s.server.close();
});

test("stops cleanly, ends what will not stop, and starts nothing afterwards", async () => {
  const s = await make([svc("api", GOOD), svc("worker", `process.send({ready:true});setInterval(()=>process.send({beat:1}),50);process.on("message",()=>{});process.on("disconnect",()=>{})`)]);
  await up(s, "worker");
  const pids = s.status().services.map((x) => x.pid);
  assert.deepEqual(await s.shutdown("test"), { api: true, worker: false });
  await sleep(600);
  assert.deepEqual(pids.map(alive), [false, false]);
  assert.deepEqual(s.status().services.map((x) => x.state), ["stopped", "stopped"]);
  s.server.close();
});

test("a stop during a restart wins", async () => {
  const s = await make([svc("api", GOOD)]);
  await up(s, "api");
  const r = s.command({ cmd: "restart" }), r2 = s.command({ cmd: "restart", service: "api" });
  await s.shutdown("test"); await Promise.all([r, r2]); await sleep(400);
  assert.equal(st(s, "api").state, "stopped"); assert.equal(st(s, "api").pid, null);
  s.server.close();
});

test("starts the second service after the first is ready, or after a while", async () => {
  const slow = await make([svc("api", `setTimeout(()=>{${GOOD}},500)`), svc("worker", GOOD)]);
  await up(slow, "worker");
  const l = readFileSync(join(slow.logDir, "supervisor.log"), "utf8");
  assert.ok(l.indexOf("api is ready") < l.indexOf("worker started"));
  await slow.shutdown("test"); slow.server.close();
});

test("only one supervisor runs, and one that is killed leaves nothing behind", async () => {
  const p = pipe(), logs = join(dir, `logs${++n}`), cfg = join(dir, `cfg${n}.mjs`), api = svc("api", GOOD), worker = svc("worker", GOOD);
  writeFileSync(cfg, `export default ${JSON.stringify({ pipe: p, logDir: logs, services: [{ ...api, env: undefined }, { ...worker, env: undefined }], opts: FAST })}`);
  const file = fileURLToPath(new URL("./supervisor.mjs", import.meta.url)), run = () => spawn(process.execPath, [file, cfg], { stdio: "ignore", windowsHide: true });
  const one = run();
  const get = async () => { const t = await talk(p, '{"cmd":"status"}\n'); return t ? JSON.parse(t) : null; };
  const s = await until("running", async () => { const x = await get(); return x?.services.every((y) => y.state === "up") && x; });
  const two = run();
  assert.equal(await new Promise((r) => two.on("exit", r)), 2, "the second one leaves");
  assert.equal((await get()).pid, one.pid);
  assert.deepEqual((await get()).services.map((x) => x.pid), s.services.map((x) => x.pid), "and disturbed nothing");
  one.kill("SIGKILL");
  await until("services to notice", () => s.services.every((x) => !alive(x.pid)));
  assert.equal(await get(), null, "the pipe is free");
  const three = run();
  const again = await until("running again", async () => { const x = await get(); return x?.services.every((y) => y.state === "up") && x; });
  assert.equal((readFileSync(join(logs, "supervisor.log"), "utf8").match(/ended from outside/g) ?? []).length, 1);
  const t = JSON.parse(await talk(p, '{"cmd":"stop"}\n'));
  assert.deepEqual(t.clean, { api: true, worker: true });
  await until("gone", () => !alive(three.pid) && again.services.every((x) => !alive(x.pid)));
});

test("junk on the control channel changes nothing", async () => {
  const s = await make([svc("api", GOOD)]);
  await up(s, "api"); const p = st(s, "api").pid;
  for (const x of ["nonsense\n", "{}\n", '{"cmd":"run","command":"calc"}\n', '{"cmd":"restart","service":"postgres"}\n', "null\n", "x".repeat(9000)]) await talk(s.pipe, x);
  assert.equal(st(s, "api").pid, p); assert.equal(st(s, "api").state, "up");
  await s.shutdown("test"); s.server.close();
});

test("keeps dated logs, rotates them, and keeps running when it cannot write", async () => {
  const d = join(dir, `rot${++n}`), log = new Log(d, "api", { logBytes: 300, logFiles: 3 });
  for (let i = 0; i < 40; i++) log.line(`line ${i}`);
  assert.deepEqual(readdirSync(d).sort(), ["api.log", "api.log.1", "api.log.2"]);
  assert.match(readFileSync(join(d, "api.log"), "utf8").trim().split("\n").at(-1), /^\d{4}-\d\d-\d\dT[\d:.]+Z line 39$/);
  writeFileSync(join(dir, "notadir"), ""); new Log(join(dir, "notadir", "x"), "api", { logBytes: 10, logFiles: 2 }).line("lost");
  const s = await make([svc("api", `${GOOD}console.error("to stderr");process.stdout.write("no newline");`)]);
  await up(s, "api"); await sleep(100); await s.shutdown("test");
  const t = readFileSync(join(s.logDir, "api.log"), "utf8");
  assert.ok(/Z hello from \d+/.test(t) && /Z to stderr/.test(t) && /no newline/.test(t));
  s.server.close();
});

test("takes settings from backend/.env only", () => {
  const e = cleanEnv({ PATH: "x", TRADING_ENABLED: "true", trading_enabled: "true", AI_BILLING_TREASURY: "0x1", ANTHROPIC_BASE_URL: "http://elsewhere", DATABASE_URL: "postgres://elsewhere", OPERATOR_PRIVATE_KEY: "k", NODE_OPTIONS: "--inspect", PORT: "1", SystemRoot: "C:\\Windows" });
  assert.deepEqual(e, { PATH: "x", SystemRoot: "C:\\Windows" });
});

test("a command that does not exist is retried and said plainly", async () => {
  const s = await make([{ name: "api", command: join(dir, "missing.exe"), args: [], cwd: dir, env: process.env }]);
  await until("tried twice", () => st(s, "api").restarts >= 2);
  assert.match(st(s, "api").last.error, /ENOENT/);
  await s.shutdown("test"); s.server.close();
  assert.ok(existsSync(join(s.logDir, "supervisor.log")));
});
