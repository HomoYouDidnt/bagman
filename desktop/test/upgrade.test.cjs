// The real upgrade path: a database made by an older Bagman (0.4.9, the owner's, and 0.5.0, the last release), full of
// a made-up household's money, brought to this version by this version's migrations, in place and through Restore a
// backup. Nothing may be lost, and no total may move except where 0050 meant it to: refunds now come off spending in
// their own category (never below 0 in a month or a day).
//
// The old databases are rebuilt from fixtures/releases.json, which lists each release's migrations by name and
// SHA-256: shipped migrations never change, so today's files are those files (checked here, and against git history
// when the checkout has it). fixtures/backup-0.4.9.cjs is 0.4.9's own backup code (0.5.0's is the same), so its backup
// is made the way the owner's PC makes it.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { mkdtempSync, mkdirSync, rmSync, chmodSync, readdirSync, readFileSync, copyFileSync } = require("node:fs");
const { createHash } = require("node:crypto");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { execFileSync } = require("node:child_process");
const { startDb } = require("../lib/db.cjs");
const { restoreBackup, migrationNames, backupLevel } = require("../lib/restore.cjs");
const { unpack } = require("../lib/backup.cjs");
const { seed, snapshot, UID } = require("./fixtures/upgrade-seed.cjs");

const root = join(__dirname, "..", "..");
const runner = join(__dirname, "fixtures", "run-migrations.mjs");
const releases = JSON.parse(readFileSync(join(__dirname, "fixtures", "releases.json"), "utf8")).releases;
const sha = (buf) => createHash("sha256").update(buf).digest("hex");
const all = migrationNames(root);
const folder = (p) => { mkdirSync(p, { recursive: true }); chmodSync(p, 0o777); return p; }; // Postgres runs as its own user when tests run as root
let base;
before(() => { base = folder(mkdtempSync(join(tmpdir(), "bagman-upgrade-"))); });
after(() => rmSync(base, { recursive: true, force: true }));

// The migration runner the app uses, on the migrations in cwd/supabase/migrations.
const migrate = (url, cwd = root, only) =>
  execFileSync(process.execPath, ["--no-warnings", runner], { cwd, env: { ...process.env, SUPABASE_DB_URL: url, ...(only ? { BAGMAN_MIGRATE_ONLY: only.join(",") } : {}) }, stdio: "pipe" });

// A folder holding exactly what `version` shipped in supabase/migrations.
function oldMigrations(version) {
  const want = releases[version].migrations;
  const dir = join(base, `v${version}`, "supabase", "migrations");
  mkdirSync(dir, { recursive: true });
  for (const [name, hash] of Object.entries(want)) {
    const file = join(root, "supabase", "migrations", name);
    assert.equal(sha(readFileSync(file)), hash, `${name} changed after ${version} shipped it: a shipped migration never changes (add a new one instead)`);
    copyFileSync(file, join(dir, name));
  }
  return join(base, `v${version}`);
}

test("the release fixtures match git history, when the checkout has it", (t) => {
  assert.equal(sha(readFileSync(join(__dirname, "fixtures", "backup-0.4.9.cjs"))), releases["0.4.9"].backup_cjs, "fixtures/backup-0.4.9.cjs is 0.4.9's, unchanged");
  assert.equal(releases["0.5.0"].backup_cjs, releases["0.4.9"].backup_cjs, "0.5.0's backup code is 0.4.9's");
  const git = (...args) => execFileSync("git", args, { cwd: root, stdio: ["ignore", "pipe", "ignore"] });
  for (const [version, r] of Object.entries(releases)) {
    try {
      git("cat-file", "-e", `${r.commit}^{commit}`);
    } catch {
      t.skip(`no git history for ${version} (${r.commit.slice(0, 7)}) in this checkout (a shallow clone); the fixtures are used as they are`);
      return;
    }
    const names = git("ls-tree", "--name-only", r.commit, "supabase/migrations/").toString().trim().split("\n").map((p) => p.split("/").pop()).filter((f) => f.endsWith(".sql"));
    assert.deepEqual(names, Object.keys(r.migrations), `${version}'s migration list`);
    for (const n of names) assert.equal(sha(git("show", `${r.commit}:supabase/migrations/${n}`)), r.migrations[n], `${version}'s ${n}`);
    assert.equal(sha(git("show", `${r.commit}:desktop/lib/backup.cjs`)), r.backup_cjs, `${version}'s backup.cjs`);
  }
});

const cents = (s) => Math.round(Number(s) * 100);
const key = (r) => `${r.month ?? r.day} ${r.category_id ?? "-"}`;

