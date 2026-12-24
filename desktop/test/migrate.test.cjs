// The server's start-up database update (src/lib/migrate.ts): its result is left where the desktop app reads it, a
// failed migration says so, a restore can bring the database up to a backup's own version only, and a database slow
// to answer is tried again. Made-up migrations in a throwaway folder, on a throwaway database.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const net = require("node:net");
const { mkdtempSync, rmSync, chmodSync, mkdirSync, writeFileSync, readFileSync, existsSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { execFile } = require("node:child_process");
const { startDb } = require("../lib/db.cjs");
const { readMigrations } = require("../lib/services.cjs");

const fixture = join(__dirname, "fixtures", "migrate-record.mjs");
let dir, db;
before(async () => {
  dir = mkdtempSync(join(tmpdir(), "bagman-mig-"));
  chmodSync(dir, 0o777);
  db = await startDb({ dir: join(dir, "db"), port: 54386, password: "pw-mig", authenticatorPassword: "auth-pw" });
});
after(async () => {
  await db?.stop();
  rmSync(dir, { recursive: true, force: true });
});

// A folder of made-up migrations, run like the server does. Returns what it printed and the file it left.
function run(files, { url = db.url, env = {} } = {}) {
  const cwd = mkdtempSync(join(dir, "app-"));
  mkdirSync(join(cwd, "supabase", "migrations"), { recursive: true });
  for (const [name, sql] of Object.entries(files)) writeFileSync(join(cwd, "supabase", "migrations", name), sql);
  const data = join(cwd, "data");
  mkdirSync(data);
  return new Promise((res, rej) =>
    execFile(process.execPath, [fixture], { cwd, env: { ...process.env, SUPABASE_DB_URL: url, BAGMAN_DATA_DIR: data, ...env } }, (err, out, errOut) => {
      if (err) return rej(new Error(`${err.message}\n${errOut}`));
      res({ result: JSON.parse(out.trim().split("\n").pop()), status: readMigrations(data), errOut });
    }),
  );
}

test("a good start leaves ok in the data folder; a failed migration leaves the error", async () => {
  await db.pool.query("drop table if exists public.schema_migrations, public.made_up_a, public.made_up_b");
  const good = await run({ "0001_a.sql": "create table public.made_up_a (id int);" });
  assert.equal(good.status.ok, true);
  assert.deepEqual(good.status.applied, ["0001_a.sql"]);
  const bad = await run({ "0001_a.sql": "create table public.made_up_a (id int);", "0002_b.sql": "create table public.made_up_b (id int); select 1/0;" });
  assert.equal(bad.status.ok, false);
  assert.match(bad.status.error, /rejected an update/);
  assert.deepEqual(bad.status.pending, ["0002_b.sql"]);
  assert.equal((await db.pool.query("select to_regclass('public.made_up_b') is null as gone")).rows[0].gone, true, "the failed file rolled back");
  assert.doesNotMatch(JSON.stringify(bad.status), /pw-mig/);
});

test("BAGMAN_MIGRATE_ONLY brings the database to a backup's version and holds the rest back", async () => {
  await db.pool.query("drop table if exists public.schema_migrations, public.made_up_a, public.made_up_b");
  const files = { "0001_a.sql": "create table public.made_up_a (id int);", "0002_b.sql": "create table public.made_up_b (id int);" };
  const r = await run(files, { env: { BAGMAN_MIGRATE_ONLY: "0001_a.sql" } });
  assert.deepEqual(r.status.applied, ["0001_a.sql"]);
  assert.deepEqual(r.status.held, ["0002_b.sql"]);
  assert.equal(r.status.ok, true);
  assert.equal((await db.pool.query("select to_regclass('public.made_up_b') is null as gone")).rows[0].gone, true);
  const rest = await run(files);
  assert.deepEqual(rest.status.applied, ["0002_b.sql"], "the next normal start applies the rest");
});

test("a database that doesn't answer the first time is tried again", async () => {
  await db.pool.query("drop table if exists public.schema_migrations, public.made_up_a, public.made_up_b");
  // The first connection hangs, as Postgres can just after the computer wakes; later ones go through.
  let seen = 0;
  const held = [];
  const proxy = net.createServer((sock) => {
    if (seen++ === 0) return void held.push(sock);
    const up = net.connect(db.pg.options.port, "127.0.0.1");
    sock.pipe(up).pipe(sock);
    sock.on("error", () => up.destroy());
    up.on("error", () => sock.destroy());
  });
  await new Promise((r) => proxy.listen(0, "127.0.0.1", r));
  try {
    const url = db.url.replace(`:${db.pg.options.port}/`, `:${proxy.address().port}/`);
    const r = await run({ "0001_a.sql": "create table public.made_up_a (id int);" }, { url, env: { TEST_RETRY: JSON.stringify({ timeoutMs: 700, waitMs: 100 }) } });
    assert.equal(r.status.ok, true, r.errOut);
    assert.ok(seen >= 2);
    assert.match(r.errOut, /didn't answer \(try 1 of 4\)/);
  } finally {
    held.forEach((s) => s.destroy());
    proxy.close();
  }
});
