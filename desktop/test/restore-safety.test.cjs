// What a restore does when it goes wrong (lib/restore.cjs), with plain folders standing in for the database: an old
// folder that can't be moved back is never swapped for an empty database, the new one isn't deleted before the old one
// is back, and a restore cut short (Bagman closed, a power cut) is undone at the next start. No Postgres, no ports.
const { test, beforeEach, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, rmSync } = fs;
const { tmpdir } = require("node:os");
const { join, basename } = require("node:path");

// unlinkSync that can be told to fail, like a scanner holding the file.
const realUnlink = fs.unlinkSync;
let failUnlink = () => false;
fs.unlinkSync = (p) => {
  if (failUnlink(String(p))) throw Object.assign(new Error("EBUSY: made-up lock"), { code: "EBUSY" });
  return realUnlink(p);
};
// renameSync that can be told to fail for some moves, the way a Defender or indexer lock does on Windows.
const realRename = fs.renameSync;
let failMove = () => false;
fs.renameSync = (from, to) => {
  if (failMove(String(from), String(to))) throw Object.assign(new Error("EBUSY: made-up lock"), { code: "EBUSY" });
  return realRename(from, to);
};
for (const m of ["../lib/config.cjs", "../lib/backup.cjs", "../lib/restore.cjs"]) delete require.cache[require.resolve(m)];
const { restoreBackup, undoCutShortRestore, MARKER } = require("../lib/restore.cjs");
const { pack } = require("../lib/backup.cjs");

const retry = { tries: 2, ms: 1 };
const now = new Date("2026-12-24T15:30:00Z");
beforeEach(() => { failMove = () => false; failUnlink = () => false; });
const made = [];
after(() => { for (const d of made) rmSync(d, { recursive: true, force: true }); });

// A data folder whose db/ holds made-up "old data", and a backup file.
function setup() {
  const dataDir = mkdtempSync(join(tmpdir(), "bagman-rsafe-"));
  made.push(dataDir);
  mkdirSync(join(dataDir, "db"));
  writeFileSync(join(dataDir, "db", "PG_VERSION"), "16");
  writeFileSync(join(dataDir, "db", "old-data"), "made-up old rows");
  const file = join(dataDir, "made-up-backup.json.gz");
  writeFileSync(file, pack({ app: "bagman", format: 1, created_at: "x", tables: { "auth.users": [], "public.accounts": [], "public.categories": [], "public.transactions": [] } }));
  return { dataDir, file };
}

// Stands in for startServices: a db/ folder (made if missing), and an import that fails or works.
function fakeServices(dataDir, { importFails = true, onStart = () => {} } = {}) {
  const starts = [];
  const start = async ({ migrateOnly }) => {
    const db = join(dataDir, "db");
    onStart(db);
    const fresh = !existsSync(db);
    mkdirSync(db, { recursive: true });
    if (fresh) writeFileSync(join(db, "PG_VERSION"), "16");
    starts.push({ fresh, migrateOnly, oldData: existsSync(join(db, "old-data")) });
    const client = {
      query: async (sql) => {
        if (importFails) throw new Error("made-up import failure");
        if (/information_schema\.tables/.test(sql)) return { rows: [] };
        if (/to_regclass/.test(sql)) return { rows: [{ ok: false }] };
        if (/pg_get_serial_sequence/.test(sql)) return { rows: [] };
        return { rows: [] };
      },
      release() {},
    };
    return { pool: { connect: async () => client }, migrations: { ok: true }, stop: async () => {}, restartApp: async () => {} };
  };
  return { start, starts, stop: async () => {} };
}

