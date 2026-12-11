import { createServer } from "node:http";
import cors from "cors";
import express, { type NextFunction, type Request, type Response } from "express";
import { rateLimit } from "express-rate-limit";
import helmet from "helmet";
import { WebSocket, WebSocketServer } from "ws";
import { billingOn } from "./billing.js";
import { builder } from "./builder.js";
import { hub } from "./hub.js";
import { stats } from "./stats.js";
import { telegram } from "./telegram.js";
import { community } from "./community.js";
import { developer, devV1 } from "./developer.js";
import { guests } from "./guests.js";
import { expiryOf, HttpError, keyFromToken, privyConfigured, userFromToken } from "./auth.js";
import { contracts, env, network } from "./config.js";
import { pool, q } from "./db.js";
import { listen, why, type PyraEvent } from "./events.js";
import { checkEndpoints } from "./chain.js";
import { proofOf } from "./public.js";
import { market } from "./market.js";
import { workbench } from "./workbench.js";
import { scheduler } from "./scheduler.js";
import { money } from "./money.js";
import { api, v1 } from "./routes.js";
import { sellReport } from "./x402.js";

const origins = env.CORS_ORIGINS.split(",").map((s) => s.trim()).filter(Boolean);

const hasNul = (v: unknown): boolean =>
  typeof v === "string" ? v.includes("\0") : Array.isArray(v) ? v.some(hasNul) : !!v && typeof v === "object" ? Object.entries(v).some(([k, x]) => k.includes("\0") || hasNul(x)) : false;

export function createApp() {
  const app = express();
  // Only as many proxies as there really are, or anyone could name their own address and have no limits.
  app.set("trust proxy", env.TRUST_PROXY);
  app.disable("x-powered-by");
  app.use(helmet({ crossOriginResourcePolicy: { policy: "cross-origin" } }));
  app.use(cors({ origin: origins, exposedHeaders: ["PAYMENT-REQUIRED", "PAYMENT-RESPONSE"], allowedHeaders: ["authorization", "content-type", "privy-id-token", "payment-signature", "idempotency-key"], maxAge: 600 }));
  app.use(express.json({ limit: "256kb" }));
  // PostgreSQL text cannot hold NUL, so it is refused here once instead of failing in a query.
  app.use((req, _res, next) => {
    if (/%00/.test(req.originalUrl) || hasNul(req.body)) throw new HttpError(400, "invalid_input", "Text cannot contain null characters");
    next();
  });
  const window = (limit: number) => rateLimit({ windowMs: 60_000, limit: env.NODE_ENV === "test" ? limit * 100 : limit, standardHeaders: "draft-8", legacyHeaders: false, message: { error: "rate_limited", message: "Too many requests. Wait a minute and try again." } });
  app.use("/api", (req, res, next) => (req.method === "GET" || req.path === "/builder/validate" || req.path === "/guest/validate" ? reads : writes)(req, res, next));
  app.use("/v1", window(120));
  app.use("/x402", window(30));
  const reads = window(600), writes = window(60);
  app.use("/api", money, builder, guests, developer, market, workbench, scheduler, hub, telegram, stats, community, api);
  app.use("/v1", devV1, v1);
  app.get("/x402/reports/:id", sellReport);
  app.use((_req, res) => { res.status(404).json({ error: "not_found" }); });
  app.use((err: any, req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof HttpError) return void res.status(err.status).json({ error: err.code, message: err.message });
    if (err?.type === "entity.parse.failed" || err?.type === "entity.too.large") return void res.status(400).json({ error: "bad_body" });
    // First line only. Longer ones can quote an endpoint, and an endpoint can hold a key.
    console.error(`[api] ${req.method} ${req.path}: ${why(err).slice(0, 300)}`);
    res.status(500).json({ error: "server_error", message: "Something failed on our side. Nothing was submitted." });
  });
  return app;
}

type Client = WebSocket & { userId?: string; agentId?: string; alive?: boolean; until?: number; token?: string; said?: number };
const MAX_SOCKETS = 2_000, MAX_PER_ADDRESS = 40;

