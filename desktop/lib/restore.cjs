// Putting a backup back, as the tray's Restore a backup does. Plain Node, so it's tested on its own.
//
// A restore always fills a new database, so a backup from an older Bagman comes back right: the new database is
// brought to the backup's own version (its schema_migrations), the backup goes in, and Bagman's server then starts
// with every migration, so the newer ones run on the restored rows the way they ran on everyone else's. Filling the
// current database instead would skip what those migrations did to rows (0047's essential categories, say).
//
// Nothing is lost on the way: what's there now is saved first as a backup of its own (when the database runs), and
// the old database folder is kept beside the new one (db-before-restore-<time>). If anything fails, the new database
// is moved aside too (db-failed-restore-<time>), the old folder goes back and Bagman starts on it again. Only once the
// old folder is back is the failed one deleted; if the old folder can't come back, Bagman doesn't start at all, since
// it would start on a new, empty database and look as if the data were gone.
//
// A restore cut short (Bagman closed partway, a power cut) is noticed at the next start: a marker file
// (restore-in-progress.json, naming the old folder) is written before the database moves, and goes only once the
// restore has finished or been undone. undoCutShortRestore puts things back from it before Bagman opens db/.
const { existsSync, readFileSync, renameSync, rmSync, readdirSync, unlinkSync, writeFileSync } = require("node:fs");
const { basename, join } = require("node:path");
const { checkBackup, importData, unpack, safetyBackup, mirrorReceipts } = require("./backup.cjs");
const { durableWrite } = require("./config.cjs");

// The migrations to bring a new database to before the backup goes in: null for all of this version's (the backup is
// as new as this Bagman), or the backup's own list. A backup from a newer Bagman can't come back into this one.
function backupLevel(data, current) {
  const rows = data?.tables?.["public.schema_migrations"];
  const names = Array.isArray(rows) ? rows.map((r) => r?.name).filter((n) => typeof n === "string") : [];
  if (!names.length) return null;
  if (names.some((n) => !current.includes(n))) {
    throw Object.assign(new Error("This backup is from a newer Bagman than this one. Update Bagman, then restore it."), { code: "BACKUP_NEWER" });
  }
  return current.every((n) => names.includes(n)) ? null : current.filter((n) => names.includes(n));
}

const migrationNames = (appDir) => {
  try {
    return readdirSync(join(appDir, "supabase", "migrations")).filter((f) => f.endsWith(".sql")).sort();
  } catch {
    return [];
  }
};

// Windows can hold a database file for a moment after Postgres stops (and Defender or the indexer for longer).
async function renameSoon(from, to, { tries = 20, ms = 500 } = {}) {
  for (let i = 0; ; i++) {
    try {
      return renameSync(from, to);
    } catch (e) {
      if (i >= tries - 1) throw e;
      await new Promise((r) => setTimeout(r, ms));
    }
  }
}

const MARKER = "restore-in-progress.json";
const markerPath = (dataDir) => join(dataDir, MARKER);
const stampOf = (now) => now.toISOString().replace(/[-:]/g, "").slice(0, 15);
function readMarker(dataDir) {
  let text;
  try { text = readFileSync(markerPath(dataDir), "utf8"); } catch { return null; }
  try {
    const m = JSON.parse(text);
    // A finished restore whose marker couldn't be deleted (a scanner held it) says so instead: nothing to undo.
    if (m?.done === true) { try { unlinkSync(markerPath(dataDir)); } catch {} return null; }
    if (m?.aside === null) return { aside: null };
    if (typeof m?.aside === "string" && /^db-before-restore-[\w.-]+$/.test(m.aside)) return { aside: m.aside };
    return { aside: null, unreadable: true };
  } catch {
    return { aside: null, unreadable: true };
  }
}
const writeMarker = (dataDir, aside, now) => durableWrite(markerPath(dataDir), JSON.stringify({ aside: aside ? basename(aside) : null, started: now.toISOString() }));
function clearMarker(dataDir, log) {
  try { unlinkSync(markerPath(dataDir)); } catch (e) {
    if (e?.code === "ENOENT") return;
    log(`[restore] couldn't remove ${MARKER}: ${e?.code ?? e?.message}`);
    // Left as it was, the next start would take a finished restore for a cut-short one and undo it. Marked done
    // instead, the next start just removes it.
    const done = JSON.stringify({ done: true });
    try { durableWrite(markerPath(dataDir), done); } catch {
      // Replacing it can be refused where writing into it isn't (a scanner that shares the file for writing).
      try { writeFileSync(markerPath(dataDir), done); } catch (e2) { log(`[restore] couldn't mark ${MARKER} done either: ${e2?.code ?? e2?.message}`); }
    }
  }
}

