/**
 * MCP Hub, phase 2: an agent's owner links a private Telegram chat to the agent's notifications.
 *
 * Linking proves both sides: the signed-in owner of the agent asks, and the chat receives a code that the owner confirms.
 * A linked chat is a webhook with channel 'telegram', so queueing, retries, back-off and switch-off are the webhooks' own.
 */
import { createHash, randomUUID, randomInt, timingSafeEqual } from "node:crypto";
import { Router } from "express";
import { z } from "zod";
import { HttpError, requireUser } from "./auth.js";
import { one, q, tx } from "./db.js";
import { deliveries } from "./developer.js";
import { emit } from "./events.js";
import { limit, parse, uuid } from "./http.js";
import { ownAgent } from "./hub.js";
import { HOOK_EVENTS, sendTelegram, telegramConfigured } from "./webhooks.js";

export const CODE_MINUTES = 10, TRIES = 5, PER_OWNER_HOUR = 5, PER_CHAT_HOUR = 3, PER_AGENT = 3;
const VIEW = "id, chat_id::text AS chat_id, events, active, confirm_until IS NOT NULL AND NOT active AS pending, failures, disabled_reason, created_at";
const hash = (agent: string, chat: string | number, code: string) => createHash("sha256").update(`telegram:${agent}:${chat}:${code}`).digest("hex");
const on = () => { if (!telegramConfigured()) throw new HttpError(503, "telegram_off", "Telegram notifications are not configured on this server"); };

/** Private chats only: their ids are positive. /notify in the PYRA bot shows it. */
const Link = z.object({
  chat_id: z.union([z.string().regex(/^\d{1,16}$/), z.number().int()]).transform(Number).refine((n) => n > 0 && Number.isSafeInteger(n), "the id of a private chat, from /notify in the PYRA bot"),
  events: z.array(z.enum(HOOK_EVENTS)).min(1).transform((v) => [...new Set(v)]),
}).strict();
const Confirm = z.object({ code: z.string().trim().regex(/^\d{6}$/, "the 6-digit code") }).strict();

export const telegram = Router();

telegram.get("/agents/:id/telegram", requireUser, async (req, res) => {
  const id = await ownAgent(req);
  res.json({
    configured: telegramConfigured(), events: HOOK_EVENTS,
    chats: await q(`SELECT ${VIEW}, (SELECT count(*)::int FROM webhook_deliveries d WHERE d.webhook_id = w.id AND d.status = 'delivered') AS delivered FROM webhooks w WHERE agent_id = $1 AND channel = 'telegram' ORDER BY created_at`, [id]),
  });
});

telegram.post("/agents/:id/telegram", requireUser, async (req, res) => {
  on();
  const id = await ownAgent(req), i = parse(Link, req.body);
  const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
  const made = await tx(async (c) => {
    const a = (await one("SELECT name FROM agents WHERE id = $1 FOR UPDATE", [id], c))!;
    // Counted per owner and per chat, so nobody can use the bot to flood a chat with codes.
    const n = (await one(`SELECT count(*) FILTER (WHERE owner_user_id = $1)::int AS owner, count(*) FILTER (WHERE data->>'chat_id' = $2)::int AS chat
      FROM events WHERE type = 'telegram.code_sent' AND created_at > now() - interval '1 hour'`, [req.user!.id, String(i.chat_id)], c))!;
    if (n.owner >= PER_OWNER_HOUR || n.chat >= PER_CHAT_HOUR) throw new HttpError(429, "too_many_codes", "Too many codes were sent in the last hour. Try again later.");
    const old = await one("SELECT id, active FROM webhooks WHERE agent_id = $1 AND channel = 'telegram' AND chat_id = $2", [id, i.chat_id], c);
    if (old?.active) throw new HttpError(409, "already_linked", "That chat already gets this agent's notifications");
    if (!old && (await one<{ n: number }>("SELECT count(*)::int AS n FROM webhooks WHERE agent_id = $1 AND channel = 'telegram'", [id], c))!.n >= PER_AGENT)
      throw new HttpError(409, "too_many_chats", `${PER_AGENT} Telegram chats per agent`);
    const hook = old?.id ?? randomUUID();
    const h = hash(id, i.chat_id, code);
    if (old) await c.query(`UPDATE webhooks SET events = $2, confirm_hash = $3, confirm_until = now() + interval '${CODE_MINUTES} minutes', confirm_tries = 0 WHERE id = $1`, [hook, i.events, h]);
    else await c.query(`INSERT INTO webhooks (id, agent_id, channel, chat_id, events, active, confirm_hash, confirm_until) VALUES ($1,$2,'telegram',$3,$4,false,$5, now() + interval '${CODE_MINUTES} minutes')`, [hook, id, i.chat_id, i.events, h]);
    await emit({ type: "telegram.code_sent", agent_id: id, is_public: false, data: { chat_id: String(i.chat_id), hook } }, c);
    return { hook, name: a.name as string, fresh: !old };
  });
  let sent = 0;
  try { sent = await sendTelegram(i.chat_id, `PYRA: ${code} is your code to send ${made.name}'s notifications to this chat. It expires in ${CODE_MINUTES} minutes.\n\nIf you did not ask for this, ignore it: nothing is linked without the code.`); } catch { /* answered below */ }
  if (sent < 200 || sent >= 300) {
    // Nothing is kept that the chat never received.
    if (made.fresh) await q("DELETE FROM webhooks WHERE id = $1 AND NOT active", [made.hook]);
    else await q("UPDATE webhooks SET confirm_hash = NULL, confirm_until = NULL WHERE id = $1 AND NOT active", [made.hook]);
    throw new HttpError(502, "telegram_unreachable", "Telegram did not accept a message for that chat. Open the PYRA bot, send /start, then try again.");
  }
  res.status(201).json({ ...(await one(`SELECT ${VIEW} FROM webhooks WHERE id = $1`, [made.hook])), note: `A code was sent to that chat. Confirm it within ${CODE_MINUTES} minutes.` });
});

