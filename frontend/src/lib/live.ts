import { useEffect, useState, useSyncExternalStore } from "react";
import { API, getAuthHeaders, req } from "./api";

export interface LiveEvent {
  id: number; type: string; agent_id: string | null; agent: string | null; slug: string | null; job_id: string | null; run_id: string | null;
  tx_hash: string | null; data: Record<string, any>; created_at: string; proof?: string;
}
const VERIFIED = new Set(["receipt", "verdict", "chain"]);
type Status = "connecting" | "live" | "offline";

const handlers = new Set<(e: LiveEvent) => void>();
export const onEvent = (h: (e: LiveEvent) => void) => { handlers.add(h); return () => { handlers.delete(h); }; };

let status: Status = "connecting";
const statusSubs = new Set<() => void>();
const setStatus = (s: Status) => { if (s !== status) { status = s; statusSubs.forEach((f) => f()); } };
export const useLiveStatus = () => useSyncExternalStore((f) => { statusSubs.add(f); return () => statusSubs.delete(f); }, () => status);

let ws: WebSocket | null = null;
let lastId = 0;
let tries = 0;
const seen = new Set<number>();

async function authenticate() {
  const t = (await getAuthHeaders()).authorization?.replace("Bearer ", "");
  if (t && ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "auth", token: t }));
}
export const reauthSocket = () => { void authenticate().catch(() => {}); };

export function connectLive() {
  if (ws && ws.readyState <= 1) return;
  const base = (API || location.origin).replace(/^http/, "ws");
  setStatus(tries ? "offline" : "connecting");
  ws = new WebSocket(`${base}/ws`);
  ws.onopen = async () => {
    tries = 0;
    setStatus("live");
    await authenticate().catch(() => {});
    if (lastId) ws?.send(JSON.stringify({ type: "resume", since: lastId }));
  };
  ws.onmessage = (m) => {
    try {
      const d = JSON.parse(m.data);
      if (d.type !== "event" || seen.has(d.event.id)) return;
      seen.add(d.event.id);
      if (seen.size > 2000) seen.delete(seen.values().next().value!);
      lastId = Math.max(lastId, d.event.id);
      handlers.forEach((h) => h(d.event));
    } catch { /* ignore malformed frames */ }
  };
  ws.onclose = () => { setStatus("offline"); tries++; setTimeout(connectLive, Math.min(20_000, 800 * 2 ** Math.min(tries, 5))); };
}

/** Newest first. Starts from stored history, then appends live. */
export function useEvents(limit = 60, query = ""): { events: LiveEvent[] | undefined; error?: Error; reload: () => void } {
  const [events, set] = useState<LiveEvent[]>();
  const [error, setError] = useState<Error>();
  const [n, again] = useState(0);
  useEffect(() => {
    let on = true;
    setError(undefined);
    req<LiveEvent[]>(`/api/events?limit=${limit}${query}`).then(
      (rows) => { if (on) { rows.forEach((r) => { seen.add(r.id); lastId = Math.max(lastId, r.id); }); set(rows); } },
      (e) => on && setError(e),
    );
    const p = new URLSearchParams(query);
    let t: ReturnType<typeof setTimeout> | undefined;
    const off = onEvent((e) => {
      if (p.get("type") && !e.type.startsWith(p.get("type")!)) return;
      if (p.get("agent") && e.slug !== p.get("agent")) return;
      if (p.get("verified") === "1" && !VERIFIED.has(e.proof ?? "")) return;
      // A search or an office is matched by the server, so the live tail of one is re-read instead of guessed at.
      if (p.get("q") || p.get("office")) { clearTimeout(t); t = setTimeout(() => { if (on) again((x) => x + 1); }, 900); return; }
      set((prev) => (prev?.some((x) => x.id === e.id) ? prev : [e, ...(prev ?? [])].sort((a, b) => b.id - a.id).slice(0, limit)));
    });
    return () => { on = false; clearTimeout(t); off(); };
  }, [limit, query, n]);
  return { events, error, reload: () => again((x) => x + 1) };
}