// What the start page says when the old database folder couldn't be put back.
const notBackText = (aside) =>
  `Bagman couldn't put your database folder back after a restore that didn't finish, so it didn't start: it would have started on a new, empty database. Your data is safe in ${aside}. Press Try again to put it back (if that doesn't work, restart the computer first), or restore a backup.`;
const notBack = (aside, cause, extra = {}) => Object.assign(new Error(notBackText(aside)), { notPutBack: true, aside, stage: "db", services: null, cause, ...extra });

// Moves the half-filled new database out of the way (db-failed-restore-<time>), then the old folder back to db/. The
// failed one is deleted only after that. Throws if either move fails; nothing is deleted then.
async function putBack({ dataDir, aside, now, log, retry, keepFailed = false }) {
  const db = join(dataDir, "db");
  let failed = null;
  if (existsSync(db)) {
    failed = join(dataDir, `db-failed-restore-${stampOf(now)}`);
    if (existsSync(failed)) failed = `${failed}-${Date.now()}`;
    await renameSoon(db, failed, retry);
  }
  if (aside) await renameSoon(aside, db, retry);
  if (failed && keepFailed) log(`[restore] kept the database from the restore that didn't finish in ${failed}`);
  else if (failed) {
    try { rmSync(failed, { recursive: true, force: true }); } catch (e) { log(`[restore] couldn't delete ${failed} (${e?.code ?? e?.message}); it can go`); }
  }
}

/**
 * At start, before the database opens: a restore that was cut short is undone. Returns null when there was none,
 * { undone: true, aside } once the folder from before it is back in db/ (aside null: there was none, and the
 * half-filled one is moved out of the way), or { undone: false } when it was cut off before anything moved. Throws (stage "db", notPutBack) when it can't be put
 * back; the marker stays, so the next start tries again.
 */
async function undoCutShortRestore({ dataDir, log = () => {}, now = new Date(), retry } = {}) {
  const m = readMarker(dataDir);
  if (!m) return null;
  const aside = m.aside ? join(dataDir, m.aside) : null;
  if (m.unreadable) {
    // Can't tell which folder: change nothing and say so, rather than open a half-filled database.
    throw Object.assign(new Error(`Bagman found that a restore didn't finish, but couldn't read which database folder it kept (${markerPath(dataDir)}). Your old database folder is still in Bagman's data folder as db-before-restore-…; nothing was deleted.`), { stage: "db", notPutBack: true, services: null });
  }
  if (aside && !existsSync(aside)) {
    // The old folder never moved (cut off before it did) or is back already: db/ is the one from before.
    log(`[restore] a restore was cut short before its database moved; nothing to undo`);
    clearMarker(dataDir, log);
    return { undone: false };
  }
  log(`[restore] a restore was cut short; putting back ${aside ?? "no database (there was none before it)"}`);
  try {
    // Kept, not deleted: at a start nobody can be sure what it holds.
    await putBack({ dataDir, aside, now, log, retry, keepFailed: true });
  } catch (e) {
    log(`[restore] couldn't undo it (${e?.code ?? e?.message}); the old database folder is still in ${aside}`);
    throw aside ? notBack(aside, e) : Object.assign(new Error(`A restore didn't finish, and Bagman couldn't move its half-filled database out of the way (${e?.code ?? e?.message}), so it didn't open it. Press Try again, or restart the computer and open Bagman again.`), { stage: "db", notPutBack: true, services: null });
  }
  clearMarker(dataDir, log);
  log("[restore] undone; the database from before that restore is back");
  return { undone: true, aside };
}

/**
 * file        the backup to put back
 * dataDir     the app's data folder (db/, backups/, receipts/)
 * migrations  this version's migration names (migrationNames)
 * pool        the running database's, for the safety copy; null when it won't start
 * stop()      stops everything that runs
 * start({ migrateOnly }) starts everything and gives back services ({ pool, migrations, restartApp, stop })
 * Returns { services, counts, safety, aside }. On failure throws: with e.refused when nothing was stopped or changed,
 * otherwise with e.services, what started again on the old database (or null). e.notPutBack: the old folder
 * (e.aside) couldn't be put back, so nothing was started and e.message says where the data is.
 */
