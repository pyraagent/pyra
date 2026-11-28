import type { Request } from "express";
import { z } from "zod";
import { HttpError } from "./auth.js";

export const parse = <T extends z.ZodType>(s: T, v: unknown): z.infer<T> => {
  const r = s.safeParse(v);
  if (!r.success) throw new HttpError(400, "invalid_input", r.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; "));
  return r.data;
};
export const uuid = (v: unknown) => parse(z.string().uuid(), v);
export const limit = (req: Request, d = 50, max = 200) => Math.min(max, Math.max(1, Number(req.query.limit) || d));
/** One text query parameter, trimmed and bounded. Repeated parameters are ignored, not joined. */
export const text = (v: unknown, max = 80) => (typeof v === "string" ? v.trim().slice(0, max) : "");
/** Escapes LIKE wildcards so a search for "%" finds percent signs. */
export const like = (s: string) => `%${s.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

const kept = new Map<string, { at: number; v: Promise<any> }>();
/** Drops a remembered answer, after a write its owner should see at once. */
export const forget = (key: string) => { kept.delete(key); };
/** One answer for everyone who asks within a moment. For public pages whose numbers cost many reads. Never for anything that decides. */
export function recent<T>(key: string, ms: number, fn: () => Promise<T>): Promise<T> {
  const hit = kept.get(key);
  if (hit && Date.now() - hit.at < ms) return hit.v;
  const v = fn();
  if (kept.size > 500) kept.clear();
  kept.set(key, { at: Date.now(), v });
  v.catch(() => kept.delete(key));
  return v;
}
