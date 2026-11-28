/**
 * Keeps PYRA's API and worker running on one Windows PC. No dependencies, no windows, no system changes.
 * It never starts, stops or touches PostgreSQL, the web server or anything it did not start itself.
 */
import { spawn } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync } from "node:fs";
import { connect, createServer } from "node:net";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

/** Whether anything is listening on a control socket. A refused or missing one is not. */
const answers = (path) => new Promise((r) => { const c = connect(path, () => { c.destroy(); r(true); }); c.on("error", () => r(false)); });

const DEFAULTS = {
  backoffMin: 1_000, backoffMax: 30_000, // pause before a restart, doubling while it keeps failing
  stableAfter: 60_000,                   // up this long counts as recovered
  hangAfter: 60_000,                     // silent this long counts as stuck
  stopGrace: 15_000,                     // time to stop cleanly before it is ended
  watchEvery: 5_000, checkEvery: 30_000, checkFails: 4, checkWarmup: 120_000, orderWait: 20_000,
  logBytes: 10_000_000, logFiles: 5,
};

/** One growing file, rotated by size. Failing to log never stops a service. */
export class Log {
  constructor(dir, name, o) { this.file = join(dir, `${name}.log`); this.o = o; try { mkdirSync(dir, { recursive: true }); this.size = statSync(this.file).size; } catch { this.size = 0; } }
  line(text) {
    const s = `${new Date().toISOString()} ${text}\n`;
    try {
      if (this.size + s.length > this.o.logBytes) this.rotate();
      appendFileSync(this.file, s);
      this.size += Buffer.byteLength(s);
    } catch { /* a full disk or a locked file */ }
  }
  rotate() {
    for (let i = this.o.logFiles - 1; i >= 1; i--) try { renameSync(i === 1 ? this.file : `${this.file}.${i - 1}`, `${this.file}.${i}`); } catch { /* not there yet */ }
    try { this.size = statSync(this.file).size; } catch { this.size = 0; }
  }
}

export class Supervisor {
  constructor({ services, pipe, logDir, opts = {} }) {
    this.o = { ...DEFAULTS, ...opts };
    this.pipe = pipe; this.logDir = logDir; this.closing = null; this.since = Date.now();
    this.log = new Log(logDir, "supervisor", this.o);
    this.s = new Map(services.map((def) => [def.name, { def, log: new Log(logDir, def.name, this.o), child: null, state: "stopped", want: false, pid: null, startedAt: 0, beat: 0, quick: 0, restarts: 0, bad: 0, last: null, timer: null }]));
  }
  say(t) { this.log.line(t); }
  endedWell() { try { const l = readFileSync(this.log.file, "utf8").trimEnd().split("\n").filter((x) => !/not started:/.test(x)).at(-1) ?? ""; return !l || /supervisor stopped,/.test(l); } catch { return true; } }

  /**
   * The pipe is both the control channel and the proof that only one supervisor runs. Windows frees it when the process ends, however it ends.
   * A Unix socket file outlives a killed process, so there a taken path counts only if something still answers on it.
   */
  async start() {
    this.server = createServer((c) => {
      let buf = "";
      c.setEncoding("utf8"); c.on("error", () => {});
      c.setTimeout(60_000, () => c.destroy());
      c.on("data", async (d) => {
        buf += d;
        if (buf.length > 4096) return c.destroy();
        const i = buf.indexOf("\n");
        if (i < 0) return;
        let r; try { r = await this.command(JSON.parse(buf.slice(0, i))); } catch (e) { r = { ok: false, error: e.message }; }
        c.end(JSON.stringify(r) + "\n");
        if (r.bye) this.after?.();
      });
    });
    const listen = () => new Promise((ok, no) => { this.server.once("error", no); this.server.listen(this.pipe, ok); });
    try { await listen(); } catch (e) {
      if (e.code !== "EADDRINUSE") throw e;
      if (process.platform === "win32" || (await answers(this.pipe))) throw new Error("a supervisor is already running");
      unlinkSync(this.pipe);
      await listen();
    }
    this.server.on("error", (e) => this.say(`control channel: ${e.message}`));
    // Nothing can be written by a process that is ended from outside, so the next one says it.
    if (!this.endedWell()) this.say("the previous supervisor was ended from outside, and its services with it");
    this.say(`supervisor ${process.pid} started`);
    this.watch = setInterval(() => this.look(), this.o.watchEvery);
    this.checks = setInterval(() => void this.health(), this.o.checkEvery);
    let first = true;
    for (const x of this.s.values()) {
      x.want = true;
      if (!first) await this.settled([...this.s.values()][0]);
      if (x.want && !this.closing) this.spawn(x);
      first = false;
    }
  }
  /** The worker starts once the API is ready, so migrations run once and in order. A slow API does not hold it back for ever. */
  async settled(x) { for (const end = Date.now() + this.o.orderWait; Date.now() < end && x.state !== "up" && !this.closing;) await new Promise((r) => setTimeout(r, 100)); }

