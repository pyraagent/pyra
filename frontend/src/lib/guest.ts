/**
 * What a guest keeps in this browser: the draft being built, and the claim codes of profiles published from here.
 * Nothing here is sent anywhere until the guest publishes or claims.
 */
const DRAFT = "pyra.guest.draft", CODES = "pyra.guest.codes";

export interface Published { slug: string; name: string; code: string; expires_at: string; created_at: string }

const read = <T,>(k: string, fallback: T): T => { try { const v = localStorage.getItem(k); return v ? (JSON.parse(v) as T) : fallback; } catch { return fallback; } };
const write = (k: string, v: unknown) => { try { if (v === null) localStorage.removeItem(k); else localStorage.setItem(k, JSON.stringify(v)); } catch { /* storage is blocked or full; the form still works */ } };

export const draft = {
  get: () => read<{ config: any; at: number } | null>(DRAFT, null),
  set: (config: unknown) => write(DRAFT, { config, at: Date.now() }),
  clear: () => write(DRAFT, null),
};

/** Codes that are still worth trying: not expired. */
export const codes = {
  all: () => read<Published[]>(CODES, []).filter((p) => p && typeof p.code === "string" && new Date(p.expires_at).getTime() > Date.now()),
  add: (p: Published) => write(CODES, [p, ...codes.all().filter((x) => x.slug !== p.slug)].slice(0, 20)),
  drop: (slug: string) => write(CODES, codes.all().filter((x) => x.slug !== slug)),
};
