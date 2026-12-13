// Daily backups: every table of Bagman's (public schema) plus who can sign in (auth.users), as one gzipped JSON file,
// and restoring one.
const { gzipSync, gunzipSync } = require("node:zlib");
const { readdirSync, readFileSync, writeFileSync, unlinkSync, mkdirSync, renameSync, copyFileSync, existsSync } = require("node:fs");
const { dirname, join } = require("node:path");

const AUTH_TABLES = ["auth.users"];
// Backups made before the rename say app "broke" and are named broke-YYYY-MM-DD; they still restore and still count
// toward the 14 kept. The one place the old name stays on purpose.
const LEGACY_APP_TAGS = ["bagman", "broke"];
const BACKUP_FILE = /^(?:bagman|broke)-(\d{4}-\d{2}-\d{2})\.json\.gz$/;

async function publicTables(client) {
  const { rows } = await client.query(
    `select format('%I.%I', table_schema, table_name) as t from information_schema.tables
      where table_schema = 'public' and table_type = 'BASE TABLE' order by table_name`,
  );
  return rows.map((r) => r.t);
}

async function exportData(client) {
  const tables = {};
  for (const t of [...AUTH_TABLES, ...(await publicTables(client))]) {
    const { rows } = await client.query(`select coalesce(json_agg(row_to_json(x) order by row_to_json(x)::text), '[]'::json) as rows from ${t} x`);
    tables[t] = rows[0].rows;
  }
  return { app: "bagman", format: 1, created_at: new Date().toISOString(), tables };
}

// Columns that can take a value: not generated. Identity columns get OVERRIDING SYSTEM VALUE.
async function writableColumns(client, table) {
  const [schema, name] = table.split(".");
  const { rows } = await client.query(
    `select a.attname as col, a.attidentity as ident from pg_attribute a
       join pg_class c on c.oid = a.attrelid join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = $1 and c.relname = $2 and a.attnum > 0 and not a.attisdropped and a.attgenerated = ''`,
    [schema, name],
  );
  return rows;
}

// Replaces what's in the database with the file's rows. Run by the database owner, after the app's migrations.
// Only columns both sides have are copied, so an older backup fits a newer database.
async function importData(client, data) {
  if (!LEGACY_APP_TAGS.includes(data?.app) || data.format !== 1 || typeof data.tables !== "object") throw new Error("That isn't a Bagman backup.");
  const present = new Set([...AUTH_TABLES, ...(await publicTables(client))]);
  const tables = Object.keys(data.tables).filter((t) => present.has(t));
  const counts = {};
  await client.query("begin");
  try {
    await client.query("set local session_replication_role = replica"); // keys and triggers off while rows go in
    // Built-in categories this version's migrations added (Subscriptions, say) stay, even when the file is from an
    // older Bagman that doesn't have them.
    const builtIns = present.has("public.categories") ? (await client.query("select * from public.categories where user_id is null")).rows : [];
    for (const t of present) if (t !== "public.schema_migrations") await client.query(`delete from ${t}`);
    // Sign-ins don't move: whoever opens the app is signed in again.
    for (const t of ["auth.refresh_tokens", "auth.one_time_tokens", "auth.sessions"])
      if ((await client.query("select to_regclass($1) is not null as ok", [t])).rows[0].ok) await client.query(`delete from ${t}`);
    for (const t of tables) {
      if (t === "public.schema_migrations") continue; // the app's own migrations decide this
      const rows = data.tables[t];
      if (!Array.isArray(rows) || !rows.length) { counts[t] = 0; continue; }
      const have = new Set(Object.keys(rows[0]));
      const cols = (await writableColumns(client, t)).filter((c) => have.has(c.col));
      if (!cols.length) continue;
      const list = cols.map((c) => `"${c.col.replace(/"/g, '""')}"`).join(", ");
      const override = cols.some((c) => c.ident === "a") ? " overriding system value" : "";
      for (let i = 0; i < rows.length; i += 500) {
        await client.query(`insert into ${t} (${list})${override} select ${list} from json_populate_recordset(null::${t}, $1::json)`, [JSON.stringify(rows.slice(i, i + 500))]);
      }
      counts[t] = rows.length;
    }
    if (builtIns.length)
      await client.query(
        `insert into public.categories select b.* from json_populate_recordset(null::public.categories, $1::json) b
          where not exists (select 1 from public.categories c where c.user_id is null and c.key = b.key)
            and not exists (select 1 from public.categories c where c.id = b.id)`,
        [JSON.stringify(builtIns)],
      );
    // Sequences carry on after the highest id that came in.
    const { rows: seqs } = await client.query(
      `select format('%I.%I', n.nspname, c.relname) as tbl, a.attname as col, pg_get_serial_sequence(format('%I.%I', n.nspname, c.relname), a.attname) as seq
         from pg_attribute a join pg_class c on c.oid = a.attrelid join pg_namespace n on n.oid = c.relnamespace
        where n.nspname in ('public', 'auth') and c.relkind = 'r' and a.attnum > 0 and pg_get_serial_sequence(format('%I.%I', n.nspname, c.relname), a.attname) is not null`,
    );
    for (const s of seqs) await client.query(`select setval($1, coalesce((select max("${s.col.replace(/"/g, '""')}") from ${s.tbl}), 0) + 1, false)`, [s.seq]);
    await client.query("commit");
  } catch (e) {
    await client.query("rollback").catch(() => {});
    throw e;
  }
  return counts;
}

