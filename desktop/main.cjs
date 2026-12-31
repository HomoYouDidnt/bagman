// Bagman as a desktop app: one window, a tray icon, and everything Bagman needs started and stopped for you.
// Closing the window keeps Bagman in the tray, where it syncs your banks every few hours, warns you the day before a
// bill and backs up your data once a day. Quit from the tray to stop it.
const { app, BrowserWindow, Tray, Menu, Notification, ipcMain, shell, safeStorage, nativeImage, powerMonitor, session, dialog } = require("electron");
const { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, renameSync, watch, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const { loadSettings, saveSettings, loadSecrets, loginDefault } = require("./lib/config.cjs");
const { startServices, ANOTHER_COPY } = require("./lib/services.cjs");
const { findPostgrest } = require("./lib/postgrest.cjs");
const { dailyBackup, listBackups, knownTransactions, backupTransactions, cleanLeftovers, overdueNote } = require("./lib/backup.cjs");
const { restoreBackup, undoCutShortRestore, migrationNames } = require("./lib/restore.cjs");
const { runCarryOver } = require("./lib/carry-over.cjs");
const { renameEnvKeys } = require("./lib/legacy-names.cjs");
const { callTick, newReminders, reminderText, leftLine, syncNote, newLinkAlerts, linkAlertText, newBigAlerts, bigAlertText, newSigninAlerts, signinAlertText, newQuietAlerts, quietAlertText, quietLine, offGap, offNote } = require("./lib/tick.cjs");
const updater = require("./lib/updater.cjs");

const APP_ID = "com.bagman.desktop";
app.setAppUserModelId(APP_ID); // Windows shows notifications under this name

// Tests point this elsewhere; a normal start never sets it. Otherwise %APPDATA%\Bagman. Set before the
// single-instance lock, which lives there.
const earlyLog = [];
if (process.env.BAGMAN_DESKTOP_DATA) app.setPath("userData", process.env.BAGMAN_DESKTOP_DATA);
else app.setPath("userData", join(app.getPath("appData"), "Bagman"));
// Opened by an update script from 0.5.5 or earlier, Electron joined that script's console: its window stayed up after
// the update, Electron's warnings printed in it, and closing it closed Bagman. Then this start leaves at once and
// Bagman starts again on its own, with no console (app.relaunch waits for this one to exit). Newer scripts open
// Bagman with ELECTRON_NO_ATTACH_CONSOLE set, so this never happens for them.
const onConsole = process.platform === "win32" && app.isPackaged && !process.env.ELECTRON_NO_ATTACH_CONSOLE && !!(process.stdout?.isTTY || process.stderr?.isTTY);
if (onConsole) {
  process.env.ELECTRON_NO_ATTACH_CONSOLE = "1";
  app.relaunch();
  app.exit(0);
}
if (!onConsole && !app.requestSingleInstanceLock()) app.exit(0);
const dataDir = app.getPath("userData");
const logDir = join(dataDir, "logs");
const appDir = app.isPackaged ? join(process.resourcesPath, "app-server") : join(__dirname, "app-server");
const binDirs = process.env.BAGMAN_DESKTOP_BIN ? [process.env.BAGMAN_DESKTOP_BIN] : app.isPackaged ? [join(process.resourcesPath, "postgrest")] : [join(__dirname, "vendor", "postgrest")];
const icon = (f) => join(__dirname, "build", f);
const startHidden = process.argv.includes("--hidden");

let win = null;
let tray = null;
let services = null;
let secondCopy = false; // this copy found another Bagman already open
let settings = null;
let secrets = null;
let quitting = false;
let tickTimer = null;
let lastLeft = null;
let lastSyncNote = null;
let lastLinks = []; // bank connections that need him, for the tray
let lastSignins = []; // sign-ins that lapsed (the assistant's CLI, Gmail), for the tray
let lastQuiet = []; // banks that went quiet (src/lib/quiet-bank.ts), for the tray
let offSince = null; // { gap, lastTick } when Bagman was closed long enough to miss syncs; said after the next sync
let tickRunning = false;
let updateReady = null; // { manifest, zip } once a signed update is downloaded and checked
let updateChecking = false;
let updateTimer = null;
let updateError = null; // why the last check failed, for the Improve Bagman page
let startError = null; // what the start page shows when Bagman couldn't start (also asked for once the page loads)
let canRestore = false; // the start page offers Restore a backup: the database wouldn't start and there are backups
let restoring = false;
let restoreServices = null; // what a restore under way has started, so Quit can stop it (services is null until it ends)
let dbMissing = false; // this start found the db folder gone but backups there (lib/db.cjs)
let updateDone = null; // the update outcome to say once this start has finished (checkLastUpdate)
let backupChain = Promise.resolve(); // backups and restores run one at a time

// ---- log: one file in the data folder, kept under 5 MB. Keys and tokens are never written to it.
function log(line) {
  try {
    mkdirSync(logDir, { recursive: true });
    const p = join(logDir, "bagman.log");
    if (existsSync(p) && statSync(p).size > 5 * 1024 * 1024) renameSync(p, join(logDir, "bagman.old.log"));
    const clean = String(line).replace(/(eyJ[\w-]+\.[\w-]+\.[\w-]+)|(access-(sandbox|production|development)-[\w-]+)|(postgres(ql)?:\/\/[^@\s]+@)/g, "[hidden]");
    appendFileSync(p, `${new Date().toISOString()} ${clean}\n`);
  } catch {}
}
for (const line of earlyLog.splice(0)) log(line);

// The keys file's lock (Electron safeStorage, Windows DPAPI). The async calls replace the deprecated ones; Electron
// documents that they read what encryptString wrote, and the Windows checks prove it on a real older keys file.
const crypt = async () => ({
  available: await safeStorage.isAsyncEncryptionAvailable(),
  encrypt: (t) => safeStorage.encryptStringAsync(t),
  decrypt: async (b) => (await safeStorage.decryptStringAsync(b)).result,
});

function say(text) {
  log(`[status] ${text}`);
  if (win && !win.isDestroyed() && win.webContents.getURL().startsWith("file:")) win.webContents.send("desktop:status", text);
}

// ---- outside connections from Bagman's window: its own server, Plaid (Link and logos) and the allowed list only.
// Bank sign-in pop-ups that Plaid opens are separate windows and go to the bank's own site, so they aren't limited.
const { hostsFrom, makeAllowed } = require("./lib/outbound.cjs");
const blockedSeen = new Set();
function guardWindowRequests() {
  const allowed = makeAllowed(hostsFrom(settings.allowHosts));
  session.defaultSession.setSpellCheckerDictionaryDownloadURL("http://127.0.0.1:9/"); // no dictionary downloads
  session.defaultSession.webRequest.onBeforeRequest({ urls: ["*://*/*", "ws://*/*", "wss://*/*"] }, (d, done) => {
    if (!win || d.webContentsId !== win.webContents.id) return done({});
    let host;
    try {
      host = new URL(d.url).hostname;
    } catch {
      return done({});
    }
    if (allowed(host)) return done({});
    if (!blockedSeen.has(host)) {
      blockedSeen.add(host);
      log(`[blocked] window request to ${host} refused (not on Bagman's allowed list)`);
    }
    done({ cancel: true });
  });
}

// ---- the window
function createWindow() {
  win = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 380,
    minHeight: 560,
    title: "Bagman",
    icon: icon(process.platform === "win32" ? "icon.ico" : "icon.png"),
    backgroundColor: "#f6f5f1",
    show: false,
    autoHideMenuBar: true,
    webPreferences: { preload: join(__dirname, "ui", "preload.cjs"), contextIsolation: true, sandbox: true, nodeIntegration: false, spellcheck: true },
  });
  win.once("ready-to-show", () => {
    if (!startHidden) win.show();
  });
  win.on("close", (e) => {
    if (quitting) return;
    e.preventDefault();
    // A copy that couldn't start because another Bagman is open has nothing to keep running in the tray.
    if (secondCopy && !services) return void quit();
    win.hide();
    if (!settings.toldAboutTray) {
      settings.toldAboutTray = true;
      saveSettings(dataDir, settings);
      notify("Bagman is still running", `It's in the tray by the clock, syncing your banks every ${settings.syncHours} hours. Quit from there to stop it.`);
    }
  });
  guardNavigation(win.webContents);
  win.loadFile(join(__dirname, "ui", "start.html"));
}

