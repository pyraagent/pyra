import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const BACKEND = join(ROOT, "backend");
const text = (f) => (existsSync(f) ? readFileSync(f, "utf8") : "");
const names = (t) => [...t.matchAll(/^\s*#?\s*([A-Z][A-Z0-9_]+)=/gm)].map((m) => m[1]);

/** backend/.env is the only source of settings. Whatever the starting shell happens to have set is left out, so trading and billing can only be what the file says. */
export function cleanEnv(from = process.env) {
  const env = { ...from }, drop = new Set([...names(text(join(BACKEND, ".env"))), ...names(text(join(BACKEND, ".env.example"))), "ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_CUSTOM_HEADERS", "NODE_ENV", "NODE_OPTIONS", "PORT", "VITE_API_URL", "WEBHOOK_ALLOW_LOCAL", "BILLING", "LIVE_AI"]);
  for (const k of Object.keys(env)) if (drop.has(k.toUpperCase())) delete env[k];
  return env;
}
export const PORT = Number(/^PORT=(\d+)/m.exec(text(join(BACKEND, ".env")))?.[1] ?? 8787);
const health = async () => { const r = await fetch(`http://127.0.0.1:${PORT}/api/health`, { signal: AbortSignal.timeout(10_000) }); return { status: r.status, body: await r.json().catch(() => null) }; };
const node = (file) => ({ command: process.execPath, args: ["--import", pathToFileURL(join(BACKEND, "node_modules", "tsx", "dist", "loader.mjs")).href, file], cwd: BACKEND, env: cleanEnv() });

export const PIPE = process.platform === "win32" ? `\\\\.\\pipe\\pyra-${createHash("sha256").update(ROOT.toLowerCase()).digest("hex").slice(0, 16)}` : join(ROOT, "logs", "supervisor.sock");
export default {
  pipe: PIPE, logDir: join(ROOT, "logs"),
  services: [
    // Any answer means it is alive. A database that is down is not a reason to restart the API.
    { name: "api", ...node("src/server.ts"), check: async () => { try { await health(); return null; } catch (e) { return `no answer: ${e.message}`; } } },
    // Its heartbeat is written to the database by its own loop. If the API cannot say, nothing is concluded.
    { name: "worker", ...node("src/worker.ts"), check: async () => { try { const h = await health(); return h.status === 200 && h.body?.worker?.seen_ms_ago > 150_000 ? `no heartbeat for ${Math.round(h.body.worker.seen_ms_ago / 1000)}s` : null; } catch { return null; } } },
  ],
};
