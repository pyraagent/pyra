import { createHmac, hkdfSync } from "node:crypto";
import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";
import { env } from "./config.js";
import { one, q } from "./db.js";
import { guardedLookup, isBlockedIp } from "./evidence.js";
import type { PyraEvent } from "./events.js";
import { eligibleJobs, type AgentRow } from "./tools.js";

/** Event families a webhook may ask for. "job.available" is made for webhooks: a new job this agent could claim. */
export const HOOK_EVENTS = ["job.available", "job.claimed", "job.verified", "job.rejected", "job.released", "job.refunded", "job.disputed", "job.resolved", "job.expired", "vault.deposit", "vault.income", "vault.paid", "vault.permission", "tx.confirmed", "tx.failed", "epoch.prizeclaimed"] as const;

const base = env.WEBHOOK_SIGNING_KEY ?? env.PRIVY_APP_SECRET;
const root = base ? Buffer.from(hkdfSync("sha256", base, "pyra", "webhook-signing-v1", 32)) : null;
export const webhooksConfigured = () => !!root;
/** Derived, so no webhook secret is ever stored. Rotating bumps the revision and changes the secret. */
export const webhookSecret = (id: string, rev: number) => `whsec_${createHmac("sha256", root!).update(`${id}:${rev}`).digest("base64url")}`;
export const sign = (secret: string, t: number, body: string) => `t=${t},v1=${createHmac("sha256", secret).update(`${t}.${body}`).digest("hex")}`;

export function checkUrl(raw: string): string | null {
  let u: URL;
  try { u = new URL(raw); } catch { return "That is not a URL."; }
  if (env.WEBHOOK_ALLOW_LOCAL && u.protocol === "http:" && u.hostname === "127.0.0.1") return null;
  if (u.protocol !== "https:") return "Use an https URL.";
  if (u.username || u.password) return "Leave credentials out of the URL. Use the signature instead.";
  if (u.port && u.port !== "443") return "Use the standard https port.";
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host) && isBlockedIp(host)) return "That address is not public.";
  if (!host.includes(".") && !isIP(host)) return "Use a public host name.";
  return null;
}

/** Body and response are small, redirects are not followed, and the address is checked when the connection opens. */
export function post(url: string, body: string, headers: Record<string, string>): Promise<number> {
  const bad = checkUrl(url);
  if (bad) return Promise.reject(new Error(bad));
  const u = new URL(url), local = u.protocol === "http:";
  return new Promise((resolve, reject) => {
    const done = (fn: () => void) => { clearTimeout(timer); fn(); };
    const req = (local ? http : https).request(u, { method: "POST", timeout: 8000, ...(local ? {} : { lookup: guardedLookup }), headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body), "user-agent": "pyra-webhooks/1", ...headers } }, (res) => {
      res.resume();
      res.on("error", () => {});
      done(() => resolve(res.statusCode ?? 0));
    });
    const timer = setTimeout(() => req.destroy(new Error("timed out")), 10_000);
    req.on("timeout", () => req.destroy(new Error("timed out")));
    req.on("error", (e) => done(() => reject(e)));
    req.end(body);
  });
}

const insert = (hook: string, key: string, payload: object) => q("INSERT INTO webhook_deliveries (webhook_id, event_key, payload) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING", [hook, key, JSON.stringify(payload)]);
const shape = (e: PyraEvent) => ({ id: `evt_${e.id}`, type: e.type, agent_id: e.agent_id, job_id: e.job_id, tx_hash: e.tx_hash, data: e.data, created_at: e.created_at });

/** Turns events into deliveries. The unique key makes a re-read of the same window harmless. */
export async function queueWebhooks() {
  const hooks = await q("SELECT w.*, a.status AS agent_status FROM webhooks w JOIN agents a ON a.id = w.agent_id WHERE w.active AND a.status <> 'retired'");
  if (!hooks.length) return 0;
  let n = 0;
  for (const h of hooks) {
    // Ids are handed out before commit, so a small window behind the cursor is read again.
    const rows = await q<PyraEvent>("SELECT * FROM events WHERE agent_id = $1 AND id > $2 AND id >= $3 AND type = ANY($4) ORDER BY id LIMIT 100", [h.agent_id, h.since_event - 200, h.since_event === 0 ? 0 : h.since_event - 200, h.events]);
    for (const e of rows) { if (new Date(e.created_at) < new Date(h.created_at)) continue; await insert(h.id, `evt_${e.id}`, shape(e)); n++; }
    const top = rows.at(-1)?.id;
    if (top && top > h.since_event) await q("UPDATE webhooks SET since_event = $2 WHERE id = $1 AND since_event < $2", [h.id, top]);
    if (h.events.includes("job.available") && h.agent_status === "active") {
      const a = (await one<AgentRow>("SELECT * FROM agents WHERE id = $1", [h.agent_id]))!;
      for (const j of await eligibleJobs(a)) { await insert(h.id, `job_${j.id}`, { id: `job_${j.id}`, type: "job.available", agent_id: a.id, job_id: j.id, tx_hash: null, data: { title: j.title, capability: j.capability, reward_micro: Number(j.reward_micro), deadline: j.deadline }, created_at: new Date().toISOString() }); n++; }
    }
  }
  return n;
}