function showWindow() {
  if (!win || win.isDestroyed()) createWindow();
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

const appOrigin = () => (services ? new URL(services.siteUrl).origin : null);
const signInUrl = (next = "/") => `${services.siteUrl}/auth/desktop?k=${encodeURIComponent(services.desktopKey)}&next=${encodeURIComponent(next)}`;
const openOutside = (url) => {
  if (/^https?:\/\//i.test(url)) shell.openExternal(url);
};

// Bagman's pages stay in the window; any other address opens in your browser. Bank sign-in pop-ups (Plaid) open as
// small windows of their own so they can hand back to Bagman.
let signInTries = [];
function guardNavigation(wc) {
  wc.on("will-navigate", (e, url) => {
    const u = new URL(url);
    if (u.protocol === "file:" && url.includes("/ui/")) return;
    if (appOrigin() && u.origin === appOrigin()) return;
    e.preventDefault();
    openOutside(url);
  });
  wc.on("did-navigate", (_e, url) => {
    if (!services) return;
    const u = new URL(url);
    if (u.origin !== appOrigin() || u.pathname !== "/login" || u.searchParams.has("error")) return;
    // The sign-in page means the session ran out: sign in again by itself, but not in a loop.
    const now = Date.now();
    signInTries = signInTries.filter((t) => now - t < 60000);
    if (signInTries.length >= 3) return;
    signInTries.push(now);
    wc.loadURL(signInUrl(u.searchParams.get("next") ?? "/"));
  });
  wc.setWindowOpenHandler(({ url, disposition }) => {
    if (disposition === "new-window" && /^https:\/\//i.test(url)) {
      return { action: "allow", overrideBrowserWindowOptions: { width: 480, height: 720, autoHideMenuBar: true, webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false } } };
    }
    if (appOrigin() && url.startsWith(appOrigin())) {
      win.loadURL(url);
      return { action: "deny" };
    }
    openOutside(url);
    return { action: "deny" };
  });
  wc.on("did-create-window", (child) => guardPopup(child.webContents));
}
function guardPopup(wc) {
  wc.setWindowOpenHandler(({ url }) => {
    openOutside(url);
    return { action: "deny" };
  });
}

// ---- starting and stopping
// The keys file, read once. If it can't be read, Bagman shows why instead of starting (and makes no new keys).
let keysReading = null; // one read at a time: two first starts at once would each make new keys
function readKeys() {
  if (secrets) return Promise.resolve(true);
  keysReading ??= readKeysOnce().finally(() => { keysReading = null; });
  return keysReading;
}
async function readKeysOnce() {
  try {
    secrets = await loadSecrets(dataDir, await crypt());
    return true;
  } catch (e) {
    log(`[desktop] couldn't read the keys file (${e?.code ?? "unknown"})`); // never what's in it
    showStartError(e?.code ? e.message : "Bagman couldn't read its keys file. Bagman changed nothing. The log in the data folder says more.");
    return false;
  }
}

function showStartError(text) {
  startError = text;
  say(`error:${text}`);
  if (win && !win.isDestroyed() && !win.isVisible()) win.show();
  buildTray();
}

const startServicesNow = (opts = {}) => startServices({ dataDir, appDir, binDirs, settings, secrets, execPath: process.execPath, log, say, ...opts });

async function start() {
  if (!settings.mode) return; // the start page asks first
  if (!(await readKeys())) return;
  say("Starting…");
  startError = null;
  canRestore = false;
  try {
    // A restore that was cut short (Bagman closed partway, a power cut) is undone before db/ is opened.
    const undone = await undoCutShortRestore({ dataDir, log });
    if (undone?.undone) notify("Bagman undid a restore that was cut short", "Bagman was closed while it was restoring a backup, so it put your data back as it was before that restore. You can restore the backup again from the tray.");
    await afterStart(await startServicesNow());
  } catch (e) {
    log(`[desktop] start failed: ${e?.stack ?? e}`);
    services = null;
    secondCopy = e?.code === ANOTHER_COPY;
    canRestore = e?.stage === "db" && listBackups(backupsDir()).length > 0;
    showStartError(e?.message ?? "Bagman couldn't start.");
  }
}

// Everything after the services are up, for a normal start and after a restore.
async function afterStart(s, { quiet = false } = {}) {
  services = s;
  startError = null;
  canRestore = false;
  const migrationsFailed = services.migrations?.ok === false;
  finishUpdate(migrationsFailed); // said before "running", the order the Windows update check reads the log in
  log(`[desktop] running in ${services.mode} mode at ${services.siteUrl}`);
  await runCarryOver(services.pool, dataDir, log); // one-time rules and loans from the old install, if the update left them
  win.loadURL(signInUrl("/"));
  if (process.env.BAGMAN_DESKTOP_SHOTS) smokeShots(process.env.BAGMAN_DESKTOP_SHOTS);
  watchKeys();
  const gap = offGap(settings.lastTick, Date.now(), settings.syncHours);
  offSince = gap ? { gap, lastTick: settings.lastTick } : null;
  if (gap) log(`[desktop] was closed ${Math.round(gap / 3600e3)} h since the last sync; syncing now`);
  scheduleTicks(offSince ? 5 * 1000 : 60 * 1000);
  dbMissing = !!services.dbMissing;
  buildTray();
  if (migrationsFailed && !quiet && !updateNoted) notify("Bagman couldn't update its database", "Parts of Bagman may not work right. A backup from before is in your backups folder, and the log says what went wrong.", null, openLog);
  if (dbMissing) {
    log("[desktop] the database folder was missing; started an empty one. Backups are there to restore.");
    notify("Your Bagman data may be missing", "Bagman's database folder was gone, so it started an empty one. Your backups are still there: click here, or choose Restore a backup in the tray menu.", null, chooseRestore);
  }
  updateNoted = false;
}

async function stop() {
  clearTimeout(tickTimer);
  const s = services;
  services = null;
  await s?.stop().catch((e) => log(`[desktop] stop: ${e?.message}`));
}

// Keys saved on Bagman's setup page land in .env.local here; Bagman's server starts again to use them.
let keyWatch = null;
let keyTimer = null;
function watchKeys() {
  keyWatch?.close();
  try {
    keyWatch = watch(dataDir, (_ev, file) => {
      if (file !== ".env.local") return;
      clearTimeout(keyTimer);
      keyTimer = setTimeout(async () => {
        if (!services) return;
        log("[desktop] keys changed, restarting Bagman's server");
        const at = win?.webContents.getURL();
        await services.restartApp().catch((e) => log(`[desktop] restart failed: ${e.message}`));
        if (at && appOrigin() && at.startsWith(appOrigin())) win.loadURL(at);
      }, 2500);
    });
  } catch {}
}

// ---- background work
function scheduleTicks(firstIn) {
  clearTimeout(tickTimer);
  tickTimer = setTimeout(async () => {
    await tick({ sync: true });
    scheduleTicks(settings.syncHours * 3600 * 1000);
  }, firstIn);
}

async function tick({ sync = true, manual = false } = {}) {
  if (!services || tickRunning) return;
  tickRunning = true;
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const r = await callTick({ siteUrl: services.siteUrl, key: services.desktopKey, tz, sync, refresh: manual });
    settings.lastTick = new Date().toISOString();
    lastLeft = leftLine(r.left);
    lastSyncNote = syncNote(r);
    if (Array.isArray(r.links)) lastLinks = r.links;
    const { fresh, notified } = newReminders(r, settings.notified, r.today);
    settings.notified = notified;
    const msg = reminderText(fresh);
    if (msg) notify(msg.title, msg.body, "/calendar");
    if (manual) notify(sync ? "Banks synced" : "Up to date", [lastLeft, lastSyncNote].filter(Boolean).join(". ") || "Nothing new.");
    if (Array.isArray(r.links)) {
      const { fresh: newLinks, told } = newLinkAlerts(r, settings.linkAlerts, r.today);
      settings.linkAlerts = told;
      const la = linkAlertText(newLinks);
      if (la && !manual) notify(la.title, la.body, "/accounts#connections");
    } else if (lastSyncNote && !manual) notify("A bank needs you", `${lastSyncNote}. Open Bagman to fix it.`, "/accounts");
    // Big purchases: shown once each, after a manual sync too (you'd still want to know).
    const { fresh: newBig, told: bigTold } = newBigAlerts(r, settings.bigAlerts, r.today);
    settings.bigAlerts = bigTold;
    const ba = bigAlertText(newBig, r.big?.budget);
    if (ba) notify(ba.title, ba.body, ba.path);
    // Sign-ins that lapsed: shown once per drop, kept in the tray until fixed.
    if (Array.isArray(r.signins)) lastSignins = r.signins;
    const { fresh: newSignins, told: signinTold } = newSigninAlerts(r, settings.signinAlerts, r.today);
    settings.signinAlerts = signinTold;
    const sa = signinAlertText(newSignins);
    if (sa) notify(sa.title, sa.body, sa.path);
    if (newSignins.length) log(`[tick] sign-in needs you: ${newSignins.map((x) => x.key).join(", ")}`);
    // Banks that went quiet: shown once per quiet spell, kept in the tray while it lasts.
    if (Array.isArray(r.quiet)) lastQuiet = r.quiet;
    const { fresh: newQuiet, told: quietTold } = newQuietAlerts(r, settings.quietAlerts, r.today);
    settings.quietAlerts = quietTold;
    const qa = quietAlertText(newQuiet);
    if (qa) notify(qa.title, qa.body, qa.path);
    if (newQuiet.length) log(`[tick] went quiet: ${newQuiet.map((x) => `${x.kind} ${x.days}d`).join(", ")}`);
    if (offSince && sync) {
      const on = loginIsOn();
      const n = offNote(offSince.gap, offSince.lastTick, on);
      notify(n.title, n.body, "/accounts");
      offSince = null;
    }
    log(`[tick] synced ${r.synced?.added ?? 0} new, ${r.synced?.errors ?? 0} errors, ${fresh.length} reminders`);
  } catch (e) {
    log(`[tick] failed: ${e?.message}`);
    if (manual) notify("Sync didn't finish", "Bagman will try again later. The log in the data folder says why.");
  } finally {
    tickRunning = false;
  }
  await backup().catch((e) => log(`[backup] failed: ${e?.message}`));
  backupWarning();
  saveSettings(dataDir, settings);
  buildTray();
}

