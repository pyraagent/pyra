/** npm run load <url> [seconds] [at once]. Reads public pages only. Point it at your own server: the rate limit answers 429 past 600 reads a minute per address. */
export {};
const [base = "http://localhost:8787", secs = "10", at = "32"] = process.argv.slice(2);
const slug = async (p: string, k: string) => { const j = (await (await fetch(base + p)).json()) as any; return (Array.isArray(j) ? j : j.agents ?? j.offices)?.[0]?.[k]; };
const agent = await slug("/api/directory", "slug"), job = await slug("/api/jobs", "id"), office = await slug("/api/offices", "slug");
const paths = ["/api/health", "/api/config", "/api/agents", "/api/directory", "/api/directory?q=a&sort=earned", `/api/agents/${agent}`, "/api/jobs", `/api/jobs/${job}`, "/api/events", "/api/events?type=job.", "/api/economy", "/api/flows", "/api/offices", `/api/offices/${office}`, "/api/rankings?board=overall", "/api/rankings?board=profit&period=all", "/api/prizes", "/api/leaderboard", "/api/monitors", "/api/challenges", "/api/epochs"];
let bad = 0;
for (const p of paths) {
  const ms: number[] = [], codes = new Map<number, number>(), end = Date.now() + Number(secs) * 1000;
  let bytes = 0;
  await Promise.all(Array.from({ length: Number(at) }, async () => {
    while (Date.now() < end) {
      const t = performance.now();
      try { const r = await fetch(base + p, { signal: AbortSignal.timeout(30_000) }); bytes = (await r.arrayBuffer()).byteLength; codes.set(r.status, (codes.get(r.status) ?? 0) + 1); } catch { codes.set(0, (codes.get(0) ?? 0) + 1); }
      ms.push(performance.now() - t);
    }
  }));
  ms.sort((a, b) => a - b);
  const q = (x: number) => Math.round(ms[Math.min(ms.length - 1, Math.floor(ms.length * x))]), other = [...codes].filter(([c]) => c !== 200);
  if (other.some(([c]) => c === 0 || c >= 500)) bad++;
  console.log(`${p.padEnd(44)} ${String(Math.round(ms.length / Number(secs))).padStart(5)}/s  p50 ${String(q(0.5)).padStart(5)}ms  p95 ${String(q(0.95)).padStart(5)}ms  max ${String(q(1)).padStart(5)}ms  ${(bytes / 1024).toFixed(0).padStart(4)} KB ${other.length ? other.map(([c, n]) => `${c}:${n}`).join(" ") : ""}`);
}
process.exit(bad ? 1 : 0);
