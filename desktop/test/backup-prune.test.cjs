// Backups that keep the good ones: pruning that can't clear real backups after the database came back empty, a
// month's first kept for half a year, one bad receipt file that can't stop a backup, a warning when backups stop
// working, and files flushed before they're named. No Postgres: a stand-in pool answers the export's queries.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { mkdtempSync, rmSync, readdirSync, writeFileSync, mkdirSync, existsSync } = fs;
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { dailyBackup, pack, unpack, overdueNote, cleanLeftovers, listBackups, backupTransactions } = require("../lib/backup.cjs");

const made = (n) => Array.from({ length: n }, (_, i) => ({ id: `00000000-0000-0000-0000-${String(i).padStart(12, "0")}`, amount: i + 1, name: `Made-up shop ${i}` }));
const file = (n) => ({ app: "bagman", format: 1, created_at: "x", tables: { "auth.users": [], "public.transactions": made(n) } });
function fakePool(n) {
  const client = {
    query: async (sql) => {
      if (/information_schema\.tables/.test(sql)) return { rows: [{ t: "public.transactions" }] };
      if (/json_agg/.test(sql)) return { rows: [{ rows: /from public\.transactions/.test(sql) ? made(n()) : [] }] };
      return { rows: [] };
    },
    release() {},
  };
  return { connect: async () => client };
}
const day = (d) => new Date(`${d}T12:00:00Z`);
const tmp = (p) => mkdtempSync(join(tmpdir(), p));