// A newer migration may add a column (0055: plaid_items.refresh_asked_at): each row is compared on the columns it had
// before, in their order, which must all still be there with the same values.
function asBefore(rows, before) {
  if (!before.length) return rows;
  const cols = Object.keys(JSON.parse(before[0]));
  return rows.map((r) => { const o = JSON.parse(r); return JSON.stringify(Object.fromEntries(cols.map((c) => [c, c in o ? o[c] : "(column gone)"]))); });
}

// before → after, every way the pages read it. Refunds (seed's list) are the one documented change.
function assertSameMoney(was, now, refunds) {
  // Every table that was there still holds exactly its rows; the newer migrations only add.
  for (const [t, n] of Object.entries(was.counts)) {
    assert.ok(t in now.counts, `${t} still exists`);
    if (t === "public.schema_migrations") continue;
    assert.equal(now.counts[t], n, `${t}: ${n} rows before, ${now.counts[t]} after`);
    if (was.rows[t] && now.rows[t]) assert.deepEqual(asBefore(now.rows[t], was.rows[t]), asBefore(was.rows[t], was.rows[t]), `${t}: the same rows, byte for byte`);
  }
  assert.ok(now.counts["public.transactions"] >= 300 && now.counts["public.accounts"] === 6);
  assert.deepEqual(now.txn_totals, was.txn_totals, "Transactions page totals (every filter) unchanged: they already netted refunds");
  assert.deepEqual(now.left, was.left, "what Left this month and the forecast start from is unchanged");

  // money_by_month: the same months and categories; income and row counts the same; spending less that month's
  // refunds in the category, never below 0.
  const refundBy = (k) => refunds.filter(k).reduce((s, r) => s + cents(-r.amount), 0);
  assert.deepEqual(now.money_by_month.map(key), was.money_by_month.map(key));
  let netted = 0, floored = 0;
  for (const [i, w] of was.money_by_month.entries()) {
    const n = now.money_by_month[i];
    assert.equal(n.income, w.income, `income ${key(w)}`);
    assert.equal(n.n, w.n, `rows ${key(w)}`);
    const back = refundBy((r) => r.date.slice(0, 7) === w.month.slice(0, 7) && r.category === w.category_id);
    assert.equal(cents(n.spend), Math.max(cents(w.spend) - back, 0), `spending ${key(w)}: ${w.spend} before, ${back / 100} refunded`);
    if (back && cents(w.spend) > back) netted++;
    if (back && cents(w.spend) < back) floored++;
  }
  assert.ok(netted >= 3 && floored >= 1, "the seed has refunds smaller than the month's spending and one larger");
  assert.deepEqual(now.spend_by_day.map(key), was.spend_by_day.map(key));
  for (const [i, w] of was.spend_by_day.entries()) {
    const back = refundBy((r) => r.date === w.day);
    assert.equal(cents(now.spend_by_day[i].spend), Math.max(cents(w.spend) - back, 0), `spending on ${w.day}`);
  }
}

// The tables this version added are there, empty, and locked to their owner.
async function assertNewTables(pool) {
  const { rows } = await pool.query("select relname, relrowsecurity from pg_class where oid in ('public.amazon_mail'::regclass, 'public.funds'::regclass) order by 1");
  assert.deepEqual(rows, [{ relname: "amazon_mail", relrowsecurity: true }, { relname: "funds", relrowsecurity: true }]);
  const other = "0b0b0b0b-1111-4222-8333-444444444449";
  await pool.query("insert into auth.users (id, email) values ($1, 'someone-else@bagman.test')", [other]);
  await pool.query("insert into public.funds (user_id, name, target) values ($1, 'Their fund', 100)", [other]);
  const c = await pool.connect();
  const asMe = async (sql, args) => {
    await c.query("begin");
    try {
      await c.query("set local role authenticated");
      await c.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: UID, role: "authenticated" })]);
      return await c.query(sql, args);
    } finally {
      await c.query("rollback");
    }
  };
  try {
    await assert.rejects(asMe("select * from public.amazon_mail"), (e) => e.code === "42501", "only the server reads Amazon mail");
    assert.equal((await asMe("select count(*)::int n from public.funds")).rows[0].n, 0, "someone else's fund isn't mine");
    assert.equal((await asMe("insert into public.funds (name, target) values ('Car repair', 900) returning user_id")).rows[0].user_id, UID);
    await assert.rejects(asMe("insert into public.funds (user_id, name, target) values ($1, 'Sneaky', 1)", [other]), (e) => e.code === "42501");
  } finally {
    c.release();
    await pool.query("delete from public.funds where user_id = $1", [other]);
    await pool.query("delete from auth.users where id = $1", [other]);
  }
}

let upgraded = null, backupFile = null, refunds = null;

