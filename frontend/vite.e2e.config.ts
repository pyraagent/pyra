import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const fake = fileURLToPath(new URL("./e2e/fake-privy.tsx", import.meta.url));

/** Dev server for browser tests only. `npm run build` never reads this file. */
export default defineConfig({
  plugins: [{ name: "test-identity", enforce: "pre", resolveId(id, from) { if (id === "./privy" && from?.endsWith("auth.tsx")) return fake; } }, react()],
  define: { "import.meta.env.VITE_SIGN_IN_AT_ONCE": "true", "import.meta.env.VITE_API_URL": JSON.stringify("http://localhost:8790") },
  cacheDir: "node_modules/.vite-e2e",
  server: { port: 5174, strictPort: true },
});
