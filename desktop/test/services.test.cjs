// A second Bagman that finds another one open stops straight away, says so plainly, and sets up nothing.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const net = require("node:net");
const { mkdtempSync, rmSync, existsSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { startServices, ANOTHER_COPY } = require("../lib/services.cjs");

test("another Bagman holding the gateway port: a clear message, and no database started", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bagman-second-"));
  const holder = net.createServer();
  await new Promise((r) => holder.listen(54399, "127.0.0.1", r));
  try {
    const said = [];
    await assert.rejects(
      startServices({ dataDir: dir, appDir: dir, settings: { mode: "embedded" }, secrets: {}, say: (m) => said.push(m), gatewayPort: 54399 }),
      (e) => {
        assert.equal(e.code, ANOTHER_COPY);
        assert.match(e.message, /Another Bagman is already open/);
        assert.match(e.message, /close this window and this copy quits/);
        assert.doesNotMatch(e.message, /Is another copy/);
        return true;
      },
    );
    assert.deepEqual(said, [], "nothing started, so nothing to report");
    assert.equal(existsSync(join(dir, "db")), false, "no database was set up");
  } finally {
    holder.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// The start reports what the server's database update said, can bring the database to a restore's level only, says
// when the db folder had gone missing beside backups, and marks a database that won't start. A stand-in server
// (fixtures/fake-app) stands for Bagman's; PostgREST is the real one (BAGMAN_TEST_POSTGREST).
const pgrst = process.env.BAGMAN_TEST_POSTGREST;
test("the start passes on the database update's result, a restore's migration limit, and a missing db folder", { skip: !pgrst && "needs BAGMAN_TEST_POSTGREST" }, async () => {
  const { chmodSync, mkdirSync, writeFileSync, readFileSync } = require("node:fs");
  const { pack } = require("../lib/backup.cjs");
  const dir = mkdtempSync(join(tmpdir(), "bagman-svc-"));
  chmodSync(dir, 0o777);
  const secrets = { dbPassword: "made-up-db-pw", authenticatorPassword: "made-up-auth-pw", jwtSecret: "made-up-jwt-" + "s".repeat(40) };
  const appDir = join(__dirname, "fixtures", "fake-app");
  const opts = { dataDir: dir, appDir, binDirs: [pgrst], settings: { mode: "embedded" }, secrets, gatewayPort: await require("../lib/services.cjs").freePort(54378) }; // a free one: another test file may still hold a port near it
  let s = null;
  try {
    mkdirSync(join(dir, "backups"));
    writeFileSync(join(dir, "backups", "bagman-2026-12-20.json.gz"), pack({ app: "bagman", format: 1, tables: {} }));
    writeFileSync(join(dir, ".env.local"), "BAGMAN_MIGRATE_ONLY=made_up_sneaky.sql\n"); // can't be set from the setup page
    writeFileSync(join(dir, "migrations.json"), JSON.stringify({ ok: false, error: "an old start's" }));
    s = await startServices({ ...opts, migrateOnly: ["0001_a.sql", "0002_b.sql"] });
    assert.equal(s.dbMissing, true, "no db folder, but backups: said");
    assert.equal(s.migrations.ok, true, "this start's word, not the old file's");
    assert.equal(s.migrations.only, "0001_a.sql,0002_b.sql");
    await s.restartApp({ migrateOnly: null });
    assert.equal(s.migrations.only, null, "the restart after a restore runs every migration");
    writeFileSync(join(dir, ".env.local"), "FAKE_MIGRATIONS=fail\n");
    await s.restartApp();
    assert.equal(s.migrations.ok, false);
    assert.match(s.migrations.error, /rejected an update/);
    await s.stop();
    s = await startServices(opts);
    assert.equal(s.dbMissing, false, "the next start has its database");
    await s.stop();
    s = null;
    // A database that won't start is marked, so the start page can offer a restore.
    writeFileSync(join(dir, "db", "PG_VERSION"), "1\n");
    await assert.rejects(startServices(opts), (e) => e.stage === "db");
    assert.ok(readFileSync(join(dir, "db", "PG_VERSION"), "utf8").startsWith("1"), "left as it was");
  } finally {
    await s?.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
