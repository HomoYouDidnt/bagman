// A restore killed for real, Postgres and all, at each step (fixtures/restore-child.cjs), like a power cut or Task
// Manager's End task: the next start undoes it (undoCutShortRestore) and opens the data that was there, every row of
// it. Unkilled, the same restore finishes with the backup's data and every migration run on it. Made-up data only.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { mkdtempSync, mkdirSync, rmSync, chmodSync, writeFileSync, readdirSync, readFileSync, existsSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { execFileSync, spawn } = require("node:child_process");
const { startDb } = require("../lib/db.cjs");
const { exportData, pack } = require("../lib/backup.cjs");
const { undoCutShortRestore, migrationNames, MARKER } = require("../lib/restore.cjs");
const { seed } = require("./fixtures/upgrade-seed.cjs");

const root = join(__dirname, "..", "..");
const all = migrationNames(root);
const OLD = all.filter((f) => f < "0049"); // the backup is from 0.4.9, so the newer migrations run after it goes in
const PORT = 54414;
const folder = (p) => { mkdirSync(p, { recursive: true }); chmodSync(p, 0o777); return p; };
const migrate = (url, only) =>
  execFileSync(process.execPath, ["--no-warnings", join(__dirname, "fixtures", "run-migrations.mjs")], { cwd: root, env: { ...process.env, SUPABASE_DB_URL: url, ...(only ? { BAGMAN_MIGRATE_ONLY: only.join(",") } : {}) }, stdio: "pipe" });
const mark = (pool, name) => pool.query("insert into public.planned (user_id, name, amount, income, day) select id, $1, 1, false, 1 from auth.users limit 1", [name]);
const state = async (pool) => (await pool.query(`select (select count(*)::int from public.transactions) t,
  (select string_agg(name, ',' order by name) from public.planned where name in ('LIVE ONLY', 'FROM BACKUP')) marks,
  (select count(*)::int from public.schema_migrations) migrations`)).rows[0];

let base, backup;
before(async () => {
  base = folder(mkdtempSync(join(tmpdir(), "bagman-rkill-")));
  const db = await startDb({ dir: join(folder(join(base, "older")), "db"), port: PORT, password: "pw-kill", authenticatorPassword: "auth-pw" });
  try {
    migrate(db.url, OLD);
    await seed(db.pool);
    await mark(db.pool, "FROM BACKUP");
    const c = await db.pool.connect();
    try { backup = join(base, "bagman-2026-12-20.json.gz"); writeFileSync(backup, pack(await exportData(c))); } finally { c.release(); }
  } finally {
    await db.stop();
  }
});
after(() => rmSync(base, { recursive: true, force: true }));

// This version's database with the data that's there now, stopped, in a data folder of its own.
async function liveFolder(name) {
  const dataDir = folder(join(base, name));
  const db = await startDb({ dir: join(dataDir, "db"), port: PORT, password: "pw-kill", authenticatorPassword: "auth-pw" });
  try {
    migrate(db.url);
    await seed(db.pool);
    await mark(db.pool, "LIVE ONLY");
    return { dataDir, live: await state(db.pool) };
  } finally {
    await db.stop();
  }
}

// Every Postgres a data folder's databases left running (a power cut takes them too), and wait until it's gone.
async function killPostgres(dataDir) {
  const pids = [];
  for (const d of readdirSync(dataDir).filter((f) => f === "db" || f.startsWith("db-"))) {
    const pidFile = join(dataDir, d, "postmaster.pid");
    if (!existsSync(pidFile)) continue;
    const pid = Number(readFileSync(pidFile, "utf8").split(/\r?\n/)[0]);
    try { process.kill(pid, "SIGKILL"); pids.push(pid); } catch {}
  }
  // Until it's reaped, not just killed: Postgres takes a dead postmaster that's still listed for a running one.
  const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  for (let i = 0; i < 300 && pids.some(alive); i++) await new Promise((r) => setTimeout(r, 200));
  return pids;
}

function restoreUntil(dataDir, freezeAt) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(__dirname, "fixtures", "restore-child.cjs"), dataDir, backup, String(PORT)], {
      env: { ...process.env, FREEZE_AT: freezeAt ?? "" }, stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32",
    });
    let out = "";
    const timer = setTimeout(() => { kill(); reject(new Error(`no frozen:${freezeAt} in 120 s:\n${out}`)); }, 120000);
    const kill = () => {
      if (process.platform === "win32") { try { execFileSync("taskkill", ["/pid", String(child.pid), "/t", "/f"], { stdio: "ignore" }); } catch {} }
      else { try { process.kill(-child.pid, "SIGKILL"); } catch {} }
    };
    child.stdout.on("data", (d) => {
      out += d;
      if (freezeAt && out.includes(`frozen:${freezeAt}`)) {
        kill();
        clearTimeout(timer);
        child.once("exit", () => setTimeout(() => killPostgres(dataDir).then(() => resolve(out)), 200));
      }
    });
    child.stderr.on("data", (d) => { out += d; });
    child.on("exit", (code) => { if (!freezeAt) { clearTimeout(timer); code === 0 ? resolve(out) : reject(new Error(`exit ${code}:\n${out}`)); } });
  });
}

for (const at of ["stopped", "starting", "started", "mid-import", "migrating-rest", "migrated"]) {
  test(`killed at "${at}": the next start opens the data that was there, all of it`, async () => {
    const { dataDir, live } = await liveFolder(`kill-${at}`);
    const out = await restoreUntil(dataDir, at);
    const r = await undoCutShortRestore({ dataDir, retry: { tries: 10, ms: 300 } });
    if (at === "stopped") assert.equal(r, null, "killed before the marker was written: nothing to undo");
    else assert.ok(r, `a restore cut short was found:\n${out}`);
    assert.equal(existsSync(join(dataDir, MARKER)), false);
    const db = await startDb({ dir: join(dataDir, "db"), port: PORT, password: "pw-kill", authenticatorPassword: "auth-pw" });
    try {
      assert.deepEqual(await state(db.pool), live, "every row from before the restore");
    } finally {
      await db.stop();
    }
  });
}

test("not killed, the same restore finishes with the backup's data and every migration run on it", async () => {
  const { dataDir, live } = await liveFolder("not-killed");
  await restoreUntil(dataDir, null);
  assert.equal(existsSync(join(dataDir, MARKER)), false);
  const db = await startDb({ dir: join(dataDir, "db"), port: PORT, password: "pw-kill", authenticatorPassword: "auth-pw" });
  try {
    assert.deepEqual(await state(db.pool), { t: live.t, marks: "FROM BACKUP", migrations: all.length });
  } finally {
    await db.stop();
  }
});