const backupsDir = () => join(dataDir, "backups");

// One at a time: a backup, a forced one and a restore never write at once.
function oneAtATime(fn) {
  const run = backupChain.then(fn);
  backupChain = run.catch(() => {});
  return run;
}

function backup({ force = false } = {}) {
  return oneAtATime(async () => {
    if (!services?.pool || restoring) return null;
    let path;
    try {
      path = await dailyBackup(services.pool, backupsDir(), { force, receipts: join(dataDir, "receipts"), onLog: log, onHeld: heldNote });
    } catch (e) {
      settings.backupFailingSince ??= new Date().toISOString();
      throw e;
    }
    if (path) {
      settings.lastBackup = new Date().toISOString();
      settings.backupFailingSince = null;
      log(`[backup] wrote ${path}`);
    }
    return path;
  });
}

// Older backups kept back from pruning: said once. The oldest one kept names the drop; it stays the same while more
// of the older backups are kept back day by day.
function heldNote({ held, newCount }) {
  const key = held[0].name;
  if (settings.pruneHeld === key) return;
  settings.pruneHeld = key;
  const most = Math.max(...held.map((h) => h.transactions));
  notify("Bagman kept your older backups", `Today's backup has ${newCount} transactions, far fewer than an older one (${most}), so the older ones stay. If your data is missing, click here or choose Restore a backup in the tray menu.`, null, chooseRestore);
}