test("an old database folder that can't be moved back: nothing starts on an empty database, and nothing is deleted", async () => {
  const { dataDir, file } = setup();
  const s = fakeServices(dataDir);
  // The move back (db-before-restore-… → db) is locked; every other move works.
  failMove = (from, to) => basename(from).startsWith("db-before-restore-") && basename(to) === "db";
  const e = await restoreBackup({ file, dataDir, migrations: [], stop: s.stop, start: s.start, now, retry }).catch((x) => x);
  assert.ok(e instanceof Error);
  assert.equal(e.services, null, "nothing was started again");
  assert.equal(s.starts.length, 1, "only the restore's own start: no second start on an empty database");
  assert.equal(e.notPutBack, true);
  assert.equal(e.stage, "db", "so the start page offers Restore a backup");
  const aside = join(dataDir, "db-before-restore-20261224T153000");
  assert.equal(e.aside, aside);
  assert.ok(e.message.includes(aside), "the message says where the data is");
  assert.equal(readFileSync(join(aside, "old-data"), "utf8"), "made-up old rows", "the old data is still there");
  assert.ok(readdirSync(dataDir).some((f) => f.startsWith("db-failed-restore-")), "the new database was moved aside, not deleted");
  assert.ok(existsSync(join(dataDir, MARKER)), "the marker stays, so Try again or the next start puts it back");

  // Try again, once the lock has gone: the old folder comes back before anything opens.
  failMove = () => false;
  const r = await undoCutShortRestore({ dataDir, now, retry });
  assert.deepEqual(r, { undone: true, aside });
  assert.equal(readFileSync(join(dataDir, "db", "old-data"), "utf8"), "made-up old rows");
  assert.equal(existsSync(join(dataDir, MARKER)), false);
});

test("a failed restore whose new database can't be moved (services didn't stop) deletes nothing and starts nothing", async () => {
  const { dataDir, file } = setup();
  const s = fakeServices(dataDir);
  failMove = (from) => basename(from) === "db" && existsSync(join(from, "PG_VERSION")) && !existsSync(join(from, "old-data")); // the new db only
  const e = await restoreBackup({ file, dataDir, migrations: [], stop: s.stop, start: s.start, now, retry }).catch((x) => x);
  assert.equal(e.services, null);
  assert.equal(s.starts.length, 1);
  assert.ok(existsSync(join(dataDir, "db", "PG_VERSION")), "the new database wasn't half deleted");
  assert.ok(existsSync(join(dataDir, "db-before-restore-20261224T153000", "old-data")));
});

test("a failed restore that can put the old folder back starts on it, and clears the failed one and the marker", async () => {
  const { dataDir, file } = setup();
  const s = fakeServices(dataDir);
  const e = await restoreBackup({ file, dataDir, migrations: [], stop: s.stop, start: s.start, now, retry }).catch((x) => x);
  assert.ok(e.services, "started again");
  assert.equal(s.starts.length, 2);
  assert.equal(s.starts[1].oldData, true, "on the old data");
  assert.deepEqual(readdirSync(dataDir).filter((f) => f.startsWith("db-")), [], "no leftover folders");
  assert.equal(existsSync(join(dataDir, MARKER)), false);
});

test("a marker naming the old folder is written before the database moves, and goes once the restore has finished", async () => {
  const { dataDir, file } = setup();
  let seen = null;
  const s = fakeServices(dataDir, { importFails: false, onStart: (db) => { seen = { marker: JSON.parse(readFileSync(join(dataDir, MARKER), "utf8")), dbThere: existsSync(db) }; } });
  const r = await restoreBackup({ file, dataDir, migrations: [], stop: s.stop, start: s.start, now, retry });
  assert.equal(seen.marker.aside, "db-before-restore-20261224T153000", "the marker names the old folder");
  assert.equal(seen.dbThere, false, "and was there once db/ had moved");
  assert.ok(r.services);
  assert.equal(existsSync(join(dataDir, MARKER)), false, "gone after the restore finished");
  assert.ok(existsSync(join(r.aside, "old-data")), "the old folder is kept");
});

