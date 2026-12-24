// Restore a backup (lib/restore.cjs) on real databases and the app's real migrations; only Bagman's server and data
// server are left out (start() here runs the migrations the way the server does at its start). Made-up rows only.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { mkdtempSync, rmSync, chmodSync, mkdirSync, writeFileSync, readdirSync, readFileSync, existsSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { execFileSync } = require("node:child_process");
const { startDb } = require("../lib/db.cjs");
const { exportData, importData, pack, unpack } = require("../lib/backup.cjs");
const { restoreBackup, backupLevel, migrationNames } = require("../lib/restore.cjs");

const root = join(__dirname, "..", "..");
const all = migrationNames(root);
const folder = (p) => { mkdirSync(p, { recursive: true }); chmodSync(p, 0o777); return p; }; // Postgres runs as its own user when tests run as root
const OLD = all.filter((f) => f < "0047"); // a backup from before 0047 marked the built-in categories essential or not
const uid = "dddddddd-0000-0000-0000-000000000004";
const other = "eeeeeeee-0000-0000-0000-000000000005";
let base, oldFile;

const migrateTo = (url, only) =>
  execFileSync(process.execPath, ["desktop/test/fixtures/run-migrations.mjs"], { cwd: root, env: { ...process.env, SUPABASE_DB_URL: url, ...(only ? { BAGMAN_MIGRATE_ONLY: only.join(",") } : {}) }, stdio: "pipe" });
const dump = async (pool) => {
  const c = await pool.connect();
  try { return await exportData(c); } finally { c.release(); }
};

// Stands in for startServices: a database in dataDir/db, brought to migrateOnly (or all), as the server would.
function services(dataDir, port) {
  let running = null;
  const start = async ({ migrateOnly }) => {
    const db = await startDb({ dir: join(dataDir, "db"), port, password: "pw-restore", authenticatorPassword: "auth-pw", backupsDir: join(dataDir, "backups") });
    migrateTo(db.url, migrateOnly);
    running = { pool: db.pool, migrations: { ok: true }, stop: db.stop, restartApp: async ({ migrateOnly: m }) => migrateTo(db.url, m), url: db.url };
    return running;
  };
  return { start, stop: async () => { await running?.stop(); running = null; }, get running() { return running; } };
}

before(async () => {
  base = mkdtempSync(join(tmpdir(), "bagman-restore-"));
  chmodSync(base, 0o777);
  // An older Bagman's database and its backup.
  const db = await startDb({ dir: join(base, "old", "db"), port: 54385, password: "pw-old", authenticatorPassword: "auth-pw" });
  try {
    migrateTo(db.url, OLD);
    await db.pool.query("insert into auth.users (id, email) values ($1, 'old@bagman.test')", [uid]);
    await db.pool.query("insert into public.categories (user_id, key, label, icon, color, kind) values ($1, 'pets', 'Pets', 'paw', '#123456', 'spend')", [uid]);
    oldFile = join(base, "older-bagman.json.gz");
    writeFileSync(oldFile, pack(await dump(db.pool)));
  } finally {
    await db.stop();
  }
});
after(() => rmSync(base, { recursive: true, force: true }));

test("an older version's backup comes back into this version with the newer migrations run on it", async () => {
  assert.ok(OLD.length < all.length && OLD.length > 40);
  assert.deepEqual(backupLevel(unpack(readFileSync(oldFile)), all), OLD);
  const dataDir = folder(join(base, "now"));
  const s = services(dataDir, 54384);
  const now = await s.start({ migrateOnly: null });
  await now.pool.query("insert into auth.users (id, email) values ($1, 'now@bagman.test')", [other]);

  // Why a restore fills a new database: put straight into this one, the built-in Groceries loses what 0047 set.
  const straight = await now.pool.connect();
  try {
    const keep = await exportData(straight);
    await importData(straight, unpack(readFileSync(oldFile)));
    assert.equal((await straight.query("select essential from public.categories where user_id is null and key = 'GROCERIES'")).rows[0].essential, null);
    await importData(straight, keep);
  } finally { straight.release(); }

  const r = await restoreBackup({ file: oldFile, dataDir, migrations: all, pool: now.pool, stop: s.stop, start: s.start, now: new Date("2026-12-24T15:30:00Z") });
  const pool = r.services.pool;
  assert.equal((await pool.query("select essential from public.categories where user_id is null and key = 'GROCERIES'")).rows[0].essential, true, "0047 ran on the restored rows");
  assert.deepEqual((await pool.query("select email from auth.users")).rows, [{ email: "old@bagman.test" }], "the backup's data, not what was there");
  assert.equal((await pool.query("select count(*)::int n from public.categories where key = 'pets'")).rows[0].n, 1);
  assert.equal((await pool.query("select count(*)::int n from public.schema_migrations")).rows[0].n, all.length);
  // What was there is kept twice: a backup of its own and the old database folder.
  assert.match(r.safety, /bagman-2026-12-24T153000-before-restore\.json\.gz$/);
  assert.deepEqual(unpack(readFileSync(r.safety)).tables["auth.users"].map((u) => u.email), ["now@bagman.test"]);
  assert.ok(existsSync(join(r.aside, "PG_VERSION")));
  await s.stop();
});