// No backup has worked for three days: said once a day.
function backupWarning() {
  const n = overdueNote({ ...settings, told: settings.notified?.["backup-overdue"] });
  if (!n) return;
  settings.notified = { ...settings.notified, "backup-overdue": n.day };
  notify(n.title, n.body, null, openLog);
}

// ---- updates from GitHub Releases (lib/updater.cjs): signed, checked, applied only when the person says so
function updateRepo() {
  try {
    return require("./package.json").bagman?.updateRepo || "";
  } catch {
    return "";
  }
}

function scheduleUpdates() {
  clearTimeout(updateTimer);
  if (!app.isPackaged || !updateRepo() || settings?.updates === false) return;
  updateTimer = setTimeout(async () => {
    await checkUpdates({});
    scheduleUpdates();
  }, updater.nextCheckDelay(settings.lastUpdateCheck));
}

async function checkUpdates({ manual = false }) {
  if (updateChecking || updateReady) return;
  updateChecking = true;
  buildTray();
  try {
    const key = updater.loadKey(icon("update-key.pem"));
    const r = await updater.check({ repo: updateRepo(), key, current: app.getVersion() });
    settings.lastUpdateCheck = new Date().toISOString();
    saveSettings(dataDir, settings);
    updateError = null;
    if (r.off) {
      log(`[update] not checking: ${r.off}`);
      if (manual) notify("Can't check for updates", "This copy of Bagman isn't set up to update itself.");
    } else if (r.none) {
      if (manual) notify("Bagman is up to date", `You have version ${app.getVersion()}.`);
    } else {
      log(`[update] ${r.manifest.version} found, downloading`);
      const zip = await updater.download(r.manifest, { repo: updateRepo(), dir: join(dataDir, "updates") });
      updateReady = { manifest: r.manifest, zip };
      log(`[update] ${r.manifest.version} downloaded and checked`);
      if (win && !win.isDestroyed()) win.webContents.send("desktop:update", updateStatus());
      notify(`Bagman ${r.manifest.version} is ready`, "Choose Restart to update in the tray menu. It takes about a minute, and your data stays as it is.");
    }
  } catch (e) {
    log(`[update] check failed: ${e?.message}`);
    updateError = "Couldn't reach GitHub or the release didn't check out. Bagman will try again later.";
    if (manual) notify("Couldn't check for updates", "Bagman will try again later. The log says why.");
  } finally {
    updateChecking = false;
    buildTray();
  }
}

// What the Improve Bagman page shows about updates.
function updateStatus() {
  return {
    version: app.getVersion(),
    can: app.isPackaged && !!updateRepo(),
    auto: settings?.updates !== false,
    checking: updateChecking,
    ready: updateReady?.manifest.version ?? null,
    lastCheck: settings?.lastUpdateCheck ?? null,
    error: updateError,
    result: settings?.lastUpdateResult ?? null,
  };
}

