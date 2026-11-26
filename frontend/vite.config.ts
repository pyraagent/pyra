import react from "@vitejs/plugin-react";
import { defineConfig, loadEnv } from "vite";

// Development only. `npm run dev` proxies to a local API; `npm run dev:live` to the live read-only API (.env.live).
export default defineConfig(({ mode }) => {
  const api = loadEnv(mode, process.cwd(), "PYRA_").PYRA_API ?? "http://localhost:8787";
  const remote = !api.includes("localhost");
  return {
    plugins: [react()],
    server: { port: 5173, proxy: { "/api": { target: api, changeOrigin: remote }, "/x402": { target: api, changeOrigin: remote }, "/ws": { target: api.replace(/^http/, "ws"), ws: true, changeOrigin: remote } } },
    build: { target: "es2022", chunkSizeWarningLimit: 1200 },
  };
});