  spawn(x) {
    clearTimeout(x.timer);
    if (x.child) return;
    const { def } = x;
    let child;
    try { child = spawn(def.command, def.args, { cwd: def.cwd, env: { ...(def.env ?? process.env), PYRA_LOG_FILE: x.log.file }, stdio: ["ignore", "pipe", "pipe", "ipc"], windowsHide: true }); }
    catch (e) { this.say(`${def.name} could not be started: ${e.message}`); return this.retry(x); }
    Object.assign(x, { child, pid: child.pid ?? null, state: "starting", startedAt: Date.now(), beat: Date.now(), bad: 0 });
    this.say(`${def.name} started, pid ${child.pid}`);
    for (const stream of [child.stdout, child.stderr]) {
      let rest = "";
      stream.setEncoding("utf8"); stream.on("error", () => {});
      stream.on("data", (d) => { const l = (rest + d).split(/\r?\n/); rest = l.pop().slice(-8000); for (const t of l) if (t) x.log.line(t); });
      stream.on("end", () => { if (rest) x.log.line(rest); });
    }
    child.on("message", (m) => { if (m?.beat) x.beat = Date.now(); if (m?.ready) { x.state = "up"; this.say(`${def.name} is ready`); } if (m?.waiting && x.state === "starting") { x.state = "waiting"; this.say(`${def.name} is waiting for another one to stop`); } });
    let done = false;
    const gone = (code, signal, err) => {
      if (done) return; done = true;
      const ran = Date.now() - x.startedAt;
      x.child = null; x.pid = null; x.last = { at: new Date().toISOString(), code, signal: signal ?? null, ran_ms: ran, ...(err ? { error: err } : {}) };
      this.say(`${def.name} ended, ${err ?? (signal ? `signal ${signal}` : `code ${code}`)}, after ${Math.round(ran / 1000)}s`);
      x.ended?.();
      if (!x.want || this.closing) { x.state = "stopped"; return; }
      x.quick = ran >= this.o.stableAfter ? 0 : x.quick + 1;
      this.retry(x);
    };
    child.on("error", (e) => { if (!child.pid) gone(null, null, e.message); });
    child.on("exit", (c, s) => gone(c, s));
  }
  retry(x) {
    const wait = Math.min(this.o.backoffMax, this.o.backoffMin * 2 ** Math.min(10, Math.max(0, x.quick - 1)));
    x.state = "backoff"; x.restarts++; x.nextAt = Date.now() + wait;
    this.say(`${x.def.name} restarts in ${wait / 1000}s`);
    clearTimeout(x.timer);
    x.timer = setTimeout(() => { if (x.want && !this.closing) this.spawn(x); }, wait);
  }
  look() {
    for (const x of this.s.values()) if (x.child && x.state !== "stopping" && Date.now() - x.beat > this.o.hangAfter) {
      this.say(`${x.def.name} has been silent for ${Math.round((Date.now() - x.beat) / 1000)}s, ending it`);
      x.beat = Date.now(); x.child.kill("SIGKILL");
    }
  }
  /** Alive is not the same as working. A check that fails several times in a row restarts the service. */
  async health() {
    for (const x of this.s.values()) {
      if (!x.def.check || x.state !== "up" || Date.now() - x.startedAt < this.o.checkWarmup) { x.bad = 0; continue; }
      const child = x.child, why = await x.def.check().catch((e) => e.message);
      if (x.child !== child) continue;
      x.bad = why ? x.bad + 1 : 0;
      if (why) this.say(`${x.def.name} check failed ${x.bad} of ${this.o.checkFails}: ${why}`);
      if (x.bad >= this.o.checkFails) { x.bad = 0; this.say(`${x.def.name} is not working, restarting it`); await this.halt(x); if (x.want && !this.closing) this.spawn(x); }
    }
  }
  /** Asks first, then ends it. */
  halt(x) { return (x.halting ??= this.end(x).finally(() => { x.halting = null; })); }
  async end(x) {
    clearTimeout(x.timer);
    if (!x.child) { x.state = "stopped"; return true; }
    const child = x.child, want = x.want;
    x.state = "stopping"; x.want = false;
    const ended = new Promise((r) => { x.ended = r; });
    try { child.send("shutdown", () => {}); } catch { /* no channel any more */ }
    let clean = true;
    const t = setTimeout(() => { clean = false; this.say(`${x.def.name} did not stop in ${this.o.stopGrace / 1000}s, ending it`); child.kill("SIGKILL"); }, this.o.stopGrace);
    await ended;
    clearTimeout(t); x.ended = null; x.want = want;
    return clean;
  }
  async shutdown(why) {
    return (this.closing ??= (async () => {
      this.say(`supervisor stopping: ${why}`);
      clearInterval(this.watch); clearInterval(this.checks);
      const clean = {};
      // The worker first, so nothing is started that the API would have to show.
      for (const x of [...this.s.values()].reverse()) { x.want = false; clean[x.def.name] = await this.halt(x); }
      this.say(`supervisor stopped, ${JSON.stringify(clean)}`);
      return clean;
    })());
  }
  status() {
    return { ok: true, pid: process.pid, since: new Date(this.since).toISOString(), logs: this.logDir, services: [...this.s.values()].map((x) => ({ name: x.def.name, state: x.state, pid: x.pid, up_s: x.child ? Math.round((Date.now() - x.startedAt) / 1000) : 0, restarts: x.restarts, last: x.last, ...(x.state === "backoff" ? { next_s: Math.max(0, Math.round((x.nextAt - Date.now()) / 1000)) } : {}) })) };
  }
  async command(m) {
    if (m?.cmd === "status") return this.status();
    if (m?.cmd === "stop") { const clean = await this.shutdown("asked"); return { ok: true, clean, bye: true }; }
    if (m?.cmd === "restart") {
      if (this.closing) return { ok: false, error: "stopping" };
      const list = m.service ? [this.s.get(m.service)] : [...this.s.values()];
      if (list.some((x) => !x)) return { ok: false, error: "no such service" };
      const clean = {};
      for (const x of list) { x.want = true; clean[x.def.name] = await this.halt(x); x.quick = 0; if (!this.closing) this.spawn(x); }
      return { ok: true, clean, services: this.status().services };
    }
    return { ok: false, error: "unknown command" };
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const cfg = await import(process.argv[2] ? pathToFileURL(process.argv[2]).href : "./config.mjs");
  const sup = new Supervisor(cfg.default);
  const bye = async (why, code = 0) => { await sup.shutdown(why); process.exit(code); };
  sup.after = () => setTimeout(() => process.exit(0), 100);
  for (const s of ["SIGINT", "SIGTERM", "SIGHUP", "SIGBREAK"]) process.on(s, () => void bye(s));
  process.on("uncaughtException", (e) => { sup.say(`supervisor error: ${e.stack}`); void bye("its own error", 1); });
  process.on("unhandledRejection", (e) => { sup.say(`supervisor error: ${e?.stack ?? e}`); void bye("its own error", 1); });
  try { await sup.start(); } catch (e) { sup.say(`supervisor ${process.pid} not started: ${e.message}`); process.exit(2); }
}