async function applyUpdate() {
  if (!updateReady || process.platform !== "win32" || !app.isPackaged) return;
  const { manifest, zip } = updateReady;
  // The downloaded zip must still be there and unchanged (a cleaner or antivirus may have taken it): otherwise
  // Bagman would close and reopen for nothing. It's fetched again on the next check.
  let sha = null;
  try { sha = existsSync(zip) ? await updater.hashFile(zip) : null; } catch {}
  if (sha?.toLowerCase() !== String(manifest.sha256).toLowerCase()) {
    log(`[update] the downloaded ${manifest.version} is ${sha ? "changed" : "gone"}; not updating`);
    updateReady = null;
    updateError = "The downloaded update went missing, so nothing changed. Bagman will fetch it again.";
    if (win && !win.isDestroyed()) win.webContents.send("desktop:update", updateStatus());
    notify("Didn't update", "The downloaded update went missing, so Bagman stayed as it is and will fetch it again.");
    buildTray();
    return;
  }
  try {
    await backup({ force: true });
    saveSettings(dataDir, settings);
  } catch (e) {
    log(`[update] backup before updating failed: ${e?.message}`);
    notify("Didn't update", "Bagman couldn't back up your data first, so it stayed as it is. The log says why.");
    return;
  }
  const v = manifest.version;
  const dir = join(dataDir, "updates");
  const logFile = join(logDir, "update.log");
  const script = join(dir, `apply-${v}.ps1`);
  const launcher = join(dir, "launch-update.ps1");
  // With a byte-order mark, Windows PowerShell reads the scripts as UTF-8, so a name like José in a path survives.
  writeFileSync(script, "\ufeff" + updater.applyScript({ appDir: require("node:path").dirname(process.execPath), zip, sha256: manifest.sha256, version: v, pid: process.pid, logFile, dataDir: process.env.BAGMAN_DESKTOP_DATA || null, marker: updater.markerFile(dataDir, v) }), "utf8");
  const hidden = join(dir, "launch-update.vbs");
  writeFileSync(hidden, "\ufeff" + updater.hiddenScript({ applyFile: script }), "utf16le"); // UTF-16 with its mark: wscript reads any name in the path
  writeFileSync(launcher, "\ufeff" + updater.launchScript({ applyFile: script, hiddenFile: hidden }), "utf8");
  let from = 0;
  try { from = statSync(logFile).size; } catch {}
  log(`[update] starting the installer for ${v}`);
  const how = await runPowerShell(launcher, 30000);
  log(`[update] launcher: ${how}`);
  // Bagman closes only once the installer has said it's running, so a blocked installer can't leave things half done.
  if (!(await updater.waitForLine(logFile, from, `started ${v}`, 20000))) {
    log(`[update] the installer for ${v} never started; staying open`);
    updateError = "The update couldn't start, so nothing changed. The log in the tray menu says why.";
    if (win && !win.isDestroyed()) win.webContents.send("desktop:update", updateStatus());
    notify("The update couldn't start", "Bagman stayed open and nothing changed. The log says why.");
    return;
  }
  settings.pendingUpdate = { version: v, from: app.getVersion(), at: new Date().toISOString() };
  saveSettings(dataDir, settings);
  log(`[update] installer running; closing to update to ${v}`);
  await quit();
}

// Runs a PowerShell file and gives back what it printed, or why it couldn't run.
function runPowerShell(file, timeout) {
  return new Promise((resolve) => {
    require("node:child_process").execFile("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden", "-File", file], { timeout, windowsHide: true, encoding: "utf8" }, (err, out, errOut) => {
      const text = `${out ?? ""} ${errOut ?? ""}`.replace(/\s+/g, " ").trim();
      resolve(err ? `${text} (${err.code ?? err.message})`.trim() : text || "no output");
    });
  });
}

// After a restart for an update: says whether the version really changed, and tidies the installer's task. When
// the new version is running, that's said once its start has finished (finishUpdate): the installer is waiting for
// that start, and a database update that failed changes what's said.
function checkLastUpdate() {
  const pending = settings.pendingUpdate;
  if (!pending) return;
  let logText = "";
  try { logText = readFileSync(join(logDir, "update.log"), "utf8").slice(-20000); } catch {}
  const r = updater.outcome({ pending, current: app.getVersion(), logText });
  if (r?.ok) {
    updateDone = r; // pendingUpdate stays until this start finishes: if it never does, the last version reports it
    return;
  }
  delete settings.pendingUpdate;
  if (!r) return saveSettings(dataDir, settings);
  settings.lastUpdateResult = { ...r, at: new Date().toISOString() };
  saveSettings(dataDir, settings);
  log(`[update] still on ${app.getVersion()}; ${r.version} didn't install: ${r.reason}`);
  notify(`The update to ${r.version} didn't install`, `You're still on ${app.getVersion()}, and your data is fine. ${r.reason[0].toUpperCase()}${r.reason.slice(1)}.`);
  tidyUpdate();
}

let updateNoted = false; // this start's failed database update was already said in the update's own note
function finishUpdate(migrationsFailed) {
  const r = updateDone;
  if (!r) return;
  updateDone = null;
  updateNoted = migrationsFailed;
  delete settings.pendingUpdate;
  settings.lastUpdateResult = { ...r, at: new Date().toISOString(), ...(migrationsFailed ? { migrations: "failed" } : {}) };
  saveSettings(dataDir, settings);
  log(`[update] now on ${r.version} (was ${r.from})${migrationsFailed ? "; its database update failed" : ""}`);
  if (migrationsFailed) notify(`Bagman updated to ${r.version}, but its database didn't`, "Parts of Bagman may not work right. The backup from just before the update is in your backups folder, and the log says what went wrong.", null, openLog);
  else notify(`Bagman updated to ${r.version}`, "Your data is as you left it.");
  tidyUpdate();
}

