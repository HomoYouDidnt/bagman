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

// What Bagman does when it runs as an administrator on Windows: Postgres is started by pg_ctl (which drops the rights
// there) and tracked by its process id. Here on Linux pg_ctl starts it the same way, minus the token.
test("started through pg_ctl, Postgres logs to Bagman, works, stops cleanly and restarts with no recovery", { skip: process.platform !== "linux" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "bagman-dbctl-"));
  chmodSync(dir, 0o777);
  const logs = [];
  const onLog = (m) => logs.push(m);
  const launch = { pgCtl: await pgCtlPath(), runAs: runAsPostgres() };
  try {
    let db = await startDb({ dir: join(dir, "db"), port: 54389, password: "pw-ctl", authenticatorPassword: "auth-pw", onLog, launch });
    assert.ok(logs.some((l) => /starting Postgres through pg_ctl/.test(l)));
    assert.ok(logs.some((l) => /ready to accept connections/.test(l)), "Postgres's own lines reach the log");
    assert.ok(Number.isInteger(db.pg.process.pid));
    await db.pool.query("create table kept (n int); insert into kept values (7);");
    const pg = db.pg;
    await db.stop();
    assert.equal(pg.process, undefined, "nothing left to kill");
    assert.ok(logs.some((l) => /database system is shut down/.test(l)), "a clean shutdown");
    assert.ok(!logs.some((l) => /the hard way/.test(l)), logs.slice(-5).join("\n"));

    logs.length = 0;
    db = await startDb({ dir: join(dir, "db"), port: 54389, password: "pw-ctl", authenticatorPassword: "auth-pw", onLog, launch });
    assert.ok(!logs.some((l) => /not properly shut down|automatic recovery/.test(l)), "no crash recovery on the next start");
    assert.deepEqual((await db.pool.query("select n from kept")).rows, [{ n: 7 }]);
    await db.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a pg_ctl start that fails says why", { skip: process.platform !== "linux" }, async () => {
  const { startWithPgCtl } = require("../lib/db.cjs");
  await assert.rejects(startWithPgCtl({ ctl: await pgCtlPath(), dir: "/no/such/db", port: 54388, postgresFlags: [], onLog: () => {}, runAs: runAsPostgres() }), /didn't start through pg_ctl \(exit [1-9]/);
});

test("the stand-in process reports when Postgres exits", async () => {
  const { watchPid } = require("../lib/db.cjs");
  const { spawn } = require("node:child_process");
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 400)"]);
  const proc = watchPid(child.pid, 50);
  assert.equal(proc.exitCode, null);
  // watchPid's timer doesn't hold the process open (Bagman's own does), so this test keeps it open while it waits.
  const hold = setInterval(() => {}, 1000);
  await new Promise((r) => proc.once("exit", r)).finally(() => clearInterval(hold));
  assert.equal(proc.exitCode, 0);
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

// 0.4.8: an idle connection dropping (Postgres stopping under it) used to throw an unhandled 'error' and crash the process.
test("a dropped idle database connection is logged, not a crash", { skip: process.platform !== "linux" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "bagman-poolerr-"));
  chmodSync(dir, 0o777);
  const logs = [];
  try {
    const db = await startDb({ dir: join(dir, "db"), port: 54380, password: "pw-err", authenticatorPassword: "auth-pw", onLog: (m) => logs.push(m) });
    const c = await db.pool.connect();
    c.release();
    assert.ok(db.pool.listenerCount("error") > 0, "the pool has an error listener");
    db.pool.emit("error", new Error("terminating connection due to administrator command"), c);
    assert.ok(logs.some((l) => /database connection closed/.test(l)));
    await db.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
