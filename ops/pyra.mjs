/** node ops/pyra.mjs start | stop | restart [api|worker] | status | logs [api|worker|supervisor] [lines] */
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { cleanEnv, PIPE, PORT, ROOT } from "./config.mjs";

const ask = (m, ms = 60_000) => new Promise((ok, no) => {
  const c = connect(PIPE); let b = "";
  c.setEncoding("utf8"); c.setTimeout(ms, () => { c.destroy(); no(new Error("the supervisor did not answer")); });
  c.on("connect", () => c.write(JSON.stringify(m) + "\n"));
  c.on("data", (d) => { b += d; });
  c.on("end", () => { try { ok(JSON.parse(b)); } catch { no(new Error("the supervisor did not answer")); } });
  c.on("error", (e) => (["ENOENT", "ECONNREFUSED"].includes(e.code) ? ok(null) : no(e)));
});
const busy = (port) => new Promise((r) => { const c = connect(port, "127.0.0.1"); c.setTimeout(2000, () => { c.destroy(); r(false); }); c.on("connect", () => { c.destroy(); r(true); }); c.on("error", () => r(false)); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const show = (s) => {
  console.log(`supervisor  running   pid ${s.pid}, since ${s.since}`);
  for (const x of s.services) console.log(`${x.name.padEnd(11)} ${x.state.padEnd(9)} ${x.pid ? `pid ${x.pid}, up ${x.up_s}s` : x.next_s !== undefined ? `starts again in ${x.next_s}s` : "not running"}, ${x.restarts} restart${x.restarts === 1 ? "" : "s"}${x.last ? `, last ended ${x.last.at} (${x.last.error ?? (x.last.signal ? `signal ${x.last.signal}` : `code ${x.last.code}`)})` : ""}`);
  console.log(`logs        ${s.logs}`);
};

const [cmd = "status", arg, n] = process.argv.slice(2);
try {
  if (cmd === "start") {
    const now = await ask({ cmd: "status" });
    if (now) { console.log("Already running."); show(now); }
    else if (await busy(PORT)) { console.error(`Port ${PORT} is used by something this supervisor did not start, so nothing was started. Stop that first.`); process.exitCode = 1; }
    else {
      spawn(process.execPath, [fileURLToPath(new URL("./supervisor.mjs", import.meta.url))], { cwd: ROOT, env: cleanEnv(), detached: true, windowsHide: true, stdio: "ignore" }).unref();
      let s = null;
      for (let i = 0; i < 90; i++) { await sleep(500); s = await ask({ cmd: "status" }).catch(() => null); if (s?.services.every((x) => x.state === "up" || x.state === "waiting")) break; }
      if (!s) { console.error("The supervisor did not start. See logs/supervisor.log."); process.exitCode = 1; } else { show(s); if (!s.services.every((x) => x.state === "up")) process.exitCode = 1; }
    }
  } else if (cmd === "stop") {
    const r = await ask({ cmd: "stop" });
    console.log(r ? `Stopped. ${Object.entries(r.clean).map(([k, v]) => `${k} ${v ? "cleanly" : "had to be ended"}`).join(", ")}.` : "Not running.");
  } else if (cmd === "restart") {
    const r = await ask({ cmd: "restart", service: arg });
    if (!r) { console.log("Not running."); process.exitCode = 1; } else if (!r.ok) { console.error(r.error); process.exitCode = 1; } else { for (let i = 0; i < 60; i++) { await sleep(500); const s = await ask({ cmd: "status" }); if (s.services.every((x) => x.state === "up")) { show(s); break; } if (i === 59) { show(s); process.exitCode = 1; } } }
  } else if (cmd === "status") {
    const s = await ask({ cmd: "status" });
    if (s) { show(s); if (!s.services.every((x) => x.state === "up")) process.exitCode = 1; } else { console.log("Not running."); process.exitCode = 1; }
  } else if (cmd === "logs") {
    const name = ["api", "worker", "supervisor"].includes(arg) ? arg : "supervisor", f = join(ROOT, "logs", `${name}.log`);
    console.log(existsSync(f) ? readFileSync(f, "utf8").trimEnd().split("\n").slice(-(Number(n) || 40)).join("\n") : "Nothing logged yet.");
  } else { console.error("start | stop | restart [api|worker] | status | logs [api|worker|supervisor] [lines]"); process.exitCode = 1; }
} catch (e) { console.error(e.message); process.exitCode = 1; }
