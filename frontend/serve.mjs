/** Serves the build with compression, long caching for hashed assets, and an index.html fallback. */
import { createReadStream, existsSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join, normalize, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { createGzip } from "node:zlib";

const root = fileURLToPath(new URL("./dist", import.meta.url));
const types = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".woff2": "font/woff2", ".json": "application/json", ".png": "image/png" };

const api = (process.env.VITE_API_URL ?? "").replace(/\/$/, "");
if (!api) console.warn("VITE_API_URL is not set for the web server, so its security policy will block the browser from reaching the API.");
const connect = [api, api.replace(/^http/, "ws"), process.env.PUBLIC_RPC_URL ?? "", "https://rpc.testnet.chain.robinhood.com", "https://rpc.mainnet.chain.robinhood.com"].filter(Boolean).join(" ");
// Privy's published requirements plus PYRA's own API and the chain RPC.
const csp = [
  "default-src 'self'",
  "script-src 'self' https://challenges.cloudflare.com",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https:",
  "font-src 'self' data:",
  `connect-src 'self' ${connect} https://auth.privy.io https://*.privy.io https://*.rpc.privy.systems wss://relay.walletconnect.com wss://relay.walletconnect.org wss://www.walletlink.org https://explorer-api.walletconnect.com https://pulse.walletconnect.org https://api.web3modal.org`,
  "frame-src https://auth.privy.io https://verify.walletconnect.com https://verify.walletconnect.org https://challenges.cloudflare.com",
  "worker-src 'self' blob:", "object-src 'none'", "base-uri 'self'", "form-action 'self'", "frame-ancestors 'none'",
].join("; ");

createServer((req, res) => {
  let path;
  try { path = normalize(decodeURIComponent(new URL(req.url, "http://x").pathname)); } catch { res.writeHead(400).end(); return; }
  let file = join(root, path);
  if (file !== root && !file.startsWith(root + sep)) { res.writeHead(403).end(); return; }
  if (!existsSync(file) || statSync(file).isDirectory()) {
    if (extname(path)) { res.writeHead(404).end(); return; }
    file = join(root, "index.html");
  }
  const ext = extname(file);
  const h = {
    "content-type": types[ext] ?? "application/octet-stream",
    "cache-control": path.startsWith(`${sep}assets${sep}`) || path.startsWith("/assets/") ? "public, max-age=31536000, immutable" : "no-cache",
    "x-content-type-options": "nosniff", "referrer-policy": "strict-origin-when-cross-origin", "x-frame-options": "DENY",
    "strict-transport-security": "max-age=31536000", "content-security-policy": csp,
  };
  const gz = /\bgzip\b/.test(req.headers["accept-encoding"] ?? "") && /html|css|javascript|svg|json/.test(h["content-type"]);
  res.writeHead(200, gz ? { ...h, "content-encoding": "gzip", vary: "accept-encoding" } : h);
  if (req.method === "HEAD") { res.end(); return; }
  const s = createReadStream(file);
  s.on("error", () => res.destroy());
  gz ? s.pipe(createGzip()).pipe(res) : s.pipe(res);
}).listen(Number(process.env.PORT ?? 4173), "0.0.0.0");
