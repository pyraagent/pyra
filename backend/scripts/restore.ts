/** npm run restore <file>. DATABASE_URL must name an empty database. Stop the API and worker first. */
import { restore } from "../src/backup.js";
import { env } from "../src/config.js";
import { pool } from "../src/db.js";
if (!process.argv[2]) { console.error("Say which file to restore."); process.exit(1); }
try { const m = await restore(process.argv[2], { key: env.BACKUP_KEY }); console.log(`Restored ${Object.values(m.tables).reduce((s, t) => s + t.rows, 0)} rows from ${m.at}. Every table matches the backup.`); }
catch (e) { console.error("Nothing was restored:", (e as Error).message); process.exitCode = 1; }
await pool.end();