const pack = (data) => gzipSync(Buffer.from(JSON.stringify(data)));
const unpack = (buf) => JSON.parse(gunzipSync(buf).toString("utf8"));

// Receipt files (photos, PDFs, kept emails) aren't in the database: each backup also copies any new ones into
// backups/receipts. They're named by their SHA-256, so a file is copied once and never changes.
const RECEIPT_FILE = /^[0-9a-f]{64}\.(pdf|jpg|png|webp|heic|html)$/;
function mirrorReceipts(from, to) {
  let names;
  try { names = readdirSync(from); } catch { return 0; }
  let n = 0;
  for (const f of names) {
    if (!RECEIPT_FILE.test(f) || existsSync(join(to, f))) continue;
    mkdirSync(to, { recursive: true });
    copyFileSync(join(from, f), join(to, `${f}.tmp`));
    renameSync(join(to, `${f}.tmp`), join(to, f));
    n++;
  }
  return n;
}

// One backup a day in dir, the newest `keep` kept. Returns the file written, or null when today's is done.
async function dailyBackup(pool, dir, { keep = 14, now = new Date(), force = false, receipts = null } = {}) {
  mkdirSync(dir, { recursive: true });
  if (receipts) mirrorReceipts(receipts, join(dir, "receipts"));
  const day = now.toISOString().slice(0, 10);
  const name = `bagman-${day}.json.gz`;
  // Oldest first by date, whichever name the file has.
  const files = () => readdirSync(dir).filter((f) => BACKUP_FILE.test(f)).sort((a, b) => a.match(BACKUP_FILE)[1].localeCompare(b.match(BACKUP_FILE)[1]) || a.localeCompare(b));
  if (!force && files().some((f) => f.match(BACKUP_FILE)[1] === day)) return null;
  const client = await pool.connect();
  let data;
  try {
    await client.query("begin isolation level repeatable read read only"); // one consistent moment
    data = await exportData(client);
    await client.query("commit");
  } finally {
    client.release();
  }
  const path = join(dir, name);
  writeFileSync(`${path}.tmp`, pack(data), { mode: 0o600 });
  renameSync(`${path}.tmp`, path);
  for (const old of files().slice(0, -keep)) unlinkSync(join(dir, old));
  return path;
}

// receipts: the data folder's receipts/; files the backup folder has and it doesn't are put back.
async function restoreFile(pool, path, { receipts = null } = {}) {
  if (receipts) mirrorReceipts(join(dirname(path), "receipts"), receipts);
  const client = await pool.connect();
  try {
    return await importData(client, unpack(readFileSync(path)));
  } finally {
    client.release();
  }
}

module.exports = { exportData, importData, dailyBackup, restoreFile, mirrorReceipts, pack, unpack };