test("a restore cut short is undone at the next start: the half-filled database moves aside, the old one comes back", async () => {
  const { dataDir, file } = setup();
  // Bagman closed partway: the restore's start fills part of a new database and never returns, as if the process
  // ended there (Quit, a power cut). Nothing after it runs.
  const start = async () => {
    mkdirSync(join(dataDir, "db"), { recursive: true });
    writeFileSync(join(dataDir, "db", "PG_VERSION"), "16");
    writeFileSync(join(dataDir, "db", "half-filled"), "made-up");
    return new Promise(() => {});
  };
  void restoreBackup({ file, dataDir, migrations: [], stop: async () => {}, start, now, retry });
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(existsSync(join(dataDir, MARKER)), "left behind by the restore that was cut short");
  assert.ok(existsSync(join(dataDir, "db", "half-filled")));

  const logs = [];
  const r = await undoCutShortRestore({ dataDir, log: (m) => logs.push(m), now: new Date("2026-12-25T09:00:00Z"), retry });
  assert.equal(r.undone, true);
  assert.equal(readFileSync(join(dataDir, "db", "old-data"), "utf8"), "made-up old rows", "the old data is back in db/");
  const failed = readdirSync(dataDir).filter((f) => f.startsWith("db-failed-restore-"));
  assert.equal(failed.length, 1, "the half-filled one is kept aside");
  assert.ok(existsSync(join(dataDir, failed[0], "half-filled")));
  assert.equal(existsSync(join(dataDir, MARKER)), false);
  assert.equal(await undoCutShortRestore({ dataDir, retry }), null, "nothing to do the next time");
});

test("a cut-short restore whose old folder can't come back yet isn't opened; cut off before anything moved, nothing changes", async () => {
  const { dataDir } = setup();
  realRename(join(dataDir, "db"), join(dataDir, "db-before-restore-20261224T153000"));
  mkdirSync(join(dataDir, "db"));
  writeFileSync(join(dataDir, "db", "half-filled"), "made-up");
  writeFileSync(join(dataDir, MARKER), JSON.stringify({ aside: "db-before-restore-20261224T153000" }));
  failMove = (from) => basename(from).startsWith("db-before-restore-");
  const e = await undoCutShortRestore({ dataDir, retry }).catch((x) => x);
  assert.ok(e instanceof Error && e.notPutBack && e.stage === "db");
  assert.ok(e.message.includes("db-before-restore-20261224T153000"));
  assert.equal(existsSync(join(dataDir, "db")), false, "the half-filled one isn't left in db/ to be opened");
  assert.ok(existsSync(join(dataDir, MARKER)));
  failMove = () => false;
  assert.equal((await undoCutShortRestore({ dataDir, retry })).undone, true, "the next try puts it back");
  assert.ok(existsSync(join(dataDir, "db", "old-data")));

  // Marker written, then cut off before db/ moved: db/ is still the one from before.
  const two = setup();
  writeFileSync(join(two.dataDir, MARKER), JSON.stringify({ aside: "db-before-restore-20261224T153000" }));
  assert.deepEqual(await undoCutShortRestore({ dataDir: two.dataDir, retry }), { undone: false });
  assert.ok(existsSync(join(two.dataDir, "db", "old-data")));
  assert.equal(existsSync(join(two.dataDir, MARKER)), false);
  // A marker that can't be read changes nothing.
  writeFileSync(join(two.dataDir, MARKER), "{not json");
  await assert.rejects(undoCutShortRestore({ dataDir: two.dataDir, retry }), (x) => x.stage === "db");
  assert.ok(existsSync(join(two.dataDir, "db", "old-data")));
});

test("a finished restore whose marker can't be deleted isn't taken for a cut-short one at the next start", async () => {
  const { dataDir, file } = setup();
  const s = fakeServices(dataDir, { importFails: false });
  failUnlink = (p) => basename(p) === MARKER;
  const r = await restoreBackup({ file, dataDir, migrations: [], stop: s.stop, start: s.start, now, retry });
  assert.ok(r.services);
  failUnlink = () => false;
  writeFileSync(join(dataDir, "db", "restored-data"), "made-up restored rows");
  const next = await undoCutShortRestore({ dataDir, now, retry });
  assert.equal(next, null, "nothing to undo");
  assert.ok(existsSync(join(dataDir, "db", "restored-data")), "the restored database stays in place");
  assert.equal(existsSync(join(dataDir, MARKER)), false, "and the leftover marker is gone");
});
