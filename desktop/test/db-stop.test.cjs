// Quitting Bagman stops its database properly, so the next start doesn't have to recover it.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { mkdtempSync, rmSync, chmodSync } = require("node:fs");
const { execFileSync } = require("node:child_process");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { startDb, stopDb } = require("../lib/db.cjs");

const pgCtlPath = async () => (await import("@embedded-postgres/linux-x64")).pg_ctl;
// As root (this sandbox), embedded-postgres runs Postgres as the postgres user, and pg_ctl has to run as that user too.
const runAsPostgres = () => {
  if (process.getuid?.() !== 0) return {};
  const id = (f) => Number(execFileSync("id", [f, "postgres"], { encoding: "utf8" }).trim());
  return { uid: id("-u"), gid: id("-g") };
};

test("pg_ctl's fast stop shuts the database down cleanly, and the next start needs no recovery", { skip: process.platform !== "linux" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "bagman-dbstop-"));
  chmodSync(dir, 0o777);
  const logs = [];
  const onLog = (m) => logs.push(m);
  try {
    let db = await startDb({ dir: join(dir, "db"), port: 54398, password: "pw-stop", authenticatorPassword: "auth-pw", onLog });
    await db.pool.query("create table kept (n int); insert into kept values (42);");
    const pg = db.pg;
    await db.pool.end();
    const how = await stopDb(pg, { dir: join(dir, "db"), onLog, pgCtl: await pgCtlPath(), runAs: runAsPostgres() });
    assert.equal(how, "stopped cleanly");
    assert.equal(pg.process, undefined);
    assert.ok(logs.some((l) => /database system is shut down/.test(l)), "Postgres logged a clean shutdown");

    logs.length = 0;
    db = await startDb({ dir: join(dir, "db"), port: 54398, password: "pw-stop", authenticatorPassword: "auth-pw", onLog });
    assert.ok(!logs.some((l) => /not properly shut down|automatic recovery/.test(l)), "no crash recovery on the next start");
    const { rows } = await db.pool.query("select n from kept");
    assert.deepEqual(rows, [{ n: 42 }]);
    await db.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("if the clean stop fails, it falls back to embedded-postgres's own stop", async () => {
  const calls = [];
  const proc = { exitCode: null, signalCode: null, once: () => {} };
  const pg = { process: proc, stop: async () => calls.push("hard stop") };
  const logs = [];
  const how = await stopDb(pg, { dir: "/nowhere", onLog: (m) => logs.push(m), pgCtl: "/no/such/pg_ctl" });
  assert.equal(how, "stopped");
  assert.deepEqual(calls, ["hard stop"]);
  assert.ok(logs.some((l) => l.includes("couldn't stop Postgres cleanly")));
});

test("nothing to stop when Postgres isn't running", async () => {
  assert.equal(await stopDb({ process: undefined, stop: async () => assert.fail("no stop") }, { dir: "/x" }), "not running");
});

test("off Windows without a pg_ctl path it uses embedded-postgres's stop, which already shuts down cleanly there", async () => {
  const calls = [];
  const pg = { process: { exitCode: null }, stop: async () => calls.push("stop") };
  assert.equal(await stopDb(pg, { dir: "/x", platform: "linux" }), "stopped");
  assert.deepEqual(calls, ["stop"]);
});
