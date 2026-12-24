// Breaking a restore (lib/restore.cjs) at every step it takes on disk, with plain folders standing in for the
// database (no Postgres, no ports):
//   killed     Bagman ends between any two steps (Quit, a crash, a power cut): the disk as it was then, and the next
//              start (undoCutShortRestore) must open the data from before the restore, or the finished restore.
//   disk full  every write from the nth on fails with ENOSPC: the data from before survives, and Bagman starts on it
//              or says where it is.
//   locked     every rename from the nth on fails (EBUSY, a virus scanner on Windows): the same.
// Every step is counted from one real run, so a new step in restore.cjs is covered without changing this file.
const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { tmpdir } = require("node:os");
const { join, basename, sep } = require("node:path");

const real = {};
const MUTATORS = ["renameSync", "rmSync", "unlinkSync", "openSync", "writeFileSync", "appendFileSync", "copyFileSync", "mkdirSync"];
const WRITES = new Set(["openSync", "writeFileSync", "appendFileSync", "copyFileSync", "mkdirSync"]);
let hook = null; // (name, args) => void, called before each change on disk under the folder being watched
let watching = null;
for (const name of MUTATORS) {
  real[name] = fs[name];
  fs[name] = function (...args) {
    const p = String(args[0]);
    if (hook && watching && (p === watching || p.startsWith(watching + sep))) {
      // openSync for reading changes nothing.
      if (!(name === "openSync" && (args[1] === undefined || args[1] === "r"))) {
        const h = hook;
        hook = null; // the hook's own copying isn't counted
        try { h(name, args); } finally { hook = h; }
      }
    }
    return real[name].apply(fs, args);
  };
}
for (const m of ["../lib/config.cjs", "../lib/backup.cjs", "../lib/restore.cjs"]) delete require.cache[require.resolve(m)];
const { restoreBackup, undoCutShortRestore, MARKER } = require("../lib/restore.cjs");
const { pack } = require("../lib/backup.cjs");

const retry = { tries: 2, ms: 1 };
const now = new Date("2026-12-24T15:30:00Z");
const made = [];
after(() => { hook = null; for (const d of made) real.rmSync(d, { recursive: true, force: true }); });
const read = (p) => { try { return fs.readFileSync(p, "utf8"); } catch { return null; } };
const ls = (d) => { try { return fs.readdirSync(d); } catch { return []; } };

// A data folder whose db/ holds made-up "old data", a backup and its receipts folder, and a backup file.
function setup() {
  const base = fs.mkdtempSync(join(tmpdir(), "bagman-rcrash-"));
  made.push(base);
  const dataDir = join(base, "data");
  real.mkdirSync(join(dataDir, "db"), { recursive: true });
  real.writeFileSync(join(dataDir, "db", "PG_VERSION"), "17");
  real.writeFileSync(join(dataDir, "db", "old-data"), "made-up old rows");
  real.mkdirSync(join(dataDir, "backups", "receipts"), { recursive: true });
  real.writeFileSync(join(dataDir, "backups", "receipts", `${"b".repeat(64)}.pdf`), "made-up receipt");
  const file = join(dataDir, "backups", "bagman-2026-12-20.json.gz");
  real.writeFileSync(file, pack({ app: "bagman", format: 1, created_at: "x", tables: { "auth.users": [], "public.accounts": [], "public.categories": [], "public.transactions": [], "public.schema_migrations": [{ name: "0001_a.sql" }] } })); // an older backup: the rest of the migrations run after it goes in
  return { base, dataDir, file };
}

// Stands in for startServices and the running database: start makes db/ if it's missing (initdb) and the import and
// the later migrations leave a file each in it, all through fs, so a full disk or a kill reaches them too.
function fakeServices(dataDir) {
  const starts = [];
  const client = (db) => ({
    query: async (sql) => {
      if (/^commit/.test(sql) && db) fs.writeFileSync(join(db, "restored"), "made-up restored rows");
      if (/json_agg/.test(sql)) return { rows: [{ rows: [] }] };
      if (/to_regclass/.test(sql)) return { rows: [{ ok: false }] };
      return { rows: [] };
    },
    release() {},
  });
  const start = async ({ migrateOnly }) => {
    const db = join(dataDir, "db");
    const fresh = !fs.existsSync(join(db, "PG_VERSION"));
    if (fresh) {
      fs.mkdirSync(db, { recursive: true });
      fs.writeFileSync(join(db, "PG_VERSION"), "17");
    }
    starts.push({ fresh, migrateOnly, oldData: fs.existsSync(join(db, "old-data")) });
    return { pool: { connect: async () => client(db) }, migrations: { ok: true }, stop: async () => {}, restartApp: async () => { fs.writeFileSync(join(db, "migrated"), "ok"); } };
  };
  const old = { connect: async () => client(null) }; // the running database, for the copy saved first
  return { start, starts, stop: async () => {}, pool: old };
}

