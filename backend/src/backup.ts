import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { createReadStream, createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { finished, pipeline } from "node:stream/promises";
import { createGunzip, createGzip } from "node:zlib";
import pg from "pg";
import { migrate, pool, q } from "./db.js";

/**
 * A copy of every row, read in one snapshot, in a file that any PostgreSQL can take back. No outside program is needed.
 * With a key it is encrypted, and a changed or cut file is refused when it is read.
 */
export interface Manifest { at: string; file: string; bytes: number; sha256: string; encrypted: boolean; migrations: string[]; tables: Record<string, { rows: number; sum: string }> }

const keyOf = (hex?: string) => { if (!hex) return null; if (!/^[0-9a-fA-F]{64}$/.test(hex)) throw new Error("BACKUP_KEY must be 64 hex characters"); return Buffer.from(hex, "hex"); };
const MAGIC = Buffer.from("PYRABAK1"), ident = (s: string) => `"${s.replaceAll('"', '""')}"`;
/** Order does not matter and any changed value does. */
const SUM = (t: string) => `SELECT count(*)::int AS rows, COALESCE(sum(('x' || substr(md5(to_jsonb(x)::text), 1, 15))::bit(60)::bigint), 0)::text AS sum FROM pyra.${ident(t)} x`;

/** Tables so that each comes after the ones it points to. */
async function ordered(c: pg.ClientBase): Promise<string[]> {
  const all = (await c.query("SELECT c.relname AS t FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'pyra' AND c.relkind = 'r' ORDER BY 1")).rows.map((r) => r.t as string);
  const needs = new Map<string, Set<string>>(all.map((t) => [t, new Set()]));
  for (const r of (await c.query("SELECT a.relname AS t, b.relname AS f FROM pg_constraint k JOIN pg_class a ON a.oid = k.conrelid JOIN pg_class b ON b.oid = k.confrelid JOIN pg_namespace n ON n.oid = a.relnamespace WHERE k.contype = 'f' AND n.nspname = 'pyra' AND a.oid <> b.oid")).rows) needs.get(r.t)!.add(r.f);
  const out: string[] = [];
  while (out.length < all.length) {
    const next = all.filter((t) => !out.includes(t) && [...needs.get(t)!].every((f) => out.includes(f)));
    if (!next.length) throw new Error("tables point at each other, so there is no order to restore them in");
    out.push(...next);
  }
  return out;
}

export async function backup(dir: string, o: { key?: string; keep?: number } = {}): Promise<Manifest> {
  const key = keyOf(o.key);
  mkdirSync(dir, { recursive: true });
  const at = new Date(), name = `pyra-${at.toISOString().replace(/[:.]/g, "-")}.bak`, tmp = join(dir, `${name}.part`);
  const c = await pool.connect();
  try {
    await c.query("SET statement_timeout = 0");
    await c.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const tables = await ordered(c), sums: Manifest["tables"] = {};
    const migrations = (await c.query("SELECT name FROM pyra.schema_migrations ORDER BY name")).rows.map((r) => r.name as string);
    const iv = randomBytes(12), cipher = key ? createCipheriv("aes-256-gcm", key, iv) : null, gz = createGzip(), file = createWriteStream(tmp, { mode: 0o600 });
    file.write(Buffer.concat([MAGIC, Buffer.from([key ? 1 : 0]), key ? iv : Buffer.alloc(0)]));
    let failed: Error | null = null;
    const done = (cipher ? pipeline(gz, cipher, file, { end: false }) : pipeline(gz, file, { end: false })).catch((e: Error) => { failed = e; });
    const put = async (l: string) => { if (failed) throw failed; if (!gz.write(l + "\n")) await new Promise((r) => gz.once("drain", r)); };
    for (const t of tables) {
      sums[t] = (await c.query(SUM(t))).rows[0];
      await put(JSON.stringify({ table: t }));
      await c.query(`DECLARE rows NO SCROLL CURSOR FOR SELECT to_jsonb(x)::text AS j FROM pyra.${ident(t)} x`);
      for (;;) { const r = (await c.query("FETCH 500 FROM rows")).rows; if (!r.length) break; for (const x of r) await put(x.j); }
      await c.query("CLOSE rows");
    }
    gz.end();
    await done;
    if (failed) throw failed;
    if (cipher) file.write(cipher.getAuthTag());
    file.end(); await finished(file);
    await c.query("ROLLBACK");
    renameSync(tmp, join(dir, name));
    const sha256 = await hashFile(join(dir, name));
    const m: Manifest = { at: at.toISOString(), file: name, bytes: statSync(join(dir, name)).size, sha256, encrypted: !!key, migrations, tables: sums };
    writeFileSync(join(dir, `${name}.json`), JSON.stringify(m, null, 1), { mode: 0o600 });
    const old = readdirSync(dir).filter((f) => /^pyra-.*\.bak$/.test(f)).sort().slice(0, -(o.keep ?? 14));
    for (const f of old) for (const x of [f, `${f}.json`]) rmSync(join(dir, x), { force: true });
    await q("INSERT INTO heartbeats (name, at, info) VALUES ('backup', now(), $1) ON CONFLICT (name) DO UPDATE SET at = now(), info = $1", [JSON.stringify({ ok: true, file: name, bytes: m.bytes, encrypted: m.encrypted })]);
    return m;
  } catch (e) {
    await c.query("ROLLBACK").catch(() => {});
    rmSync(tmp, { force: true });
    await q("INSERT INTO heartbeats (name, at, info) VALUES ('backup', now(), $1) ON CONFLICT (name) DO UPDATE SET info = $1", [JSON.stringify({ ok: false, error: (e as Error).message.split("\n")[0] })]).catch(() => {});
    throw e;
  } finally {
    await c.query("RESET statement_timeout").catch(() => {});
    c.release();
  }
}
async function hashFile(f: string) { const h = createHash("sha256"); for await (const b of createReadStream(f)) h.update(b as Buffer); return h.digest("hex"); }

/** Once a day, and again an hour after one that failed. */
export async function backupDue(dir: string, o: { key?: string; keep?: number }): Promise<Manifest | null> {
  const last = (await q<{ at: string; info: { ok?: boolean } }>("SELECT at, info FROM heartbeats WHERE name = 'backup'"))[0];
  if (last?.info.ok && Date.now() - new Date(last.at).getTime() < 24 * 3_600_000) return null;
  return backup(dir, o);
}

/** Fills an empty database and then compares every table with what was written down. Refuses one that holds anybody's data. */
export async function restore(path: string, o: { key?: string } = {}): Promise<Manifest> {
  const m = JSON.parse(readFileSync(`${path}.json`, "utf8")) as Manifest;
  if (!existsSync(path)) throw new Error("no such backup");
  if ((await hashFile(path)) !== m.sha256) throw new Error("the file is not the one its manifest describes");
  await migrate();
  if ((await q("SELECT 1 FROM users LIMIT 1")).length || (await q("SELECT 1 FROM ledger LIMIT 1")).length) throw new Error("that database already holds data, so nothing was restored");
  const head = readFileSync(path).subarray(0, 21), encrypted = head[8] === 1;
  if (!head.subarray(0, 8).equals(MAGIC)) throw new Error("not a PYRA backup");
  const key = keyOf(o.key), size = statSync(path).size;
  if (encrypted && !key) throw new Error("this backup is encrypted, so BACKUP_KEY is needed");
  const c = await pool.connect();
  try {
    await c.query("SET statement_timeout = 0");
    await c.query("BEGIN");
    const here = (await c.query("SELECT name FROM schema_migrations ORDER BY name")).rows.map((r) => r.name as string);
    if (m.migrations.some((x) => !here.includes(x))) throw new Error("the backup was made by a newer version of PYRA");
    const tables = await ordered(c), skip = new Set(["schema_migrations"]);
    for (const t of [...tables].reverse()) if (!skip.has(t)) await c.query(`DELETE FROM ${ident(t)}`);
    const raw = createReadStream(path, { start: encrypted ? 21 : 9, end: encrypted ? size - 17 : size - 1 });
    const gunzip = createGunzip();
    if (encrypted) {
      const tag = readFileSync(path).subarray(size - 16), d = createDecipheriv("aes-256-gcm", key!, head.subarray(9, 21));
      d.setAuthTag(tag);
      d.on("error", () => gunzip.destroy(new Error("the key is wrong or the file was changed")));
      raw.pipe(d).pipe(gunzip);
    } else raw.pipe(gunzip);
    let table = "", cols = "", rows: string[] = [];
    const flush = async () => {
      if (rows.length && !skip.has(table)) await c.query(`INSERT INTO ${ident(table)} (${cols}) OVERRIDING SYSTEM VALUE SELECT ${cols} FROM jsonb_populate_recordset(NULL::pyra.${ident(table)}, $1::jsonb)`, [`[${rows.join(",")}]`]);
      rows = [];
    };
    const errors = new Promise<never>((_, no) => gunzip.once("error", no));
    errors.catch(() => {});
    const read = (async () => {
      for await (const l of createInterface({ input: gunzip, crlfDelay: Infinity })) {
        const t = /^\{"table":"([a-z0-9_]+)"\}$/.exec(l)?.[1];
        if (t) {
          await flush(); table = t;
          cols = (await c.query("SELECT column_name AS c FROM information_schema.columns WHERE table_schema = 'pyra' AND table_name = $1 AND is_generated = 'NEVER' ORDER BY ordinal_position", [t])).rows.map((r) => ident(r.c)).join(",");
          if (!cols) throw new Error(`there is no table ${t} here`);
        } else { rows.push(l); if (rows.length >= 200) await flush(); }
      }
      await flush();
    })();
    await Promise.race([read, errors]);
    for (const r of (await c.query("SELECT table_name AS t, column_name AS c, pg_get_serial_sequence('pyra.' || quote_ident(table_name), column_name) AS s FROM information_schema.columns WHERE table_schema = 'pyra'")).rows) if (r.s) await c.query(`SELECT setval('${r.s}', COALESCE((SELECT max(${ident(r.c)}) FROM ${ident(r.t)}), 0) + 1, false)`);
    // A backup from before a migration has fewer columns, so only what it knew can be compared.
    const same = m.migrations.length === here.length;
    for (const [t, want] of Object.entries(m.tables)) {
      if (skip.has(t)) continue;
      const got = (await c.query(SUM(t))).rows[0];
      if (got.rows !== want.rows || (same && got.sum !== want.sum)) throw new Error(`${t} does not match the backup, so nothing was kept`);
    }
    await c.query("COMMIT");
    return m;
  } catch (e) { await c.query("ROLLBACK").catch(() => {}); throw e; } finally { await c.query("RESET statement_timeout").catch(() => {}); c.release(); }
}