function tidyUpdate() {
  if (process.platform === "win32") {
    const tidy = join(dataDir, "updates", "tidy-update.ps1");
    try {
      writeFileSync(tidy, "\ufeff" + updater.cleanupScript(), "utf8");
      runPowerShell(tidy, 30000).then((t) => log(`[update] tidied the installer task ${t === "no output" ? "" : t}`.trim()));
    } catch {}
  }
}

function openPage(path) {
  showWindow();
  if (services) win.loadURL(`${services.siteUrl}${path}`);
}

// onClick, when given, runs instead of opening a page.
function notify(title, body, path, onClick) {
  log(`[notice] ${title}`);
  if (!Notification.isSupported()) return;
  const n = new Notification({ title, body, icon: icon("icon.png"), silent: false });
  n.on("click", () => {
    if (onClick) return void onClick();
    showWindow();
    if (path && services) win.loadURL(`${services.siteUrl}${path}`);
  });
  n.show();
}

const openLog = () => shell.openPath(join(logDir, "bagman.log"));

// ---- restoring a backup (lib/restore.cjs): from the tray, a notice, or the start page when the database won't open
const dayLabel = (day) => new Date(`${day}T12:00:00Z`).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
function backupLabel(b) {
  const n = knownTransactions(b.path);
  // A second backup that day (bagman-<day>T<time>, lib/backup.cjs) says when, so the two can be told apart.
  const at = b.kind === "daily" && b.time ? new Date(`${b.day}T${b.time.slice(0, 2)}:${b.time.slice(2, 4)}:${b.time.slice(4, 6)}Z`).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" }) : null;
  const what = b.kind === "safety" ? `${dayLabel(b.day)}, saved before a restore` : at ? `${dayLabel(b.day)}, ${at}` : dayLabel(b.day);
  return n === null ? what : `${what} (${n.toLocaleString("en-US")} transaction${n === 1 ? "" : "s"})`;
}
const restoreOk = () => !restoring && (!!services?.pool || canRestore || dbMissing);

// The newest 10 backups, then any other file. Counts show once known: they're read after the menu is first built.
function restoreItems() {
  const list = listBackups(backupsDir()).slice(0, 10);
  return [
    ...(list.length ? list.map((b) => ({ label: backupLabel(b), enabled: restoreOk(), click: () => confirmRestore(b.path, backupLabel(b)) })) : [{ label: "No backups yet", enabled: false }]),
    { type: "separator" },
    { label: "Choose a backup file…", enabled: restoreOk(), click: chooseRestoreFile },
  ];
}
let countsRead = false;
function readCountsSoon() {
  if (countsRead) return;
  countsRead = true;
  setTimeout(() => {
    for (const b of listBackups(backupsDir()).slice(0, 10)) {
      try { backupTransactions(b.path); } catch (e) { log(`[backup] couldn't read ${b.name}: ${e.code ?? e.message}`); }
    }
    buildTray();
  }, 3000);
}

// From a notice or the start page: the same list, by the window.
function chooseRestore() {
  showWindow();
  Menu.buildFromTemplate(restoreItems()).popup({ window: win });
}

async function chooseRestoreFile() {
  const r = await dialog.showOpenDialog(win && !win.isDestroyed() && win.isVisible() ? win : undefined, {
    title: "Choose a Bagman backup",
    defaultPath: backupsDir(),
    properties: ["openFile"],
    filters: [{ name: "Bagman backups", extensions: ["gz"] }],
  });
  if (!r.canceled && r.filePaths[0]) confirmRestore(r.filePaths[0], require("node:path").basename(r.filePaths[0]));
}

async function confirmRestore(file, label) {
  if (!restoreOk()) return;
  const running = !!services?.pool;
  const { response } = await dialog.showMessageBox(win && !win.isDestroyed() && win.isVisible() ? win : undefined, {
    type: "warning",
    buttons: ["Restore", "Cancel"],
    defaultId: 1,
    cancelId: 1,
    noLink: true,
    title: "Restore a backup",
    message: `Restore the backup from ${label}?`,
    detail: running
      ? "Your current data will be replaced by what's in this backup. First Bagman saves a backup of your current data, so you can go back to it (Restore a backup, \"saved before a restore\"). Bagman restarts while it does this."
      : "Bagman can't open your database right now. Its database folder will be kept as it is, beside a new one filled from this backup, so nothing is deleted. Bagman restarts while it does this.",
  });
  if (response === 0) await doRestore(file, label);
}