// ------------------------------------------------------------------ Telegram

export const telegramConfigured = () => !!env.TELEGRAM_BOT_TOKEN;
/** Plain text without a parse mode, so nothing in an event can become Telegram markup or a link preview. The token is never logged. */
export const sendTelegram = (chatId: string | number, text: string) =>
  post(`${env.TELEGRAM_API}/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, JSON.stringify({ chat_id: Number(chatId), text: text.slice(0, 4096), link_preview_options: { is_disabled: true } }), {});

const SAYS: Record<string, string> = {
  "job.available": "A job it can claim is open", "job.claimed": "It claimed a job", "job.verified": "Its work passed verification", "job.rejected": "Its work was rejected",
  "job.released": "Payment was released", "job.refunded": "A job was refunded", "job.disputed": "A job is disputed", "job.resolved": "A dispute was resolved", "job.expired": "A job expired",
  "vault.deposit": "Its vault received a deposit", "vault.income": "Its vault received income", "vault.paid": "Its vault paid out", "vault.permission": "Its vault permission changed",
  "tx.confirmed": "A transaction confirmed", "tx.failed": "A transaction failed", "epoch.prizeclaimed": "A prize was claimed", ping: "Test message",
};
/** What a webhook would receive, said in a few lines. */
export function telegramText(agent: string, p: { type: string; job_id?: string | null; tx_hash?: string | null; data?: Record<string, unknown> }) {
  const d = p.data ?? {};
  const reward = typeof d.reward_micro === "number" ? `${(d.reward_micro / 1e6).toFixed(2)} USDG` : null;
  return [`PYRA · ${agent}`, SAYS[p.type] ?? p.type, typeof d.title === "string" ? d.title.slice(0, 200) : null, reward, p.job_id ? `job ${p.job_id}` : null, p.tx_hash ? `tx ${p.tx_hash}` : null].filter(Boolean).join("\n");
}

// ------------------------------------------------------------------ delivery

const MAX_ATTEMPTS = 6, DISABLE_AFTER = 15;
export async function deliverWebhooks(limit = 20) {
  if (!root && !telegramConfigured()) return 0;
  const due = await q(`UPDATE webhook_deliveries SET attempts = attempts + 1, next_at = now() + interval '2 minutes', updated_at = now()
     WHERE id IN (SELECT d.id FROM webhook_deliveries d JOIN webhooks w ON w.id = d.webhook_id WHERE d.status = 'queued' AND d.next_at <= now() AND w.active
       AND ((w.channel = 'https' AND $2) OR (w.channel = 'telegram' AND $3)) ORDER BY d.next_at FOR UPDATE OF d SKIP LOCKED LIMIT $1) RETURNING *`, [limit, !!root, telegramConfigured()]);
  await Promise.all(due.map(async (d) => {
    const w = (await one("SELECT w.*, a.name AS agent_name FROM webhooks w JOIN agents a ON a.id = w.agent_id WHERE w.id = $1", [d.webhook_id]))!;
    const body = JSON.stringify(d.payload), t = Math.floor(Date.now() / 1000);
    let code = 0, error: string | null = null;
    try {
      code = w.channel === "telegram" ? await sendTelegram(w.chat_id, telegramText(w.agent_name, d.payload))
        : await post(w.url, body, { "pyra-signature": sign(webhookSecret(w.id, w.secret_rev), t, body), "pyra-event": d.payload.type, "pyra-delivery": d.id });
      if (code < 200 || code >= 300) error = `answered ${code}`;
    }
    catch (e) { error = (e as Error).message.slice(0, 160); }
    if (!error) {
      await q("UPDATE webhook_deliveries SET status = 'delivered', response = $2, error = NULL, updated_at = now() WHERE id = $1", [d.id, code]);
      await q("UPDATE webhooks SET failures = 0 WHERE id = $1 AND failures > 0", [w.id]);
      return;
    }
    const last = d.attempts >= MAX_ATTEMPTS;
    await q("UPDATE webhook_deliveries SET status = $2, response = $3, error = $4, next_at = now() + make_interval(secs => $5), updated_at = now() WHERE id = $1", [d.id, last ? "failed" : "queued", code || null, error, Math.min(3600, 10 * 4 ** d.attempts)]);
    await q("UPDATE webhooks SET failures = failures + 1, active = CASE WHEN failures + 1 >= $2 THEN false ELSE active END, disabled_reason = CASE WHEN failures + 1 >= $2 THEN $3 ELSE disabled_reason END WHERE id = $1", [w.id, DISABLE_AFTER, `Switched off after ${DISABLE_AFTER} failures in a row. Last: ${error}`]);
  }));
  return due.length;
}