test("a backup that won't go in leaves the database as it was; one from a newer Bagman is refused before anything changes", async () => {
  const dataDir = folder(join(base, "fail"));
  const s = services(dataDir, 54383);
  const now = await s.start({ migrateOnly: null });
  await now.pool.query("insert into auth.users (id, email) values ($1, 'keep@bagman.test')", [other]);
  const bad = unpack(readFileSync(oldFile));
  bad.tables["public.categories"].push({ ...bad.tables["public.categories"][0], id: "ffffffff-0000-0000-0000-000000000006", key: "made_up_bad", kind: "not-a-kind" });
  const badFile = join(base, "bad.json.gz");
  writeFileSync(badFile, pack(bad));
  const logs = [];
  const e = await restoreBackup({ file: badFile, dataDir, migrations: all, pool: now.pool, stop: s.stop, start: s.start, log: (m) => logs.push(m) }).catch((x) => x);
  assert.ok(e instanceof Error, "it failed");
  assert.ok(e.services, "and Bagman started again");
  assert.deepEqual((await e.services.pool.query("select email from auth.users")).rows, [{ email: "keep@bagman.test" }], "on the old database");
  assert.ok(logs.some((l) => /putting the database back/.test(l)));
  assert.deepEqual(readdirSync(dataDir).filter((f) => f.startsWith("db-before-restore")), [], "the old folder went back");

  const newer = unpack(readFileSync(oldFile));
  newer.tables["public.schema_migrations"].push({ name: "9999_from_the_future.sql" });
  const newerFile = join(base, "newer.json.gz");
  writeFileSync(newerFile, pack(newer));
  let stopped = false;
  await assert.rejects(restoreBackup({ file: newerFile, dataDir, migrations: all, pool: e.services.pool, stop: async () => { stopped = true; }, start: s.start }), (x) => x.refused && /from a newer Bagman/.test(x.message));
  await assert.rejects(restoreBackup({ file: join(base, "older-bagman.json.gz.missing"), dataDir, migrations: all, pool: null, stop: async () => { stopped = true; }, start: s.start }), (x) => x.refused && /isn't there any more/.test(x.message));
  const notOne = join(base, "notes.json.gz");
  writeFileSync(notOne, "made-up text, not a backup");
  await assert.rejects(restoreBackup({ file: notOne, dataDir, migrations: all, pool: null, stop: async () => { stopped = true; }, start: s.start }), (x) => x.refused && /isn't a Bagman backup/.test(x.message));
  assert.equal(stopped, false, "nothing was stopped");
  await s.stop();
});

test("a database folder that went missing starts empty but says so when there are backups", async () => {
  const dataDir = folder(join(base, "missing"));
  mkdirSync(join(dataDir, "backups"), { recursive: true });
  writeFileSync(join(dataDir, "backups", "bagman-2026-12-20.json.gz"), readFileSync(oldFile));
  const db = await startDb({ dir: join(dataDir, "db"), port: 54382, password: "pw-miss", authenticatorPassword: "auth-pw", backupsDir: join(dataDir, "backups") });
  assert.equal(db.missingWithBackups, true);
  await db.stop();
  const again = await startDb({ dir: join(dataDir, "db"), port: 54382, password: "pw-miss", authenticatorPassword: "auth-pw", backupsDir: join(dataDir, "backups") });
  assert.equal(again.missingWithBackups, false, "only the start that found it missing");
  await again.stop();
  const none = await startDb({ dir: join(folder(join(base, "brand-new")), "db"), port: 54382, password: "pw-miss", authenticatorPassword: "auth-pw", backupsDir: join(base, "brand-new", "backups") });
  assert.equal(none.missingWithBackups, false, "a first install with no backups is just new");
  await none.stop();
});
