// Bagman as a desktop app: one window, a tray icon, and everything Bagman needs started and stopped for you.
// Closing the window keeps Bagman in the tray, where it syncs your banks every few hours, warns you the day before a
// bill and backs up your data once a day. Quit from the tray to stop it.
const { app, BrowserWindow, Tray, Menu, Notification, ipcMain, shell, safeStorage, nativeImage, powerMonitor, session } = require("electron");
const { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, renameSync, watch, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const { loadSettings, saveSettings, loadSecrets, loginDefault } = require("./lib/config.cjs");
const { startServices, ANOTHER_COPY } = require("./lib/services.cjs");
const { findPostgrest } = require("./lib/postgrest.cjs");
const { dailyBackup } = require("./lib/backup.cjs");
const { runCarryOver } = require("./lib/carry-over.cjs");
const { renameEnvKeys } = require("./lib/legacy-names.cjs");
const { callTick, newReminders, reminderText, leftLine, syncNote, newLinkAlerts, linkAlertText, newBigAlerts, bigAlertText, newSigninAlerts, signinAlertText, offGap, offNote } = require("./lib/tick.cjs");
const updater = require("./lib/updater.cjs");

const APP_ID = "com.bagman.desktop";
app.setAppUserModelId(APP_ID); // Windows shows notifications under this name

// Tests point this elsewhere; a normal start never sets it. Otherwise %APPDATA%\Bagman. Set before the
// single-instance lock, which lives there.
const earlyLog = [];
if (process.env.BAGMAN_DESKTOP_DATA) app.setPath("userData", process.env.BAGMAN_DESKTOP_DATA);
else app.setPath("userData", join(app.getPath("appData"), "Bagman"));
if (!app.requestSingleInstanceLock()) app.exit(0);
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
let offSince = null; // { gap, lastTick } when Bagman was closed long enough to miss syncs; said after the next sync
let tickRunning = false;
let updateReady = null; // { manifest, zip } once a signed update is downloaded and checked
let updateChecking = false;
let updateTimer = null;
let updateError = null; // why the last check failed, for the Improve Bagman page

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

const crypt = () => ({
  available: safeStorage.isEncryptionAvailable(),
  encrypt: (t) => safeStorage.encryptString(t),
  decrypt: (b) => safeStorage.decryptString(b),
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
async function start() {
  if (!settings.mode) return; // the start page asks first
  say("Starting…");
  try {
    services = await startServices({ dataDir, appDir, binDirs, settings, secrets, execPath: process.execPath, log, say });
    log(`[desktop] running in ${services.mode} mode at ${services.siteUrl}`);
    await runCarryOver(services.pool, dataDir, log); // one-time rules and loans from the old install, if the update left them
    win.loadURL(signInUrl("/"));
    if (process.env.BAGMAN_DESKTOP_SHOTS) smokeShots(process.env.BAGMAN_DESKTOP_SHOTS);
    watchKeys();
    const gap = offGap(settings.lastTick, Date.now(), settings.syncHours);
    offSince = gap ? { gap, lastTick: settings.lastTick } : null;
    if (gap) log(`[desktop] was closed ${Math.round(gap / 3600e3)} h since the last sync; syncing now`);
    scheduleTicks(offSince ? 5 * 1000 : 60 * 1000);
    buildTray();
  } catch (e) {
    log(`[desktop] start failed: ${e?.stack ?? e}`);
    services = null;
    secondCopy = e?.code === ANOTHER_COPY;
    say(`error:${e?.message ?? "Bagman couldn't start."}`);
    if (!win.isVisible()) win.show();
  }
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
    const r = await callTick({ siteUrl: services.siteUrl, key: services.desktopKey, tz, sync });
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
  saveSettings(dataDir, settings);
  buildTray();
}

async function backup({ force = false } = {}) {
  if (!services?.pool) return null;
  const path = await dailyBackup(services.pool, join(dataDir, "backups"), { force, receipts: join(dataDir, "receipts") });
  if (path) {
    settings.lastBackup = new Date().toISOString();
    log(`[backup] wrote ${path}`);
  }
  return path;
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
  writeFileSync(script, "\ufeff" + updater.applyScript({ appDir: require("node:path").dirname(process.execPath), zip, sha256: manifest.sha256, version: v, pid: process.pid, logFile, dataDir: process.env.BAGMAN_DESKTOP_DATA || null }), "utf8");
  writeFileSync(launcher, "\ufeff" + updater.launchScript({ applyFile: script }), "utf8");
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

// After a restart for an update: says whether the version really changed, and tidies the installer's task.
function checkLastUpdate() {
  const pending = settings.pendingUpdate;
  if (!pending) return;
  let logText = "";
  try { logText = readFileSync(join(logDir, "update.log"), "utf8").slice(-20000); } catch {}
  const r = updater.outcome({ pending, current: app.getVersion(), logText });
  delete settings.pendingUpdate;
  if (!r) return saveSettings(dataDir, settings);
  settings.lastUpdateResult = { ...r, at: new Date().toISOString() };
  saveSettings(dataDir, settings);
  if (r.ok) {
    log(`[update] now on ${r.version} (was ${r.from})`);
    notify(`Bagman updated to ${r.version}`, "Your data is as you left it.");
  } else {
    log(`[update] still on ${app.getVersion()}; ${r.version} didn't install: ${r.reason}`);
    notify(`The update to ${r.version} didn't install`, `You're still on ${app.getVersion()}, and your data is fine. ${r.reason[0].toUpperCase()}${r.reason.slice(1)}.`);
  }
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

function notify(title, body, path) {
  if (!Notification.isSupported()) return;
  const n = new Notification({ title, body, icon: icon("icon.png"), silent: false });
  n.on("click", () => {
    showWindow();
    if (path && services) win.loadURL(`${services.siteUrl}${path}`);
  });
  n.show();
}

// ---- tray
function buildTray() {
  if (!tray) {
    tray = new Tray(nativeImage.createFromPath(icon("tray.png")));
    tray.on("click", showWindow);
  }
  tray.setToolTip(["Bagman", lastLeft].filter(Boolean).join("\n"));
  const loginOn = loginIsOn();
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: "Open Bagman", click: showWindow },
      ...(lastLeft ? [{ label: lastLeft, enabled: false }] : []),
      ...(lastLinks.length
        ? lastLinks.slice(0, 5).map((l) => ({ label: l.text.length > 90 ? `${l.text.slice(0, 89)}…` : l.text, click: () => openPage("/accounts#connections") }))
        : lastSyncNote ? [{ label: lastSyncNote, click: () => openPage("/accounts") }] : []),
      ...lastSignins.slice(0, 2).map((x) => ({ label: x.title, click: () => openPage(x.path) })),
      { type: "separator" },
      { label: tickRunning ? "Syncing…" : "Sync banks now", enabled: !!services && !tickRunning, click: () => tick({ sync: true, manual: true }) },
      { label: "Back up now", enabled: !!services?.pool, click: backupNow },
      { label: "Open backups folder", click: () => { mkdirSync(join(dataDir, "backups"), { recursive: true }); shell.openPath(join(dataDir, "backups")); } },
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
      { label: "Quit Bagman", click: quit },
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
ipcMain.handle("desktop:info", (e) => (fromStartPage(e) ? { mode: settings?.mode ?? null, canStartFresh: !!findPostgrest(binDirs) } : null));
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
  await stop();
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
  Menu.setApplicationMenu(null);
  settings = loadSettings(dataDir);
  checkLastUpdate();
  try { renameEnvKeys(dataDir, log); } catch (e) { log(`[desktop] couldn't rename old setting names: ${e.code ?? e.message}`); }
  secrets = loadSecrets(dataDir, crypt());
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
  buildTray();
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
