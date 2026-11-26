import { appendFileSync } from "node:fs";

/**
 * Starting, stopping and being watched, the same way for the API and the worker.
 * Windows has no SIGTERM: killing a process ends it on the spot. So the supervisor asks over IPC instead,
 * and a process whose supervisor has gone stops too, or two copies could end up running. Node on Windows also ties
 * children to their parent, so a killed supervisor takes them with it at once. Runs in progress resume from their lease.
 */
const GRACE = 12_000;

export function lifecycle(name: string) {
  let down: (() => Promise<unknown>) | null = null, going = false;
  /** Written straight to the log when there is one: on Windows a line printed just before exit can be lost in the pipe. */
  const file = process.send ? process.env.PYRA_LOG_FILE : undefined;
  const note = (s: string) => {
    const line = `${name} ${process.pid} ${s}`;
    if (!file) return console.log(line);
    try { appendFileSync(file, `${new Date().toISOString()} ${line}\n`); } catch { console.log(line); }
  };
  for (const s of [process.stdout, process.stderr]) s.on("error", () => {});
  const stop = async (why: string, code = 0) => {
    if (going) return;
    going = true;
    note(`stopping: ${why}`);
    const hard = setTimeout(() => { note("did not stop in time"); process.exit(code || 1); }, GRACE);
    try { await down?.(); } catch (e) { console.error(`[${name}] while stopping:`, (e as Error).message); }
    clearTimeout(hard);
    process.exit(code);
  };
  note("starting");
  process.on("exit", (code) => note(`ended with code ${code}`));
  for (const s of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(s, () => void stop(s));
  const tell = (m: object) => { if (process.connected) process.send!(m, () => {}); };
  if (process.send) {
    process.on("message", (m) => { if (m === "shutdown") void stop("asked by the supervisor"); });
    process.on("disconnect", () => void stop("the supervisor is gone"));
    // Sent from the event loop, so a process that is alive but stuck goes quiet.
    setInterval(() => tell({ beat: Date.now() }), 5_000).unref();
    tell({ beat: Date.now() });
  }
  return { onStop: (fn: () => Promise<unknown>) => { down = fn; }, ready: () => tell({ ready: true }), waiting: () => tell({ waiting: true }), stop };
}