for (const [i, version] of ["0.4.9", "0.5.0"].entries()) {
  test(`a ${version} database full of data goes to this version in place: no row lost, totals unchanged but for refunds`, async () => {
    const old = oldMigrations(version);
    const dataDir = folder(join(base, `inplace-${version}`));
    const db = await startDb({ dir: join(dataDir, "db"), port: [54410, 54411][i], password: "pw-upgrade", authenticatorPassword: "auth-pw" });
    try {
      migrate(db.url, old);
      assert.equal((await db.pool.query("select count(*)::int n from public.schema_migrations")).rows[0].n, Object.keys(releases[version].migrations).length);
      assert.equal((await db.pool.query("select to_regclass('public.funds') as t")).rows[0].t, null, `${version} had no funds yet`);
      const s = await seed(db.pool);
      refunds = s.refunds;
      const was = await snapshot(db.pool);
      if (version === "0.4.9") {
        // The backup 0.4.9 takes before it updates (Restore a backup is tested on it below).
        const { dailyBackup } = require("./fixtures/backup-0.4.9.cjs");
        backupFile = await dailyBackup(db.pool, join(dataDir, "backups"), { force: true, now: new Date("2026-12-24T03:00:00Z"), receipts: join(dataDir, "receipts") });
      }
      migrate(db.url); // what 0.5.2's server does at its first start
      const now = await snapshot(db.pool);
      assert.deepEqual((await db.pool.query("select name from public.schema_migrations order by 1")).rows.map((r) => r.name), all);
      assertSameMoney(was, now, refunds);
      // Pets, October: $35.25 spent, a $210 refund. Spending is 0, not -$174.75, and the refund isn't income.
      const pets = now.money_by_month.filter((r) => r.month.startsWith("2026-10") && r.category_id === "0a0a0a0a-1111-4222-8111-000000000001");
      assert.deepEqual(pets.map((r) => [r.spend, r.income].map(cents)), [[0, 0]]);
      await assertNewTables(db.pool);
      if (version === "0.4.9") upgraded = now;
    } finally {
      await db.stop();
    }
  });
}

test("0.4.9's own backup of that database comes back into a fresh install of this version through Restore a backup", async (t) => {
  if (!backupFile || !upgraded) return t.skip("the 0.4.9 test didn't get as far as its backup");
  assert.match(backupFile, /bagman-2026-12-24\.json\.gz$/);
  const data = unpack(readFileSync(backupFile));
  assert.equal(backupLevel(data, all).length, Object.keys(releases["0.4.9"].migrations).length, "the backup says it's at 0.4.9's level");
  const dataDir = folder(join(base, "fresh"));
  let running = null;
  const start = async ({ migrateOnly }) => {
    const db = await startDb({ dir: join(dataDir, "db"), port: 54412, password: "pw-fresh", authenticatorPassword: "auth-pw", backupsDir: join(dataDir, "backups") });
    migrate(db.url, root, migrateOnly);
    running = { pool: db.pool, migrations: { ok: true }, stop: db.stop, restartApp: async ({ migrateOnly: m }) => migrate(db.url, root, m) };
    return running;
  };
  const stop = async () => { await running?.stop(); running = null; };
  const fresh = await start({ migrateOnly: null }); // a new install: an empty, fully migrated database
  try {
    const r = await restoreBackup({ file: backupFile, dataDir, migrations: all, pool: fresh.pool, stop, start, now: new Date("2026-12-24T16:00:00Z") });
    assert.equal(r.counts["public.transactions"], upgraded.counts["public.transactions"]);
    const now = await snapshot(r.services.pool);
    const { rows: names } = await r.services.pool.query("select name from public.schema_migrations order by 1");
    assert.deepEqual(names.map((x) => x.name), all, "the newer migrations ran on the restored rows");
    // The same as the database upgraded in place, table by table, total by total.
    for (const tname of Object.keys(upgraded.counts)) {
      if (tname === "public.schema_migrations") continue;
      assert.equal(now.counts[tname], upgraded.counts[tname], `${tname} rows`);
      assert.deepEqual(now.rows[tname], upgraded.rows[tname], `${tname}: the same rows as upgraded in place`);
    }
    for (const k of ["money_by_month", "spend_by_day", "txn_totals", "left"]) assert.deepEqual(now[k], upgraded[k], k);
    await assertNewTables(r.services.pool);
  } finally {
    await stop();
  }
});

test("a database made by each release is at a level this version knows, so its backups restore", () => {
  for (const [version, r] of Object.entries(releases)) {
    const names = Object.keys(r.migrations);
    assert.ok(names.every((n) => all.includes(n)), `every migration ${version} ran is still in this version`);
    assert.deepEqual(readdirSync(join(root, "supabase", "migrations")).filter((f) => f.endsWith(".sql")).sort().slice(0, names.length), names, `${version}'s migrations come first, in order`);
  }
});
