/**
 * A real PostgreSQL server for local development, kept in .pg/. Prints the DATABASE_URL to use.
 * Production uses Railway Postgres through DATABASE_URL.
 */
import { existsSync } from "node:fs";
import { connect } from "node:net";
import EmbeddedPostgres from "embedded-postgres";

const port = Number(process.env.DEV_PG_PORT ?? 54329);
const url = `postgres://pyra:pyra@localhost:${port}/pyra`;
const running = await new Promise<boolean>((r) => {
  const s = connect(port, "127.0.0.1");
  s.once("connect", () => { s.destroy(); r(true); });
  s.once("error", () => r(false));
});
// Starting twice would stop the first server when the second one fails.
if (running) {
  console.log(`already running: ${url}`);
  process.exit(0);
}
const pg = new EmbeddedPostgres({ databaseDir: "./.pg", user: "pyra", password: "pyra", port, persistent: true, initdbFlags: ["--encoding=UTF8", "--locale=C"] });
if (!existsSync("./.pg/PG_VERSION")) await pg.initialise();
await pg.start();
try { await pg.createDatabase("pyra"); } catch { /* already exists */ }
console.log(url);
process.on("SIGINT", async () => { await pg.stop(); process.exit(0); });
