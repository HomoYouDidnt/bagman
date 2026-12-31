// main.cjs runs only inside Electron, so these read its text: each piece of the data-safety wiring is there, in the
// place it has to be. The logic itself is tested in backup, restore, services, config and updater's own tests.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");

const main = readFileSync(join(__dirname, "..", "main.cjs"), "utf8");
const fn = (name) => {
  const at = main.search(new RegExp(`^(async )?function ${name}\\(`, "m"));
  assert.ok(at >= 0, `${name} is there`);
  const next = main.slice(at + 1).search(/^(async )?function |^\/\/ ----/m);
  return main.slice(at, next < 0 ? undefined : at + 1 + next);
};

test("the tray offers Restore a backup…, with the newest 10 and any other file", () => {
  assert.match(fn("buildTray"), /label: restoring \? "Restoring…" : "Restore a backup…", enabled: restoreOk\(\), submenu: restoring \? undefined : restoreItems\(\)/);
  const items = fn("restoreItems");
  assert.match(items, /listBackups\(backupsDir\(\)\)\.slice\(0, 10\)/);
  assert.match(items, /Choose a backup file…/);
});

test("a restore asks first, says the current data is replaced and saved first, then restores one at a time", () => {
  const ask = fn("confirmRestore");
  assert.match(ask, /buttons: \["Restore", "Cancel"\],\s+defaultId: 1,\s+cancelId: 1/, "Cancel is the default");
  assert.match(ask, /Your current data will be replaced by what's in this backup\. First Bagman saves a backup of your current data/);
  assert.match(ask, /if \(response === 0\) await doRestore\(file, label\)/);
  const go = fn("doRestore");
  assert.match(go, /oneAtATime\(\(\) =>\s+restoreBackup\(\{/);
  assert.match(go, /migrations: migrationNames\(appDir\)/);
  assert.match(go, /pool: services\?\.pool \?\? null/);
  assert.match(go, /startServicesNow\(\{ migrateOnly \}\)/);
  assert.match(go, /notify\("Backup restored"/);
  assert.ok(go.indexOf("r.services.dbMissing = false") < go.indexOf("await afterStart(r.services"), "no 'data may be missing' note after a restore");
  assert.match(go, /notify\("The restore didn't finish", "Bagman put your data back as it was/);
});

test("the start page offers a restore when the database won't start, and shows errors said before it loaded", () => {
  assert.match(fn("start"), /canRestore = e\?\.stage === "db" && listBackups\(backupsDir\(\)\)\.length > 0/);
  assert.match(main, /ipcMain\.handle\("desktop:restore", \(e\) => \{\s+if \(!fromStartPage\(e\)\)/);
  assert.match(main, /ipcMain\.handle\("desktop:info".*error: startError, canRestore: canRestore && !restoring/);
  const page = readFileSync(join(__dirname, "..", "ui", "start.js"), "utf8");
  assert.match(page, /\$\("restore"\)\.onclick = \(\) => d\.restore\(\)/);
  assert.match(page, /\$\("restore"\)\.hidden = !\(info && info\.canRestore\)/);
  assert.match(page, /if \(info\.error\) showError\(info\.error\)/);
  assert.match(readFileSync(join(__dirname, "..", "ui", "start.html"), "utf8"), /<button id="restore" hidden>Restore a backup…<\/button>/);
  // An error doesn't sit under "Opening your money…", and another copy already open gets no Try again that can't work.
  assert.match(page, /function showError[\s\S]*\$\("lead"\)\.textContent = "Bagman couldn't open\."/);
  assert.match(page, /\$\("retry"\)\.hidden = !!\(info && info\.secondCopy\)/);
  assert.match(main, /ipcMain\.handle\("desktop:info".*canRestore: canRestore && !restoring, secondCopy/);
});

test("a keys file that can't be read is shown in a window, never thrown before one", () => {
  const ready = main.slice(main.indexOf("app.whenReady()"));
  assert.doesNotMatch(ready, /loadSecrets\(/, "only through readKeys");
  assert.ok(ready.indexOf("createWindow()") < ready.indexOf("readKeys()"), "the window comes first");
  const keys = fn("readKeysOnce");
  assert.match(keys, /try \{\s+secrets = await loadSecrets\(dataDir, await crypt\(\)\)/);
  assert.match(fn("readKeys"), /keysReading \?\?= readKeysOnce\(\)/, "one read at a time, so two starts can't both make keys");
  assert.match(keys, /log\(`\[desktop\] couldn't read the keys file \(\$\{e\?\.code \?\? "unknown"\}\)`\)/, "the code only, never the error's text");
  assert.match(fn("showStartError"), /win\.show\(\)/);
  assert.match(fn("start"), /if \(!\(await readKeys\(\)\)\) return;/);
});

test("backups: one at a time, failures tracked, a warning after three days, the held-back note, leftovers cleared", () => {
  const b = fn("backup");
  assert.match(b, /oneAtATime\(/);
  assert.match(b, /onLog: log, onHeld: heldNote/);
  assert.match(b, /settings\.backupFailingSince \?\?= new Date\(\)\.toISOString\(\)/);
  assert.match(b, /settings\.backupFailingSince = null/);
  assert.match(fn("tick"), /await backup\(\)\.catch[^\n]*\n\s+backupWarning\(\);/);
  assert.match(fn("backupWarning"), /overdueNote\(\{ \.\.\.settings, told: settings\.notified\?\.\["backup-overdue"\] \}\)/);
  assert.match(fn("heldNote"), /if \(settings\.pruneHeld === key\) return;/);
  const ready = main.slice(main.indexOf("app.whenReady()"));
  assert.ok(ready.indexOf("cleanLeftovers(backupsDir())") > 0 && ready.indexOf("cleanLeftovers(backupsDir())") < ready.indexOf("await start()"));
});

test("a failed database update is said, and the update note doesn't claim the data is fine then", () => {
  const after = fn("afterStart");
  assert.match(after, /const migrationsFailed = services\.migrations\?\.ok === false;/);
  assert.match(after, /notify\("Bagman couldn't update its database"/);
  assert.match(after, /if \(dbMissing\) \{[\s\S]*notify\("Your Bagman data may be missing"/);
  assert.equal(main.split("Your data is as you left it.").length, 2, "said in one place");
  assert.match(fn("finishUpdate"), /if \(migrationsFailed\) notify\(`Bagman updated to \$\{r\.version\}, but its database didn't`[^\n]*\n\s+else notify\(`Bagman updated to \$\{r\.version\}`, "Your data is as you left it\."\)/);
  assert.match(fn("checkLastUpdate"), /if \(r\?\.ok\) \{\s+updateDone = r;/, "the success note waits for the start to finish");
  assert.ok(after.indexOf("finishUpdate(") < after.indexOf("running in"), "logged before 'running', as test/windows/update.mjs reads it");
});

test("the update's started marker is left once this version is open with its window and tray, not after the database", () => {
  assert.doesNotMatch(fn("afterStart"), /markStarted/, "a slow first start (migrations, Defender) can't run past the installer's wait");
  const ready = main.slice(main.indexOf("app.whenReady()"));
  const at = ready.indexOf("updater.markStarted(dataDir, app.getVersion())");
  assert.ok(at > 0, "left in whenReady");
  assert.ok(ready.indexOf("createWindow()") < at && ready.indexOf("buildTray()") < at, "after the window and tray exist");
  assert.ok(at < ready.indexOf("await start()"), "before the database starts");
  assert.ok(main.indexOf("app.requestSingleInstanceLock()") < main.indexOf("app.whenReady()"), "after the single-instance lock");
  assert.equal(main.split("updater.markStarted(").length, 2, "in one place");
});

test("a restore cut short is undone before the database opens, and Quit can't cut one short", () => {
  const st = fn("start");
  const undo = st.indexOf("await undoCutShortRestore({ dataDir, log })");
  assert.ok(undo > 0 && undo < st.indexOf("startServicesNow()"), "undone before db/ is opened");
  assert.match(st, /if \(undone\?\.undone\) notify\("Bagman undid a restore that was cut short"/);
  assert.match(fn("buildTray"), /\{ label: "Quit Bagman", enabled: !restoring, click: quit \}/);
  const go = fn("doRestore");
  assert.match(go, /restoreServices = await startServicesNow\(\{ migrateOnly \}\);\s+return restoreServices;/, "what the restore starts is known");
  const q = fn("quit");
  assert.match(q, /const during = restoreServices;[\s\S]*await stop\(\);\s+if \(during && during !== running\) await during\.stop\(\)/, "and Quit stops it");
});

test("a restore whose old database folder can't come back shows where the data is and starts nothing", () => {
  const go = fn("doRestore");
  const branch = go.slice(go.indexOf("} else if (e?.notPutBack) {"));
  assert.ok(go.indexOf("} else if (e?.notPutBack) {") > go.indexOf("} else if (e?.services) {"));
  assert.match(branch, /^[^]*?canRestore = listBackups\(backupsDir\(\)\)\.length > 0;\s+showStartError\(e\.message\);/);
  assert.doesNotMatch(branch.slice(0, branch.indexOf("} else {")), /afterStart|startServicesNow/);
});

test("a second backup on one day is labelled with its time in the restore list", () => {
  assert.match(fn("backupLabel"), /b\.kind === "daily" && b\.time \?/);
});

test("updating re-checks the downloaded zip first: gone or changed, Bagman stays open and fetches it again", () => {
  const body = main.slice(main.indexOf("async function applyUpdate()"), main.indexOf("// Runs a PowerShell file"));
  const check = body.indexOf("await updater.hashFile(zip)");
  assert.ok(check > 0, "the zip is hashed again before updating");
  assert.ok(check < body.indexOf("await backup({ force: true })") && check < body.indexOf("await quit()"), "before the backup and before closing");
  assert.match(body, /updateReady = null;/);
});

test("only the tray's Sync banks now asks the banks; the timed sync and the start never do", () => {
  assert.match(fn("tick"), /callTick\(\{ siteUrl: services\.siteUrl, key: services\.desktopKey, tz, sync, refresh: manual \}\)/);
  assert.match(fn("scheduleTicks"), /await tick\(\{ sync: true \}\);/, "the timed tick isn't manual");
  const manual = [...main.matchAll(/tick\(\{[^}]*manual: true[^}]*\}\)/g)].map((m) => m[0]);
  assert.deepEqual(manual, ["tick({ sync: true, manual: true })"], "one place presses it: the tray item");
  assert.match(main, /label: tickRunning \? "Syncing…" : "Sync banks now", enabled: !!services && !tickRunning, click: \(\) => tick\(\{ sync: true, manual: true \}\)/);
});

// Dec 31, 2026: Electron warned that safeStorage's sync calls are going; and a Bagman opened by an older update
// script stayed tied to that script's console window.
test("keys use safeStorage's async calls only; a start tied to a console starts again without it", () => {
  assert.doesNotMatch(main, /safeStorage\.(isEncryptionAvailable|encryptString|decryptString)\(/, "no deprecated calls");
  assert.match(main, /safeStorage\.isAsyncEncryptionAvailable\(\)/);
  assert.match(main, /safeStorage\.decryptStringAsync\(b\)\)\.result/);
  const head = main.slice(0, main.indexOf("app.requestSingleInstanceLock()"));
  assert.match(head, /const onConsole = process\.platform === "win32" && app\.isPackaged && !process\.env\.ELECTRON_NO_ATTACH_CONSOLE/);
  assert.match(head, /process\.env\.ELECTRON_NO_ATTACH_CONSOLE = "1";\s+app\.relaunch\(\);\s+app\.exit\(0\);/, "set before the relaunch, so the new copy can't loop");
  assert.match(main, /app\.whenReady\(\)\.then\(async \(\) => \{\s+if \(onConsole\) return;/);
  assert.match(main, /writeFileSync\(hidden, "\\ufeff" \+ updater\.hiddenScript\(\{ applyFile: script \}\), "utf16le"\)/);
});
