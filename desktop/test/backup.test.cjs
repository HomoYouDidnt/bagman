// A backup comes back exactly: export, wipe, import, compare. Throwaway rows only.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { mkdtempSync, rmSync, chmodSync, readdirSync, writeFileSync, readFileSync, mkdirSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { execFileSync } = require("node:child_process");
const { startDb } = require("../lib/db.cjs");
const { exportData, importData, dailyBackup, restoreFile, mirrorReceipts, pack, unpack } = require("../lib/backup.cjs");

const root = join(__dirname, "..", "..");
let dir, db;
const uid = "cccccccc-0000-0000-0000-000000000003";
before(async () => {
  dir = mkdtempSync(join(tmpdir(), "bagman-bak-"));
  chmodSync(dir, 0o777);
  db = await startDb({ dir: join(dir, "db"), port: 54395, password: "pw-bak", authenticatorPassword: "auth-pw" });
  execFileSync(process.execPath, ["desktop/test/fixtures/run-migrations.mjs"], { cwd: root, env: { ...process.env, SUPABASE_DB_URL: db.url }, stdio: "ignore" });
  await db.pool.query("insert into auth.users (id, email, raw_user_meta_data) values ($1, 'c@bagman.test', '{\"profile\":{\"country\":\"US\"}}')", [uid]);
  await db.pool.query("insert into public.categories (user_id, key, label, icon, color, kind) values ($1, 'pets', 'Pets', 'paw', '#123456', 'spend')", [uid]);
});
after(async () => {
  await db?.stop();
  rmSync(dir, { recursive: true, force: true });
});

const snapshot = async () => {
  const c = await db.pool.connect();
  try { const d = await exportData(c); delete d.created_at; return d; } finally { c.release(); }
};

test("export, wipe, import gives back the same rows", async () => {
  const before = await snapshot();
  assert.equal(before.tables["auth.users"].length, 1);
  assert.ok(before.tables["public.categories"].some((r) => r.key === "pets"));
  const c = await db.pool.connect();
  try {
    await c.query("delete from public.categories where user_id is not null");
    await c.query("delete from auth.users");
    const counts = await importData(c, { ...before, created_at: "x" });
    assert.equal(counts["auth.users"], 1);
  } finally { c.release(); }
  assert.deepEqual(await snapshot(), before);
});

test("one backup a day, oldest dropped (but not the month's first), and a file restores", async () => {
  const bdir = join(dir, "backups");
  const p1 = await dailyBackup(db.pool, bdir, { now: new Date("2026-12-09T12:00:00Z") });
  assert.ok(p1);
  assert.equal(await dailyBackup(db.pool, bdir, { now: new Date("2026-12-09T18:00:00Z") }), null);
  for (let d = 10; d <= 25; d++) await dailyBackup(db.pool, bdir, { now: new Date(`2026-12-${d}T12:00:00Z`) });
  const files = readdirSync(bdir);
  assert.equal(files.length, 15, "the newest 14 and the month's first");
  assert.ok(files.includes("bagman-2026-12-09.json.gz"), "December's first is kept");
  assert.ok(!files.includes("bagman-2026-12-10.json.gz") && !files.includes("bagman-2026-12-11.json.gz"));
  await db.pool.query("delete from public.categories where key = 'pets'");
  await restoreFile(db.pool, join(bdir, "bagman-2026-12-25.json.gz"));
  assert.equal((await db.pool.query("select count(*)::int n from public.categories where key = 'pets'")).rows[0].n, 1);
});

test("a backup from before a built-in category existed keeps it", async () => {
  const old = await snapshot();
  old.tables["public.categories"] = old.tables["public.categories"].filter((r) => r.key !== "SUBSCRIPTION"); // as an older version saved it
  const c = await db.pool.connect();
  try { await importData(c, { ...old, created_at: "x" }); } finally { c.release(); }
  const { rows } = await db.pool.query("select label, kind from public.categories where user_id is null and key = 'SUBSCRIPTION'");
  assert.deepEqual(rows, [{ label: "Subscriptions", kind: "spend" }]);
  assert.equal((await db.pool.query("select count(*)::int n from public.categories where key = 'pets'")).rows[0].n, 1, "the file's own rows still come in");
});

test("backups from before the rename still restore and count toward the 14 kept", async () => {
  const bdir = join(dir, "backups-legacy");
  mkdirSync(bdir, { recursive: true });
  const old = { ...(await snapshot()), app: "broke" };
  for (let d = 1; d <= 13; d++) writeFileSync(join(bdir, `broke-2026-11-${String(d).padStart(2, "0")}.json.gz`), pack(old));
  writeFileSync(join(bdir, "broke-2026-12-01.json.gz"), pack(old));
  assert.equal(await dailyBackup(db.pool, bdir, { now: new Date("2026-12-01T18:00:00Z") }), null, "today already has an old-name backup");
  const p = await dailyBackup(db.pool, bdir, { now: new Date("2026-12-02T12:00:00Z") });
  assert.ok(p.endsWith("bagman-2026-12-02.json.gz"));
  assert.equal(readdirSync(bdir).length, 15, "the oldest is November's first, so it stays");
  await dailyBackup(db.pool, bdir, { now: new Date("2026-12-03T12:00:00Z") });
  const files = readdirSync(bdir).sort();
  assert.equal(files.length, 15);
  assert.ok(!files.includes("broke-2026-11-02.json.gz"), "the oldest goes, whatever its name");
  assert.ok(files.includes("broke-2026-11-01.json.gz"), "except the first of its month");
  assert.equal(unpack(readFileSync(p)).app, "bagman");
  await db.pool.query("delete from public.categories where key = 'pets'");
  await restoreFile(db.pool, join(bdir, "broke-2026-12-01.json.gz"));
  assert.equal((await db.pool.query("select count(*)::int n from public.categories where key = 'pets'")).rows[0].n, 1);
});

test("refuses a file that isn't a Bagman backup", async () => {
  const c = await db.pool.connect();
  try { await assert.rejects(importData(c, { tables: {} }), /isn't a Bagman backup/); } finally { c.release(); }
});

test("receipt files are copied into backups/receipts once, and only receipt files", () => {
  const d = mkdtempSync(join(tmpdir(), "bagman-rcpt-"));
  try {
    const from = join(d, "receipts"), to = join(d, "backups", "receipts");
    mkdirSync(from);
    const a = `${"a".repeat(64)}.pdf`, b = `${"b".repeat(64)}.html`;
    writeFileSync(join(from, a), "%PDF-1 made up");
    writeFileSync(join(from, b), "<p>made up</p>");
    writeFileSync(join(from, "notes.txt"), "not a receipt file");
    writeFileSync(join(from, `${a}.tmp`), "half written");
    assert.equal(mirrorReceipts(from, to), 2);
    assert.deepEqual(readdirSync(to).sort(), [a, b]);
    assert.equal(mirrorReceipts(from, to), 0, "nothing new the second time");
    assert.equal(mirrorReceipts(join(d, "none"), to), 0, "no receipts folder yet is fine");
    rmSync(from, { recursive: true });
    assert.equal(mirrorReceipts(to, from), 2, "and back again for a restore");
    assert.equal(readFileSync(join(from, a), "utf8"), "%PDF-1 made up");
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});
