import { migrate, pool } from "./db.js";

const ran = await migrate();
console.log(ran.length ? `applied: ${ran.join(", ")}` : "schema is up to date");
await pool.end();
