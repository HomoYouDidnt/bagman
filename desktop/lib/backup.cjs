// Daily backups: every table of Bagman's (public schema) plus who can sign in (auth.users), as one gzipped JSON file,
// and restoring one.
const { gzipSync, gunzipSync } = require("node:zlib");
const { readdirSync, readFileSync, unlinkSync, mkdirSync, renameSync, copyFileSync, existsSync, statSync } = require("node:fs");
const { basename, dirname, join } = require("node:path");
const { durableWrite } = require("./config.cjs");

const AUTH_TABLES = ["auth.users"];
// Backups made before the rename say app "broke" and are named broke-YYYY-MM-DD; they still restore and still count
// toward the 14 kept. The one place the old name stays on purpose.
const LEGACY_APP_TAGS = ["bagman", "broke"];
// bagman-<day>T<hhmmss>.json.gz is a second backup that day, made by Back up now (or before an update) when today's
// held far more transactions (dailyBackup).
const BACKUP_FILE = /^(?:bagman|broke)-(\d{4}-\d{2}-\d{2})(?:T(\d{6}))?\.json\.gz$/;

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
// Every backup Bagman has made lists each of its tables, empty or not, as a list of rows, and has these: a file that
// doesn't is cut down or hand-edited, and putting it back would replace everything with nothing.
const CORE_TABLES = ["auth.users", "public.accounts", "public.categories", "public.transactions"];
function checkBackup(data) {
  if (!LEGACY_APP_TAGS.includes(data?.app) || typeof data.tables !== "object" || !data.tables || Array.isArray(data.tables)) throw new Error("That isn't a Bagman backup.");
  if (Number.isInteger(data.format) && data.format > 1) throw Object.assign(new Error("This backup is from a newer Bagman than this one. Update Bagman, then restore it."), { code: "BACKUP_NEWER" });
  if (data.format !== 1) throw new Error("That isn't a Bagman backup.");
  const odd = Object.keys(data.tables).find((t) => !Array.isArray(data.tables[t]) || data.tables[t].some((r) => !r || typeof r !== "object" || Array.isArray(r)));
  const missing = CORE_TABLES.filter((t) => !(t in data.tables));
  if (odd || missing.length) throw Object.assign(new Error(`That isn't a whole Bagman backup: part of it is missing or damaged (${odd ? `${odd} isn't a list of rows` : `no ${missing.join(", ")}`}).`), { code: "BACKUP_BROKEN" });
  return data;
}

// With keys off while rows go in, nothing stops a row that points at nothing: a transaction of someone the file doesn't
// have, say. Every foreign key is checked before the rows are kept; one that doesn't hold and nothing is kept.
async function checkKeys(client) {
  const { rows: keys } = await client.query(
    `select format('%I.%I', cn.nspname, c.relname) as child, format('%I.%I', pn.nspname, p.relname) as parent,
       array(select format('%I', a.attname) from unnest(k.conkey) with ordinality x(n, i) join pg_attribute a on a.attrelid = k.conrelid and a.attnum = x.n order by x.i) as cols,
       array(select format('%I', a.attname) from unnest(k.confkey) with ordinality x(n, i) join pg_attribute a on a.attrelid = k.confrelid and a.attnum = x.n order by x.i) as refs
       from pg_constraint k join pg_class c on c.oid = k.conrelid join pg_namespace cn on cn.oid = c.relnamespace
       join pg_class p on p.oid = k.confrelid join pg_namespace pn on pn.oid = p.relnamespace
      where k.contype = 'f' and cn.nspname in ('public', 'auth') order by 1, 2`,
  );
  for (const k of keys) {
    const set = k.cols.map((c) => `x.${c} is not null`).join(" and ");
    const on = k.cols.map((c, i) => `p.${k.refs[i]} = x.${c}`).join(" and ");
    const { rows } = await client.query(`select count(*)::int as n from ${k.child} x where ${set} and not exists (select 1 from ${k.parent} p where ${on})`);
    if (rows[0].n) throw Object.assign(new Error(`This backup's rows don't hold together: ${rows[0].n} in ${k.child} belong to ${k.parent === "auth.users" ? "someone" : "a row"} the backup doesn't have (${k.parent}).`), { code: "BACKUP_BROKEN" });
  }
}

async function importData(client, data) {
  checkBackup(data);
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
    await checkKeys(client);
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
// backups/receipts. They're named by their SHA-256, so a file is copied once and never changes. A file that can't be
// copied is logged and skipped, so one bad file can't stop the rest, or the backup.
const RECEIPT_FILE = /^[0-9a-f]{64}\.(pdf|jpg|png|webp|heic|html)$/;
function mirrorReceipts(from, to, onLog = () => {}) {
  let names;
  try { names = readdirSync(from); } catch { return 0; }
  let n = 0;
  for (const f of names) {
    if (!RECEIPT_FILE.test(f) || existsSync(join(to, f))) continue;
    try {
      mkdirSync(to, { recursive: true });
      copyFileSync(join(from, f), join(to, `${f}.tmp`));
      renameSync(join(to, `${f}.tmp`), join(to, f));
      n++;
    } catch (e) {
      try { unlinkSync(join(to, `${f}.tmp`)); } catch {}
      onLog(`[backup] couldn't copy receipt ${f}: ${e.code ?? e.message}`);
    }
  }
  return n;
}

// The copy of what's there now that a restore makes first. Not one of the daily 14; the newest SAFETY_KEEP are kept.
const SAFETY_FILE = /^bagman-(\d{4}-\d{2}-\d{2})T(\d{6})-before-restore\.json\.gz$/;
const SAFETY_KEEP = 5;
const MONTHS_KEPT = 6;
// A daily backup with fewer than half the transactions of an older one (that had at least this many) keeps the older
// one from being pruned: an empty database (db/ gone, initdb'd again) would otherwise clear every good backup in 14 days.
const DROP_MIN = 20;

// Every backup in dir, newest first: { name, path, day, time, kind: "daily" | "safety" }. time: "hhmmss" (UTC) for a
// second backup in a day or a safety copy, else null.
function listBackups(dir) {
  let names;
  try { names = readdirSync(dir); } catch { return []; }
  const out = [];
  for (const name of names) {
    const d = name.match(BACKUP_FILE), sf = name.match(SAFETY_FILE);
    if (d) out.push({ name, path: join(dir, name), day: d[1], time: d[2] ?? null, kind: "daily", key: `${d[1]}T${d[2] ?? ""}` });
    else if (sf) out.push({ name, path: join(dir, name), day: sf[1], time: sf[2], kind: "safety", key: `${sf[1]}T${sf[2]}` });
  }
  const mtime = (p) => { try { return statSync(p).mtimeMs; } catch { return 0; } };
  return out.sort((a, b) => b.day.localeCompare(a.day) || mtime(b.path) - mtime(a.path) || b.key.localeCompare(a.key)).map(({ key, ...b }) => b);
}

// How many transactions a backup holds. Kept in memory by file size and time, so a file is read once.
const counted = new Map();
function backupTransactions(path) {
  const st = statSync(path);
  const was = counted.get(path);
  if (was && was.size === st.size && was.mtimeMs === st.mtimeMs) return was.n;
  const rows = unpack(readFileSync(path)).tables?.["public.transactions"];
  const n = Array.isArray(rows) ? rows.length : 0;
  counted.set(path, { size: st.size, mtimeMs: st.mtimeMs, n });
  return n;
}
const knownTransactions = (path) => counted.get(path)?.n ?? null;

function writeBackup(path, data) {
  durableWrite(path, pack(data));
  const rows = data.tables?.["public.transactions"];
  counted.set(path, { ...statOf(path), n: Array.isArray(rows) ? rows.length : 0 });
  return counted.get(path).n;
}

// Leftovers from a backup that was cut off (power cut, Bagman killed): run at start, before any backup.
function cleanLeftovers(dir) {
  let n = 0;
  for (const [d, re] of [[dir, /\.json\.gz\.tmp$/], [join(dir, "receipts"), /\.tmp$/]]) {
    let names = [];
    try { names = readdirSync(d); } catch {}
    for (const f of names) if (re.test(f)) { try { unlinkSync(join(d, f)); n++; } catch {} }
  }
  return n;
}

// A file that can't be deleted now (held open, EPERM) is left for the next prune; the backup just written still counts.
function remove(b, onLog) {
  try {
    unlinkSync(b.path);
    return true;
  } catch (e) {
    onLog(`[backup] couldn't delete old backup ${b.name}: ${e.code ?? e.message}`);
    return false;
  }
}

const monthIndex = (day) => Number(day.slice(0, 4)) * 12 + Number(day.slice(5, 7)) - 1;

// Which daily backups go: past the newest `keep`, except the first of each of the last MONTHS_KEPT months, and except
// any that holds far more transactions than the one just made. Returns { gone, held }.
function pruneDaily(dir, { keep, now, newCount, onLog = () => {} }) {
  const daily = listBackups(dir).filter((b) => b.kind === "daily").reverse(); // oldest first
  const firsts = new Set();
  const seen = new Set();
  for (const b of daily) {
    const m = b.day.slice(0, 7);
    if (seen.has(m)) continue;
    seen.add(m);
    if (monthIndex(now.toISOString().slice(0, 10)) - monthIndex(b.day) < MONTHS_KEPT) firsts.add(b.name);
  }
  const gone = [], held = [];
  for (const b of daily.slice(0, Math.max(0, daily.length - keep))) {
    if (firsts.has(b.name)) continue;
    let n;
    try { n = backupTransactions(b.path); } catch (e) {
      // Can't tell what it holds, so it isn't the one to delete.
      onLog(`[backup] couldn't read ${b.name} (${e.code ?? e.message}); keeping it`);
      continue;
    }
    if (n >= DROP_MIN && newCount < n * 0.5) { held.push({ name: b.name, transactions: n }); continue; }
    if (remove(b, onLog)) gone.push(b.name);
  }
  for (const b of listBackups(dir).filter((x) => x.kind === "safety").slice(SAFETY_KEEP)) remove(b, onLog);
  return { gone, held };
}

// One backup a day in dir, the newest `keep` kept (plus the first of each recent month). Returns the file written,
// or null when today's is done. The database goes first; receipts are copied after, file by file.
// onHeld({ held, newCount }): older backups were kept back because today's has far fewer transactions.
async function dailyBackup(pool, dir, { keep = 14, now = new Date(), force = false, receipts = null, onLog = () => {}, onHeld = () => {} } = {}) {
  mkdirSync(dir, { recursive: true });
  const day = now.toISOString().slice(0, 10);
  const name = `bagman-${day}.json.gz`;
  if (!force && listBackups(dir).some((b) => b.kind === "daily" && b.day === day)) return null;
  const data = await exportConsistent(pool);
  let path = join(dir, name);
  // A forced backup (Back up now, before an update) on a day that already has one doesn't replace it with one that holds
  // far fewer transactions (the database came back empty, say): it's saved beside it, under the time.
  if (existsSync(path)) {
    const rows = data.tables?.["public.transactions"];
    const n = Array.isArray(rows) ? rows.length : 0;
    let had = null;
    try { had = backupTransactions(path); } catch (e) { onLog(`[backup] couldn't read today's ${name} (${e.code ?? e.message}); keeping it`); }
    if (had === null || (had >= DROP_MIN && n < had * 0.5)) {
      path = join(dir, `bagman-${day}T${now.toISOString().slice(11, 19).replace(/:/g, "")}.json.gz`);
      if (had !== null) onLog(`[backup] today's ${name} has ${had} transactions, far more than this one (${n}); kept it and saved this one as ${basename(path)}`);
    }
  }
  const newCount = writeBackup(path, data);
  const { held } = pruneDaily(dir, { keep, now, newCount, onLog });
  if (held.length) {
    onLog(`[backup] kept ${held.length} older backup(s) with far more transactions than today's (${newCount}): ${held.map((h) => `${h.name} ${h.transactions}`).join(", ")}`);
    onHeld({ held, newCount });
  }
  if (receipts) mirrorReceipts(receipts, join(dir, "receipts"), onLog);
  return path;
}

const statOf = (p) => { const st = statSync(p); return { size: st.size, mtimeMs: st.mtimeMs }; };

async function exportConsistent(pool) {
  const client = await pool.connect();
  try {
    await client.query("begin isolation level repeatable read read only"); // one consistent moment
    const data = await exportData(client);
    await client.query("commit");
    return data;
  } finally {
    client.release();
  }
}

// A copy of what's in the database now, before a restore replaces it. Named so it's never one of the daily 14.
async function safetyBackup(pool, dir, now = new Date()) {
  mkdirSync(dir, { recursive: true });
  const iso = now.toISOString();
  const path = join(dir, `bagman-${iso.slice(0, 10)}T${iso.slice(11, 19).replace(/:/g, "")}-before-restore.json.gz`);
  writeBackup(path, await exportConsistent(pool));
  return path;
}

// Said at most once a day when no backup has worked for `days` days. told: the day it was last said.
function overdueNote({ lastBackup, backupFailingSince, told } = {}, now = new Date(), days = 3) {
  const since = Date.parse(lastBackup ?? backupFailingSince ?? "");
  if (!Number.isFinite(since) || now - since < days * 864e5) return null;
  const today = now.toISOString().slice(0, 10);
  if (told === today) return null;
  const when = (t) => new Date(t).toLocaleDateString("en-US", { month: "short", day: "numeric" });
  return {
    day: today,
    title: `Bagman hasn't backed up for ${Math.floor((now - since) / 864e5)} days`,
    body: `${lastBackup ? `The last backup that worked was on ${when(since)}.` : "No backup has worked yet."} Bagman keeps trying every few hours. The log says why it fails.`,
  };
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

module.exports = { checkBackup, exportData, importData, dailyBackup, restoreFile, mirrorReceipts, pack, unpack, listBackups, backupTransactions, knownTransactions, cleanLeftovers, safetyBackup, overdueNote, BACKUP_FILE, SAFETY_FILE };
