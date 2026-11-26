/** npm run backup [directory] */
import { backup } from "../src/backup.js";
import { env } from "../src/config.js";
import { pool } from "../src/db.js";
const dir = process.argv[2] ?? env.BACKUP_DIR ?? "backups";
try { const m = await backup(dir, { key: env.BACKUP_KEY, keep: env.BACKUP_KEEP }); console.log(`${dir}/${m.file}, ${(m.bytes / 1e6).toFixed(2)} MB, ${Object.values(m.tables).reduce((s, t) => s + t.rows, 0)} rows, ${m.encrypted ? "encrypted" : "NOT encrypted: set BACKUP_KEY"}`); }
catch (e) { console.error("Backup failed:", (e as Error).message); process.exitCode = 1; }
await pool.end();