telegram.post("/agents/:id/telegram/:hook/confirm", requireUser, async (req, res) => {
  on();
  const id = await ownAgent(req), hook = uuid(req.params.hook), { code } = parse(Confirm, req.body);
  const out = await tx(async (c) => {
    const w = await one("SELECT * FROM webhooks WHERE id = $1 AND agent_id = $2 AND channel = 'telegram' FOR UPDATE", [hook, id], c);
    if (!w) throw new HttpError(404, "not_found", "No Telegram chat with that id");
    if (w.active) throw new HttpError(409, "already_linked", "That chat is already linked");
    if (!w.confirm_hash || new Date(w.confirm_until) < new Date() || w.confirm_tries >= TRIES) throw new HttpError(410, "code_expired", "That code expired or was tried too often. Ask for a new one.");
    if (!timingSafeEqual(Buffer.from(hash(id, w.chat_id, code)), Buffer.from(w.confirm_hash))) {
      // Kept even though the request fails, so the tries count.
      await c.query("UPDATE webhooks SET confirm_tries = confirm_tries + 1 WHERE id = $1", [hook]);
      return { left: TRIES - w.confirm_tries - 1 };
    }
    // Starts from now: nothing that happened before the link is sent.
    const r = await one(`UPDATE webhooks SET active = true, confirm_hash = NULL, confirm_until = NULL, confirm_tries = 0, failures = 0, disabled_reason = NULL,
      created_at = now(), since_event = (SELECT COALESCE(max(id), 0) FROM events) WHERE id = $1 RETURNING ${VIEW}`, [hook], c);
    await emit({ type: "telegram.linked", agent_id: id, is_public: false, data: { hook } }, c);
    return { linked: r };
  });
  if (out.left !== undefined) throw new HttpError(400, "wrong_code", out.left > 0 ? `That code is wrong. ${out.left} tries left.` : "That code is wrong. Ask for a new one.");
  res.json(out.linked);
});

telegram.delete("/agents/:id/telegram/:hook", requireUser, async (req, res) => {
  const id = await ownAgent(req), hook = uuid(req.params.hook);
  if (!(await one("DELETE FROM webhooks WHERE id = $1 AND agent_id = $2 AND channel = 'telegram' RETURNING id", [hook, id]))) throw new HttpError(404, "not_found", "No Telegram chat with that id");
  await emit({ type: "telegram.unlinked", agent_id: id, is_public: false, data: { hook } });
  res.json({ removed: true });
});

telegram.get("/agents/:id/telegram/:hook/deliveries", requireUser, async (req, res) => {
  const id = await ownAgent(req);
  res.json(await deliveries(id, uuid(req.params.hook), limit(req, 20, 100)));
});