test("a run of near-empty backups can't prune the older ones that hold real data", async () => {
  const dir = tmp("bagman-drop-");
  try {
    for (let d = 1; d <= 14; d++) writeFileSync(join(dir, `bagman-2026-11-${String(d).padStart(2, "0")}.json.gz`), pack(file(30)));
    // db/ went missing and Postgres was set up again, empty: a month of empty backups follows.
    const held = [];
    for (let d = 15; d <= 30; d++) await dailyBackup(fakePool(() => 0), dir, { now: day(`2026-11-${d}`), onHeld: (h) => held.push(h) });
    for (let d = 1; d <= 14; d++) await dailyBackup(fakePool(() => 0), dir, { now: day(`2026-12-${String(d).padStart(2, "0")}`), onHeld: (h) => held.push(h) });
    const left = readdirSync(dir);
    for (let d = 1; d <= 14; d++) assert.ok(left.includes(`bagman-2026-11-${String(d).padStart(2, "0")}.json.gz`), `Nov ${d}, with real data, is kept`);
    assert.ok(held.length > 0 && held[0].newCount === 0 && held[0].held[0].transactions === 30, "and that's reported");
    assert.ok(held.every((h) => h.held[0].name === held[0].held[0].name), "always naming the same oldest one, so it's said once");
    assert.equal(left.filter((f) => /^bagman-2026-12-/.test(f)).length, 14, "the newest 14 are there too");
    assert.ok(!left.includes("bagman-2026-11-15.json.gz"), "the empty ones still rotate");
    // A normal small change prunes as before: 29 of 30 is no drop.
    const dir2 = tmp("bagman-nodrop-");
    for (let d = 1; d <= 15; d++) writeFileSync(join(dir2, `bagman-2026-11-${String(d).padStart(2, "0")}.json.gz`), pack(file(30)));
    await dailyBackup(fakePool(() => 29), dir2, { now: day("2026-11-16"), onHeld: () => assert.fail("not a drop") });
    assert.ok(!readdirSync(dir2).includes("bagman-2026-11-02.json.gz"));
    rmSync(dir2, { recursive: true, force: true });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the first backup of each month is kept for six months besides the newest 14", async () => {
  const dir = tmp("bagman-month-");
  try {
    for (const m of ["05", "06", "07", "08", "09", "10", "11"]) {
      writeFileSync(join(dir, `bagman-2026-${m}-01.json.gz`), pack(file(5)));
      writeFileSync(join(dir, `bagman-2026-${m}-02.json.gz`), pack(file(5)));
    }
    for (let d = 1; d <= 14; d++) writeFileSync(join(dir, `bagman-2026-12-${String(d).padStart(2, "0")}.json.gz`), pack(file(5)));
    await dailyBackup(fakePool(() => 5), dir, { now: day("2026-12-15") });
    const left = readdirSync(dir).sort();
    assert.deepEqual(left.filter((f) => !/^bagman-2026-12-/.test(f)), ["07", "08", "09", "10", "11"].map((m) => `bagman-2026-${m}-01.json.gz`));
    assert.ok(left.includes("bagman-2026-12-01.json.gz"), "December's first stays, though it's past the newest 14");
    assert.equal(left.length, 5 + 1 + 14);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a receipt file that can't be copied is skipped and logged; the backup still happens", async () => {
  const dir = tmp("bagman-rcpt-bad-");
  try {
    const receipts = join(dir, "receipts");
    mkdirSync(join(receipts, `${"a".repeat(64)}.pdf`), { recursive: true }); // a folder where a file should be
    writeFileSync(join(receipts, `${"b".repeat(64)}.pdf`), "%PDF-1 made up");
    const logs = [];
    const p = await dailyBackup(fakePool(() => 3), join(dir, "backups"), { now: day("2026-12-20"), receipts, onLog: (m) => logs.push(m) });
    assert.ok(p && existsSync(p), "the database backup was written");
    assert.equal(unpack(fs.readFileSync(p)).tables["public.transactions"].length, 3);
    assert.deepEqual(readdirSync(join(dir, "backups", "receipts")), [`${"b".repeat(64)}.pdf`], "the good receipt was copied");
    assert.ok(logs.some((l) => l.includes(`couldn't copy receipt ${"a".repeat(64)}.pdf`)), logs.join("\n"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("no backup for three days: said once a day, never before", () => {
  const now = new Date("2026-12-24T15:00:00Z");
  assert.equal(overdueNote({ lastBackup: "2026-12-22T15:00:00Z" }, now), null, "two days is fine");
  const n = overdueNote({ lastBackup: "2026-12-20T15:00:00Z" }, now);
  assert.match(n.title, /hasn't backed up for 4 days/);
  assert.match(n.body, /The last backup that worked was on Dec 20/);
  assert.equal(n.day, "2026-12-24");
  assert.equal(overdueNote({ lastBackup: "2026-12-20T15:00:00Z", told: "2026-12-24" }, now), null, "once a day");
  assert.ok(overdueNote({ lastBackup: "2026-12-20T15:00:00Z", told: "2026-12-23" }, now), "and again the next day");
  assert.match(overdueNote({ lastBackup: null, backupFailingSince: "2026-12-19T00:00:00Z" }, now).body, /No backup has worked yet/);
  assert.equal(overdueNote({}, now), null, "a new install that hasn't tried yet");
});

test("leftover half-written files are cleared at start; backups are flushed before they're named", async () => {
  const dir = tmp("bagman-left-");
  const seen = [];
  const { fsyncSync, renameSync, openSync } = fs;
  const fds = new Map();
  try {
    mkdirSync(join(dir, "receipts"));
    writeFileSync(join(dir, "bagman-2026-12-20.json.gz.tmp"), "half");
    writeFileSync(join(dir, "bagman-2026-12-19.json.gz"), pack(file(1)));
    writeFileSync(join(dir, "receipts", `${"c".repeat(64)}.pdf.tmp`), "half");
    assert.equal(cleanLeftovers(dir), 2);
    assert.deepEqual(readdirSync(dir).sort(), ["bagman-2026-12-19.json.gz", "receipts"]);
    assert.deepEqual(readdirSync(join(dir, "receipts")), []);
    assert.equal(cleanLeftovers(join(dir, "none")), 0);

    fs.openSync = (p, ...a) => { const fd = openSync(p, ...a); fds.set(fd, String(p)); return fd; };
    fs.fsyncSync = (fd) => { seen.push(["fsync", fds.get(fd)]); return fsyncSync(fd); };
    fs.renameSync = (a, b) => { seen.push(["rename", String(a)]); return renameSync(a, b); };
    for (const m of ["../lib/config.cjs", "../lib/backup.cjs"]) delete require.cache[require.resolve(m)];
    const fresh = require("../lib/backup.cjs");
    await fresh.dailyBackup(fakePool(() => 1), dir, { now: day("2026-12-20") });
    const t = join(dir, "bagman-2026-12-20.json.gz.tmp");
    assert.deepEqual(seen.filter(([, p]) => p === t), [["fsync", t], ["rename", t]]);
  } finally {
    Object.assign(fs, { fsyncSync, renameSync, openSync });
    rmSync(dir, { recursive: true, force: true });
  }
});

test("backups are listed newest first, safety copies too, with their transaction counts", () => {
  const dir = tmp("bagman-list-");
  try {
    writeFileSync(join(dir, "broke-2026-12-01.json.gz"), pack({ ...file(2), app: "broke" }));
    writeFileSync(join(dir, "bagman-2026-12-03.json.gz"), pack(file(4)));
    writeFileSync(join(dir, "bagman-2026-12-02T101500-before-restore.json.gz"), pack(file(3)));
    writeFileSync(join(dir, "notes.txt"), "not a backup");
    const l = listBackups(dir);
    assert.deepEqual(l.map((b) => [b.name, b.kind]), [["bagman-2026-12-03.json.gz", "daily"], ["bagman-2026-12-02T101500-before-restore.json.gz", "safety"], ["broke-2026-12-01.json.gz", "daily"]]);
    assert.deepEqual(l.map((b) => backupTransactions(b.path)), [4, 3, 2]);
    assert.deepEqual(listBackups(join(dir, "none")), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Back up now on a day whose backup holds far more transactions keeps that one and saves the new one beside it", async () => {
  const dir = tmp("bagman-force-");
  try {
    const logs = [];
    writeFileSync(join(dir, "bagman-2026-12-01.json.gz"), pack(file(29))); // December's first, kept for months
    await dailyBackup(fakePool(() => 30), dir, { now: new Date("2026-12-24T08:00:00Z") });
    // db/ went missing and Bagman started empty; Back up now (or the backup before an update) runs.
    const p = await dailyBackup(fakePool(() => 0), dir, { now: new Date("2026-12-24T15:30:05Z"), force: true, onLog: (m) => logs.push(m) });
    assert.equal(p, join(dir, "bagman-2026-12-24T153005.json.gz"), "saved under the time");
    assert.equal(unpack(fs.readFileSync(join(dir, "bagman-2026-12-24.json.gz"))).tables["public.transactions"].length, 30, "today's good one is kept");
    assert.equal(unpack(fs.readFileSync(p)).tables["public.transactions"].length, 0);
    assert.ok(logs.some((l) => /today's bagman-2026-12-24\.json\.gz has 30 transactions, far more than this one \(0\)/.test(l)), logs.join("\n"));
    // Both are listed for a restore, the newer first, with its time; neither is "today's done" twice.
    const l = listBackups(dir);
    assert.deepEqual(l.map((b) => [b.name, b.kind, b.time]), [["bagman-2026-12-24T153005.json.gz", "daily", "153005"], ["bagman-2026-12-24.json.gz", "daily", null], ["bagman-2026-12-01.json.gz", "daily", null]]);
    assert.equal(await dailyBackup(fakePool(() => 0), dir, { now: new Date("2026-12-24T18:00:00Z") }), null);
    // An ordinary Back up now (about as many transactions) still replaces today's.
    const q = await dailyBackup(fakePool(() => 29), dir, { now: new Date("2026-12-24T19:00:00Z"), force: true });
    assert.equal(q, join(dir, "bagman-2026-12-24.json.gz"));
    // Later days prune the extra file like any other, and the richer one is held back as before.
    for (let d = 25; d <= 31; d++) await dailyBackup(fakePool(() => 29), dir, { now: day(`2026-12-${d}`), keep: 3 });
    const left = readdirSync(dir);
    assert.ok(!left.includes("bagman-2026-12-24T153005.json.gz"), "the extra one rotates out");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("pruning keeps a backup it can't read, and a delete that fails doesn't stop the backup", async () => {
  const dir = tmp("bagman-prune-err-");
  const { unlinkSync } = fs;
  try {
    // Old enough to prune, but not gzip: its count can't be read. (Nov 1 is the month's first, kept anyway.)
    writeFileSync(join(dir, "bagman-2026-11-01.json.gz"), pack(file(5)));
    writeFileSync(join(dir, "bagman-2026-11-02.json.gz"), "made-up, not a backup");
    for (let d = 3; d <= 20; d++) writeFileSync(join(dir, `bagman-2026-11-${String(d).padStart(2, "0")}.json.gz`), pack(file(5)));
    const logs = [];
    await dailyBackup(fakePool(() => 5), dir, { now: day("2026-11-21"), onLog: (m) => logs.push(m) });
    assert.ok(readdirSync(dir).includes("bagman-2026-11-02.json.gz"), "kept, since what it holds isn't known");
    assert.ok(logs.some((l) => /couldn't read bagman-2026-11-02\.json\.gz .*keeping it/.test(l)), logs.join("\n"));

    // Every delete fails (a file held open: EPERM). The backup is still written, receipts still copied, no throw.
    fs.unlinkSync = (p) => { if (/bagman-.*\.json\.gz$/.test(String(p))) throw Object.assign(new Error("EPERM: made-up"), { code: "EPERM" }); return unlinkSync(p); };
    for (const m of ["../lib/config.cjs", "../lib/backup.cjs"]) delete require.cache[require.resolve(m)];
    const fresh = require("../lib/backup.cjs");
    for (let i = 0; i < 7; i++) writeFileSync(join(dir, `bagman-2026-11-1${i}T101500-before-restore.json.gz`), pack(file(1)));
    const receipts = join(dir, "data-receipts");
    mkdirSync(receipts);
    writeFileSync(join(receipts, `${"d".repeat(64)}.pdf`), "%PDF-1 made up");
    const logs2 = [];
    const p = await fresh.dailyBackup(fakePool(() => 5), dir, { now: day("2026-11-22"), receipts, onLog: (m) => logs2.push(m) });
    assert.equal(p, join(dir, "bagman-2026-11-22.json.gz"));
    assert.ok(existsSync(join(dir, "receipts", `${"d".repeat(64)}.pdf`)), "receipts were still mirrored");
    assert.ok(logs2.some((l) => /couldn't delete old backup bagman-2026-11-0\d\.json\.gz: EPERM/.test(l)), logs2.join("\n"));
    assert.ok(logs2.some((l) => /couldn't delete old backup bagman-2026-11-1\dT101500-before-restore\.json\.gz: EPERM/.test(l)), "safety copies too");
  } finally {
    fs.unlinkSync = unlinkSync;
    for (const m of ["../lib/config.cjs", "../lib/backup.cjs"]) delete require.cache[require.resolve(m)];
    rmSync(dir, { recursive: true, force: true });
  }
});