async function restoreBackup({ file, dataDir, migrations, pool = null, stop, start, log = () => {}, now = new Date(), retry }) {
  // Anything wrong before Bagman stops leaves everything as it was: e.refused says so.
  const refuse = (e) => { throw Object.assign(e instanceof Error ? e : new Error(String(e)), { refused: true }); };
  let data;
  try {
    data = checkBackup(unpack(readFileSync(file)));
  } catch (e) {
    refuse(e?.code === "ENOENT" ? Object.assign(new Error("That backup file isn't there any more."), { code: "ENOENT" }) : e?.code === "BACKUP_NEWER" || e?.code === "BACKUP_BROKEN" ? e : new Error("That isn't a Bagman backup."));
  }
  let only;
  try { only = backupLevel(data, migrations); } catch (e) { refuse(e); }
  const backups = join(dataDir, "backups");
  const safety = pool ? await safetyBackup(pool, backups, now).catch((e) => refuse(new Error(`Bagman couldn't save a backup of your current data first, so it didn't restore (${e?.code ?? e?.message})`))) : null;
  if (safety) log(`[restore] saved what was there first: ${safety}`);
  await stop();
  // An earlier restore that couldn't be undone: its old folder goes back first, so that's the one kept aside now.
  await undoCutShortRestore({ dataDir, log, now, retry }).catch((e) => { throw Object.assign(e, { safety }); });
  const db = join(dataDir, "db");
  const aside = existsSync(db) ? join(dataDir, `db-before-restore-${stampOf(now)}`) : null;
  let services = null;
  let moved = false;
  try {
    writeMarker(dataDir, aside, now);
  } catch (e) {
    log(`[restore] couldn't write ${MARKER} (${e?.code ?? e?.message}); not restoring`);
    let back = null;
    try { back = await start({ migrateOnly: null }); } catch (e2) { log(`[restore] Bagman didn't start again afterwards: ${e2?.message}`); }
    throw Object.assign(new Error(`Bagman couldn't get ready to restore (${e?.code ?? e?.message}), so nothing changed.`), { services: back, safety });
  }
  try {
    if (aside) {
      await renameSoon(db, aside, retry);
      moved = true;
      log(`[restore] kept the old database folder as ${aside}`);
    }
    services = await start({ migrateOnly: only });
    if (services.migrations?.ok !== true) throw new Error(`the new database wasn't ready: ${services.migrations?.error ?? "no word from the database update"}`);
    const client = await services.pool.connect();
    let counts;
    try {
      counts = await importData(client, data);
    } finally {
      client.release();
    }
    mirrorReceipts(join(backups, "receipts"), join(dataDir, "receipts"), log);
    if (only) {
      log(`[restore] the backup was at ${only.length} of ${migrations.length} database updates; running the rest on it`);
      await services.restartApp({ migrateOnly: null });
      if (services.migrations?.ok !== true) throw new Error(`the newer database updates didn't run on the backup: ${services.migrations?.error ?? "no word from the database update"}`);
    }
    clearMarker(dataDir, log);
    return { services, counts, safety, aside };
  } catch (e) {
    log(`[restore] didn't finish: ${e?.message}; putting the database back as it was`);
    await services?.stop().catch((e2) => log(`[restore] stopping the new database: ${e2?.message}`));
    // If the old folder never moved, db/ is still the old one and nothing needs moving.
    try {
      if (moved || !aside) await putBack({ dataDir, aside: moved ? aside : null, now, log, retry });
    } catch (e2) {
      log(`[restore] couldn't put the old database folder back (${e2?.code ?? e2?.message}); it's still in ${aside ?? "(none)"}`);
      // Started now, Bagman would open a new, empty database (or the half-filled one). The marker stays for Try again.
      if (moved) throw notBack(aside, e, { safety });
      throw Object.assign(e instanceof Error ? e : new Error(String(e)), { services: null, safety });
    }
    clearMarker(dataDir, log);
    let back = null;
    try {
      back = await start({ migrateOnly: null });
    } catch (e2) {
      log(`[restore] Bagman didn't start again afterwards: ${e2?.message}`);
    }
    throw Object.assign(e instanceof Error ? e : new Error(String(e)), { services: back, safety });
  }
}

module.exports = { restoreBackup, undoCutShortRestore, backupLevel, migrationNames, MARKER };