const run = (dataDir, file, s) => restoreBackup({ file, dataDir, migrations: ["0001_a.sql", "0002_b.sql"], pool: s.pool, stop: s.stop, start: s.start, now, retry });
const finished = (db) => read(join(db, "restored")) !== null && read(join(db, "migrated")) !== null;

// What a start after this finds: the restore undone (the old data in db/) or the finished restore, nothing else, and
// the old data still somewhere in the data folder.
async function nextStart(dataDir, what) {
  const markerWas = fs.existsSync(join(dataDir, MARKER));
  await undoCutShortRestore({ dataDir, retry, now: new Date("2026-12-25T09:00:00Z") });
  const db = join(dataDir, "db");
  const old = read(join(db, "old-data")) === "made-up old rows";
  assert.ok(old || (finished(db) && !markerWas), `${what}: db/ holds ${ls(db).join(", ") || "nothing"} (a restore that didn't finish must not be opened)`);
  assert.equal(fs.existsSync(join(dataDir, MARKER)), false, `${what}: the marker is cleared`);
  const keptOld = old || ls(dataDir).some((f) => f.startsWith("db-before-restore-") && read(join(dataDir, f, "old-data")) === "made-up old rows");
  assert.ok(keptOld, `${what}: the old data is still in the data folder`);
  return old ? "old" : "restored";
}

test("killed between any two steps, the next start opens the data from before the restore, or the finished restore", async () => {
  const { base, dataDir, file } = setup();
  const s = fakeServices(dataDir);
  const shots = [];
  watching = dataDir;
  hook = (name, args) => {
    const to = join(base, `kill-${shots.length}`);
    fs.cpSync(dataDir, to, { recursive: true });
    shots.push({ to, step: `${name} ${basename(String(args[0]))}` });
  };
  try { await run(dataDir, file, s); } finally { hook = null; watching = null; }
  assert.ok(finished(join(dataDir, "db")), "the run itself finished");
  fs.cpSync(dataDir, join(base, "kill-end"), { recursive: true });
  shots.push({ to: join(base, "kill-end"), step: "after the last step" });
  assert.ok(shots.length >= 8, `steps seen: ${shots.map((x) => x.step).join(" | ")}`);
  const seen = new Set();
  for (const { to, step } of shots) seen.add(await nextStart(to, `killed before ${step}`));
  assert.deepEqual([...seen].sort(), ["old", "restored"], "both ends were reached");
});

for (const [mode, code, which] of [["disk full", "ENOSPC", (n) => WRITES.has(n)], ["locked", "EBUSY", (n) => n === "renameSync"]]) {
  test(`${mode} from any step on: the data from before survives, and Bagman starts on it or says where it is`, async () => {
    // How many such steps a restore takes.
    let total = 0;
    {
      const { dataDir, file } = setup();
      watching = dataDir;
      hook = (name) => { if (which(name)) total++; };
      try { await run(dataDir, file, fakeServices(dataDir)); } finally { hook = null; watching = null; }
    }
    assert.ok(total >= 3, `${mode}: ${total} steps`);
    for (let nth = 1; nth <= total; nth++) {
      const { dataDir, file } = setup();
      const s = fakeServices(dataDir);
      let count = 0;
      watching = dataDir;
      hook = (name, args) => {
        if (!which(name)) return;
        if (++count >= nth) throw Object.assign(new Error(`${code}: made-up, ${name} ${basename(String(args[0]))}`), { code });
      };
      let e = null, r = null;
      try { r = await run(dataDir, file, s); } catch (x) { e = x; } finally { hook = null; watching = null; }
      const what = `${mode} from step ${nth} of ${total}`;
      if (!e) assert.ok(finished(join(dataDir, "db")) || r.services, `${what}: said it finished`);
      else if (e.refused) assert.equal(read(join(dataDir, "db", "old-data")), "made-up old rows", `${what}: refused, nothing changed`);
      else if (e.services) assert.equal(s.starts.at(-1).oldData, true, `${what}: started again, on the old data (${e.message})`);
      else if (e.notPutBack) assert.equal(read(join(e.aside, "old-data")), "made-up old rows", `${what}: says where the data is (${e.message})`);
      else assert.match(e.message, /.+/, `${what}: says why`);
      if (e) assert.ok(s.starts.slice(1).every((x) => x.oldData), `${what}: no start again but on the old data`);
      // Space freed, lock gone: the next start.
      await nextStart(dataDir, what);
    }
  });
}
