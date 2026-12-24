// A restore (lib/restore.cjs) in a process of its own, on real Postgres, that stops dead at one step (FREEZE_AT) and
// says so on stdout ("frozen:<step>"), so restore-kill.test.cjs can kill it there, Postgres and all, like a power cut.
// Usage: node restore-child.cjs <dataDir> <backup file> <port>, with FREEZE_AT set.
const { join } = require("node:path");
const { execFileSync } = require("node:child_process");
const { startDb } = require("../../lib/db.cjs");
const { restoreBackup, migrationNames } = require("../../lib/restore.cjs");

const [dataDir, file, port] = process.argv.slice(2);
const root = join(__dirname, "..", "..", "..");
const freezeAt = process.env.FREEZE_AT;
const step = async (name) => {
  process.stdout.write(`step:${name}\n`);
  if (name === freezeAt) {
    process.stdout.write(`frozen:${name}\n`);
    await new Promise(() => {});
  }
};
const migrate = (url, only) =>
  execFileSync(process.execPath, ["--no-warnings", join(__dirname, "run-migrations.mjs")], { cwd: root, env: { ...process.env, SUPABASE_DB_URL: url, ...(only ? { BAGMAN_MIGRATE_ONLY: only.join(",") } : {}) }, stdio: "pipe" });

let running = null;
const start = async ({ migrateOnly }) => {
  await step("starting");
  const db = await startDb({ dir: join(dataDir, "db"), port: Number(port), password: "pw-kill", authenticatorPassword: "auth-pw", backupsDir: join(dataDir, "backups") });
  migrate(db.url, migrateOnly);
  await step("started");
  let inserts = 0;
  const pool = {
    connect: async () => {
      const c = await db.pool.connect();
      const query = c.query.bind(c);
      return Object.assign(c, { query: async (...a) => { if (/^insert into/.test(String(a[0])) && ++inserts === 5) await step("mid-import"); return query(...a); } });
    },
  };
  running = {
    pool,
    migrations: { ok: true },
    stop: db.stop,
    restartApp: async ({ migrateOnly: m }) => { await step("migrating-rest"); migrate(db.url, m); await step("migrated"); },
  };
  return running;
};

(async () => {
  const live = await startDb({ dir: join(dataDir, "db"), port: Number(port), password: "pw-kill", authenticatorPassword: "auth-pw" });
  running = { stop: live.stop };
  await step("running");
  const r = await restoreBackup({
    file,
    dataDir,
    migrations: migrationNames(root),
    pool: live.pool,
    stop: async () => { await running?.stop(); running = null; await step("stopped"); },
    start,
    log: (m) => process.stdout.write(`${m}\n`),
  });
  await step("done");
  await r.services.stop();
  process.exit(0);
})().catch((e) => { process.stdout.write(`failed:${e?.message}\n`); process.exit(1); });