async function doRestore(file, label) {
  if (restoring) return;
  restoring = true;
  buildTray();
  clearTimeout(tickTimer);
  showWindow();
  await win.loadFile(join(__dirname, "ui", "start.html")).catch(() => {});
  say(`Restoring the backup from ${label}…`);
  log(`[restore] restoring ${file}`);
  try {
    const r = await oneAtATime(() =>
      restoreBackup({
        file,
        dataDir,
        migrations: migrationNames(appDir),
        pool: services?.pool ?? null,
        stop,
        start: async ({ migrateOnly }) => {
          if (!(await readKeys())) throw new Error(startError);
          restoreServices = await startServicesNow({ migrateOnly });
          return restoreServices;
        },
        log,
      }),
    );
    restoreServices = null;
    restoring = false;
    r.services.dbMissing = false; // the new database started empty on purpose, and now holds the backup
    await afterStart(r.services, { quiet: true });
    log(`[restore] done: ${Object.entries(r.counts).map(([t, n]) => `${t} ${n}`).join(", ")}`);
    buildTray();
    notify("Backup restored", `Bagman now has your data from ${label}.${r.safety ? " What was there before is saved as a backup too." : ""}`);
  } catch (e) {
    restoreServices = null;
    restoring = false;
    log(`[restore] failed: ${e?.stack ?? e}`);
    if (e?.refused) {
      notify("Didn't restore", `${e.message} Nothing was changed.`, null, openLog); // nothing was stopped
      if (!services && startError) showStartError(startError);
    } else if (e?.services) {
      await afterStart(e.services).catch((x) => log(`[desktop] start after the restore failed: ${x?.message}`));
      notify("The restore didn't finish", "Bagman put your data back as it was. The log says why.", null, openLog);
    } else if (e?.notPutBack) {
      // The old database folder couldn't come back: starting now would open an empty database. e.message says where it is.
      canRestore = listBackups(backupsDir()).length > 0;
      showStartError(e.message);
      notify("The restore didn't finish", "Bagman couldn't put your database folder back yet, so it didn't start. Your data is kept. Open Bagman to see where.", null, showWindow);
    } else {
      canRestore = listBackups(backupsDir()).length > 0;
      showStartError(`The restore didn't finish, and Bagman couldn't start again: ${e?.message ?? "the log says why"}. Your old database folder is kept in Bagman's data folder.`);
      notify("The restore didn't finish", "Bagman couldn't start again. The log says why.", null, openLog);
    }
    buildTray();
  }
}

// ---- tray
function buildTray() {
  if (!tray) {
    tray = new Tray(nativeImage.createFromPath(icon("tray.png")));
    tray.on("click", showWindow);
  }
  tray.setToolTip(["Bagman", lastLeft].filter(Boolean).join("\n"));
  const loginOn = loginIsOn();
  readCountsSoon();
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: "Open Bagman", click: showWindow },
      ...(dbMissing ? [{ label: "Your data may be missing: restore a backup", click: chooseRestore }] : []),
      ...(lastLeft ? [{ label: lastLeft, enabled: false }] : []),
      ...(lastLinks.length
        ? lastLinks.slice(0, 5).map((l) => ({ label: l.text.length > 90 ? `${l.text.slice(0, 89)}…` : l.text, click: () => openPage("/accounts#connections") }))
        : lastSyncNote ? [{ label: lastSyncNote, click: () => openPage("/accounts") }] : []),
      ...lastSignins.slice(0, 2).map((x) => ({ label: x.title, click: () => openPage(x.path) })),
      ...lastQuiet.slice(0, 2).map((x) => ({ label: quietLine(x), click: () => openPage(x.path || "/accounts#quiet") })),
      { type: "separator" },
      { label: tickRunning ? "Syncing…" : "Sync banks now", enabled: !!services && !tickRunning, click: () => tick({ sync: true, manual: true }) },
      { label: "Back up now", enabled: !!services?.pool && !restoring, click: backupNow },
      { label: restoring ? "Restoring…" : "Restore a backup…", enabled: restoreOk(), submenu: restoring ? undefined : restoreItems() },
      { label: "Open backups folder", click: () => { mkdirSync(backupsDir(), { recursive: true }); shell.openPath(backupsDir()); } },
      { type: "separator" },
      { label: "Start Bagman when I sign in to Windows", type: "checkbox", checked: loginOn, click: (item) => setStartAtLogin(item.checked) },
      {
        label: "Sync every",
        submenu: [2, 4, 8, 12].map((h) => ({ label: `${h} hours`, type: "radio", checked: settings?.syncHours === h, click: () => { settings.syncHours = h; saveSettings(dataDir, settings); scheduleTicks(h * 3600 * 1000); } })),
      },
      ...(updateReady ? [{ label: `Restart to update to ${updateReady.manifest.version}`, click: applyUpdate }] : []),
      ...(updateRepo() ? [
        { label: updateChecking ? "Checking for updates…" : "Check for updates", enabled: !updateChecking && !updateReady, click: () => checkUpdates({ manual: true }) },
        { label: "Check for updates on its own", type: "checkbox", checked: settings?.updates !== false, click: (item) => { settings.updates = item.checked; saveSettings(dataDir, settings); scheduleUpdates(); } },
      ] : []),
      { label: "Open the log", click: () => shell.openPath(join(logDir, "bagman.log")) },
      { type: "separator" },
      { label: "Quit Bagman", enabled: !restoring, click: quit }, // not mid-restore: Quit would leave it half done
    ]),
  );
}

// Windows matches the login entry on its arguments too: asked without "--hidden", it says off when it's on.
function loginIsOn() {
  try {
    return app.getLoginItemSettings(process.platform === "win32" ? { args: ["--hidden"] } : undefined).openAtLogin;
  } catch {
    return !!settings?.startAtLogin;
  }
}

// Keeps start-at-sign-in pointed at this copy of the app, wherever it was unpacked.
function refreshLoginItem() {
  try {
    app.setLoginItemSettings({ openAtLogin: true, args: ["--hidden"] });
  } catch (e) {
    log(`[desktop] couldn't update start at sign-in: ${e.message}`);
  }
}

function setStartAtLogin(on) {
  app.setLoginItemSettings({ openAtLogin: on, args: on ? ["--hidden"] : [] });
  settings.startAtLogin = on;
  saveSettings(dataDir, settings);
  buildTray();
}

async function backupNow() {
  try {
    const p = await backup({ force: true });
    saveSettings(dataDir, settings);
    notify("Backed up", p ? `Saved in your backups folder.` : "Nothing to back up yet.");
  } catch (e) {
    log(`[backup] failed: ${e?.message}`);
    notify("Backup didn't finish", "The log in the data folder says why.");
  }
}