export function attachWs(server: ReturnType<typeof createServer>) {
  const wss = new WebSocketServer({ server, path: "/ws", maxPayload: 16 * 1024, verifyClient: ({ origin }: { origin?: string }) => !origin || origins.includes(origin) });
  const names = new Map<string, { name: string; slug: string }>(), perAddress = new Map<string, number>();

  const visible = (c: Client, e: PyraEvent) => (c.agentId ? e.agent_id === c.agentId : e.is_public || (!!c.userId && (e.owner_user_id === c.userId || e.client_user_id === c.userId)));
  const shape = ({ owner_user_id, client_user_id, is_public, ...e }: PyraEvent) => ({ ...e, proof: proofOf(e), agent: e.agent_id ? names.get(e.agent_id)?.name ?? null : null, slug: e.agent_id ? names.get(e.agent_id)?.slug ?? null : null });
  const refreshNames = async () => { for (const a of await q("SELECT id, name, slug FROM agents")) names.set(a.id, a); };

  const stop = listen(async (e) => {
    if (e.agent_id && !names.has(e.agent_id)) await refreshNames().catch(() => {});
    const msg = JSON.stringify({ type: "event", event: shape(e) });
    for (const c of wss.clients as Set<Client>) if (c.readyState === WebSocket.OPEN && visible(c, e) && c.bufferedAmount < 1_000_000) c.send(msg);
  });
  void refreshNames().catch(() => {});

  wss.on("connection", (c: Client, req) => {
    const from = (env.TRUST_PROXY ? String(req.headers["x-forwarded-for"] ?? "").split(",").at(-env.TRUST_PROXY)?.trim() : "") || req.socket.remoteAddress || "";
    const n = (perAddress.get(from) ?? 0) + 1;
    if (wss.clients.size > MAX_SOCKETS || n > MAX_PER_ADDRESS) return c.close(1013, "busy");
    perAddress.set(from, n);
    c.on("close", () => { const left = (perAddress.get(from) ?? 1) - 1; if (left > 0) perAddress.set(from, left); else perAddress.delete(from); });
    c.alive = true;
    c.on("pong", () => { c.alive = true; });
    c.on("error", () => {});
    c.on("message", async (raw) => {
      // A client signs in and catches up. It has no reason to say more than a few things.
      if ((c.said = (c.said ?? 0) + 1) > 60) return c.close(1008, "too many messages");
      try {
        const m = JSON.parse(String(raw));
        if (m.type === "auth" && typeof m.token === "string") {
          if (m.token.startsWith("pyra_")) {
            const k = await keyFromToken(m.token);
            if (!k.scopes.includes("events:read")) throw new HttpError(403, "missing_scope");
            if (!k.agent_id) throw new HttpError(403, "account_key");
            c.agentId = k.agent_id; c.token = m.token;
          } else if (privyConfigured()) { c.userId = (await userFromToken(m.token)).id; c.until = expiryOf(m.token); }
          c.send(JSON.stringify({ type: "authed" }));
        } else if (m.type === "resume" && Number.isSafeInteger(m.since)) {
          const rows = await q<PyraEvent>("SELECT * FROM events WHERE id > $1 ORDER BY id LIMIT 300", [m.since]);
          for (const e of rows) if (visible(c, e)) c.send(JSON.stringify({ type: "event", event: shape(e) }));
        }
      } catch (e) { c.send(JSON.stringify({ type: "error", error: e instanceof HttpError ? e.code : "bad_message" })); }
    });
    c.send(JSON.stringify({ type: "hello", chainId: network.chain.id }));
  });
  const ping = setInterval(() => {
    for (const c of wss.clients as Set<Client>) {
      if (!c.alive) { c.terminate(); continue; }
      c.alive = false; c.said = 0; c.ping();
      // Being signed in ends when the token does, and when a key is revoked. The client connects again with a fresh one.
      if (c.until && Date.now() > c.until) c.close(4001, "sign in again");
      else if (c.token) void keyFromToken(c.token).catch((e) => { if (e instanceof HttpError) c.close(4001, "key revoked"); });
    }
  }, 30_000);
  return async () => { clearInterval(ping); for (const c of wss.clients) c.close(1001); wss.close(); await stop(); };
}

if (process.argv[1]?.replace(/\\/g, "/").endsWith("src/server.ts")) {
  const { migrate } = await import("./db.js");
  const { lifecycle } = await import("./lifecycle.js");
  const life = lifecycle("api");
  const ran = await migrate();
  if (ran.length) console.log("migrations:", ran.join(", "));
  await checkEndpoints();
  const server = createServer(createApp());
  const closeWs = attachWs(server);
  server.listen(env.PORT, "0.0.0.0", () => { console.log(`PYRA API on :${env.PORT}, ${network.chain.name} (${network.chain.id}), contracts ${contracts ? "configured" : "not deployed"}, auth ${privyConfigured() ? "configured" : "not configured"}, AI billing ${billingOn ? "on" : "off"}`); life.ready(); });
  server.on("error", (e) => void life.stop(`cannot listen: ${e.message}`, 1));
  // Requests in progress get a moment to finish. Live sockets reconnect by themselves.
  life.onStop(async () => {
    const closed = new Promise((r) => server.close(r));
    await closeWs();
    server.closeIdleConnections();
    await Promise.race([closed, new Promise((r) => setTimeout(r, 4_000))]);
    server.closeAllConnections();
    await pool.end();
  });
}
