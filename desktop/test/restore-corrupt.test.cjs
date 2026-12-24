// Restoring a backup that's wrong (lib/restore.cjs, lib/backup.cjs) on a real database full of made-up data: cut short,
// not JSON, empty, from a newer Bagman, missing tables, a table that isn't a list, rows of a person who isn't in it,
// and a file that goes away partway. Each time the data that was there survives and Bagman runs on it, or the backup
// is what's there once it says it restored.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { mkdtempSync, mkdirSync, rmSync, chmodSync, writeFileSync, readFileSync, unlinkSync, existsSync } = require("node:fs");
const { gzipSync } = require("node:zlib");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { execFileSync } = require("node:child_process");
const { startDb } = require("../lib/db.cjs");
const { exportData, pack } = require("../lib/backup.cjs");
const { restoreBackup, migrationNames } = require("../lib/restore.cjs");
const { seed, UID } = require("./fixtures/upgrade-seed.cjs");

const root = join(__dirname, "..", "..");
const all = migrationNames(root);
const migrate = (url, only) =>
  execFileSync(process.execPath, ["--no-warnings", join(__dirname, "fixtures", "run-migrations.mjs")], { cwd: root, env: { ...process.env, SUPABASE_DB_URL: url, ...(only ? { BAGMAN_MIGRATE_ONLY: only.join(",") } : {}) }, stdio: "pipe" });

let base, dataDir, running = null, good, live;
let stops = 0;
const start = async ({ migrateOnly }) => {
  const db = await startDb({ dir: join(dataDir, "db"), port: 54413, password: "pw-corrupt", authenticatorPassword: "auth-pw", backupsDir: join(dataDir, "backups") });
  migrate(db.url, migrateOnly);
  running = { pool: db.pool, migrations: { ok: true }, stop: db.stop, restartApp: async ({ migrateOnly: m }) => migrate(db.url, m) };
  return running;
};
const stop = async () => { stops++; await running?.stop(); running = null; };
const counts = async (pool) => {
  const { rows } = await pool.query(`select (select count(*)::int from public.transactions) t, (select count(*)::int from public.accounts) a,
    (select count(*)::int from auth.users where id = $1) me, (select count(*)::int from public.planned) p`, [UID]);
  return rows[0];
};

before(async () => {
  base = mkdtempSync(join(tmpdir(), "bagman-rcorrupt-"));
  chmodSync(base, 0o777);
  dataDir = join(base, "data");
  mkdirSync(dataDir, { recursive: true });
  chmodSync(dataDir, 0o777);
  const s = await start({ migrateOnly: null });
  await seed(s.pool);
  const c = await s.pool.connect();
  try { good = await exportData(c); } finally { c.release(); }
  live = await counts(s.pool);
  assert.ok(live.t > 300 && live.me === 1);
});
after(async () => { await running?.stop(); rmSync(base, { recursive: true, force: true }); });

const file = (name, bytes) => { const p = join(base, name); writeFileSync(p, bytes); return p; };
const restore = (path, extra = {}) => restoreBackup({ file: path, dataDir, migrations: all, pool: running?.pool ?? null, stop, start, ...extra }).catch((e) => e);
const copy = () => JSON.parse(JSON.stringify(good));

// Refused before anything stopped, and the data is as it was.
async function refused(path, why) {
  const was = stops;
  const e = await restore(path);
  assert.ok(e instanceof Error && e.refused, `refused: ${e?.message ?? "it restored"}`);
  assert.match(e.message, why);
  assert.equal(stops, was, "Bagman wasn't stopped");
  assert.deepEqual(await counts(running.pool), live, "the data is as it was");
}

test("a backup cut short, not JSON inside, or empty is refused before anything stops", async () => {
  const whole = pack(good);
  await refused(file("cut.json.gz", whole.subarray(0, Math.floor(whole.length / 2))), /isn't a Bagman backup/);
  await refused(file("not-json.json.gz", gzipSync(Buffer.from('{"app":"bagman","format":1,"tables":{"auth.users":[{"id":'))), /isn't a Bagman backup/);
  await refused(file("empty.json.gz", Buffer.alloc(0)), /isn't a Bagman backup/);
  await refused(file("plain.json.gz", Buffer.from(JSON.stringify(good))), /isn't a Bagman backup/); // not gzipped
});

test("a backup from a newer Bagman is refused, and says so", async () => {
  await refused(file("format-2.json.gz", pack({ ...copy(), format: 2 })), /newer Bagman/);
  const newer = copy();
  newer.tables["public.schema_migrations"].push({ name: "0099_made_up_future.sql", applied_at: "2027-03-01T00:00:00Z" });
  await refused(file("newer.json.gz", pack(newer)), /newer Bagman/);
});

test("a backup missing its tables, or with a table that isn't a list, is refused rather than restored as nothing", async () => {
  await refused(file("missing.json.gz", pack({ ...good, tables: { "auth.users": good.tables["auth.users"], "public.schema_migrations": good.tables["public.schema_migrations"] } })), /isn't a whole Bagman backup/);
  const gone = copy();
  delete gone.tables["public.transactions"];
  await refused(file("no-transactions.json.gz", pack(gone)), /isn't a whole Bagman backup/);
  const odd = copy();
  odd.tables["public.transactions"] = { rows: odd.tables["public.transactions"] };
  await refused(file("not-a-list.json.gz", pack(odd)), /isn't a whole Bagman backup/);
  const nulls = copy();
  nulls.tables["public.accounts"] = null;
  await refused(file("null-table.json.gz", pack(nulls)), /isn't a whole Bagman backup/);
});

test("a backup whose rows belong to someone it doesn't have doesn't go in; Bagman starts again on the data that was there", async () => {
  const other = copy();
  other.tables["auth.users"] = [{ ...other.tables["auth.users"][0], id: "0c0c0c0c-1111-4222-8333-444444444449", email: "someone-else@bagman.test" }];
  const e = await restore(file("other-user.json.gz", pack(other)));
  assert.ok(e instanceof Error, "not restored");
  assert.match(e.message, /belong|don't hold together/);
  assert.ok(e.services, "Bagman started again");
  assert.deepEqual(await counts(e.services.pool), live, "on the data that was there");
  assert.equal((await e.services.pool.query("select count(*)::int n from public.transactions t where not exists (select 1 from auth.users u where u.id = t.user_id)")).rows[0].n, 0, "no rows that belong to no one");
});

test("a backup that goes away partway (deleted, a USB stick pulled) still restores: it was read in full first", async () => {
  const fewer = copy();
  fewer.tables["public.planned"] = fewer.tables["public.planned"].slice(1);
  const p = file("goes-away.json.gz", pack(fewer));
  const r = await restoreBackup({ file: p, dataDir, migrations: all, pool: running.pool, stop: async () => { unlinkSync(p); await stop(); }, start });
  assert.equal(existsSync(p), false);
  assert.deepEqual(await counts(r.services.pool), { ...live, p: live.p - 1 }, "the backup's data, all of it");
  // And back to the data from before, from the copy the restore saved first.
  const back = await restoreBackup({ file: r.safety, dataDir, migrations: all, pool: r.services.pool, stop, start });
  assert.deepEqual(await counts(back.services.pool), live);
});