// ---- the start page's buttons. Only the start pages (ui/*.html) may use them.
const fromStartPage = (e) => updater.fromApp(e.senderFrame?.url, null);
ipcMain.handle("desktop:info", (e) => (fromStartPage(e) ? { mode: settings?.mode ?? null, canStartFresh: !!findPostgrest(binDirs), error: startError, canRestore: canRestore && !restoring, secondCopy, busy: restoring ? "Restoring your backup…" : null } : null));
ipcMain.handle("desktop:restore", (e) => {
  if (!fromStartPage(e)) return { error: "Not from Bagman's start page." };
  if (canRestore) chooseRestore();
  return {};
});
ipcMain.handle("desktop:start-fresh", async (e) => {
  if (!fromStartPage(e)) return { error: "Not from Bagman's start page." };
  if (!findPostgrest(binDirs)) return { error: "This copy of Bagman doesn't include its own database server." };
  settings.mode = "embedded";
  saveSettings(dataDir, settings);
  await start();
  return {};
});
ipcMain.handle("desktop:retry", async (e) => {
  if (!fromStartPage(e)) return { error: "Not from Bagman's start page." };
  if (restoring) return {};
  await stop();
  await start();
  return {};
});
ipcMain.handle("desktop:open-log", (e) => (fromStartPage(e) ? shell.openPath(join(logDir, "bagman.log")) : null));

// ---- updates, for the Improve Bagman page and the "ready to update" banner. Only Bagman's own pages may ask.
const fromBagman = (e) => updater.fromApp(e.senderFrame?.url, appOrigin());
ipcMain.handle("desktop:update-status", (e) => (fromBagman(e) ? updateStatus() : null));
ipcMain.handle("desktop:update-check", async (e) => {
  if (!fromBagman(e)) return null;
  if (updateStatus().can) await checkUpdates({});
  return updateStatus();
});
ipcMain.handle("desktop:update-restart", async (e) => {
  if (fromBagman(e)) await applyUpdate();
  return updateStatus();
});

// Test runs only: screenshots of a few pages, then quit.
async function smokeShots(dir) {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  // A page that sends a new person on to the setup assistant never finishes its first load, so neither wait is endless.
  await Promise.race([new Promise((r) => win.webContents.once("did-finish-load", r)), wait(15000)]);
  for (const path of ["/", "/calendar", "/debt", "/settings"]) {
    await Promise.race([win.loadURL(`${services.siteUrl}${path}`).catch(() => {}), wait(15000)]);
    await wait(2500);
    const img = await win.webContents.capturePage();
    writeFileSync(join(dir, `${path === "/" ? "home" : path.slice(1)}.png`), img.toPNG());
    writeFileSync(join(dir, `${path === "/" ? "home" : path.slice(1)}.url`), win.webContents.getURL());
  }
  await tick({ sync: false, manual: false });
  writeFileSync(join(dir, "tray.txt"), JSON.stringify({ lastLeft, lastSyncNote, lastTick: settings.lastTick, lastBackup: settings.lastBackup }));
  quit();
}

// ---- app lifecycle
async function quit() {
  quitting = true;
  clearTimeout(updateTimer);
  keyWatch?.close();
  tray?.destroy();
  // A restore under way has its own services (main's are null until it ends): those stop too. Its marker file stays,
  // so the next start undoes it.
  const during = restoreServices;
  restoreServices = null;
  const running = services;
  await stop();
  if (during && during !== running) await during.stop().catch((e) => log(`[desktop] stop during a restore: ${e?.message}`));
  app.exit(0);
}

app.on("second-instance", showWindow);
app.on("window-all-closed", () => {}); // stays in the tray
app.on("before-quit", (e) => {
  if (!quitting) {
    e.preventDefault();
    quit();
  }
});

app.whenReady().then(async () => {
  if (onConsole) return; // leaving: the relaunched copy starts Bagman
  Menu.setApplicationMenu(null);
  settings = loadSettings(dataDir);
  checkLastUpdate();
  try { renameEnvKeys(dataDir, log); } catch (e) { log(`[desktop] couldn't rename old setting names: ${e.code ?? e.message}`); }
  const left = cleanLeftovers(backupsDir());
  if (left) log(`[backup] cleared ${left} half-written file(s) from a backup that was cut off`);
  // 0.5.0: on by default, once per install (a Dec 16 restart with it off left Bagman closed for five days). Only for
  // the packaged app: a run from the source folder never touches the computer's sign-in list.
  const loginTurnedOn = app.isPackaged && process.platform === "win32" && loginDefault(settings);
  if (loginTurnedOn) {
    saveSettings(dataDir, settings);
    log("[desktop] start at sign-in turned on (0.5.0 default)");
  }
  if (settings.startAtLogin && process.platform === "win32" && app.isPackaged) refreshLoginItem();
  guardWindowRequests();
  createWindow();
  readKeys(); // a keys file that can't be read is shown on the start page, with the tray still there
  buildTray();
  // The installer waits for this marker (lib/updater.cjs): this version opened, holds the single-instance lock, and has
  // its window and tray. Left before the database starts and migrates, which can take minutes on a first start (Defender
  // scanning the new folder); a database update that fails is said on its own.
  try { updater.markStarted(dataDir, app.getVersion()); } catch (e) { log(`[update] couldn't leave the started marker: ${e.code ?? e.message}`); }
  // Back from sleep: catch up on a sync that was due.
  powerMonitor.on("resume", () => {
    const due = !settings?.lastTick || Date.now() - Date.parse(settings.lastTick) > settings.syncHours * 3600 * 1000;
    if (due) scheduleTicks(30 * 1000);
  });
  // Bagman has one kind of database, its own, so the first start sets it up without asking.
  if (!settings.mode && findPostgrest(binDirs)) {
    settings.mode = "embedded";
    saveSettings(dataDir, settings);
  }
  await start();
  scheduleUpdates();
});
