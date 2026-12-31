// Updates from the project's GitHub Releases, with nothing secret in the app.
//
// Each release carries three files: the Windows zip, bagman-update.json (version, zip name, size, sha256) and
// bagman-update.json.sig, an Ed25519 signature over the JSON's exact bytes. The app holds only the public key
// (build/update-key.pem), so a release has to be signed with the private key, which never goes in the repo. Someone
// who got into the GitHub account could upload files, but not ones this check accepts.
//
// Nothing is asked of GitHub until the repo is named in package.json ("bagman": { "updateRepo": "owner/name" }) and
// a public key is in the build. The person can turn checking off in the tray.
const { createHash, createPublicKey, verify } = require("node:crypto");
const { createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");

const MANIFEST = "bagman-update.json";
const HOSTS = new Set(["github.com", "objects.githubusercontent.com", "release-assets.githubusercontent.com"]);
const REPO = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/;
const VERSION = /^(\d{1,4})\.(\d{1,4})\.(\d{1,4})$/;

function newer(a, b) {
  const x = VERSION.exec(a), y = VERSION.exec(b);
  if (!x || !y) return false;
  for (let i = 1; i <= 3; i++) if (Number(x[i]) !== Number(y[i])) return Number(x[i]) > Number(y[i]);
  return false;
}

// How long to wait before the next automatic check. Counts from the last check, not from when Bagman started, so a
// PC that restarts every few hours still checks twice a day. A first check comes a couple of minutes after start.
const EVERY = 12 * 3600e3;
const SOON = 2 * 60e3;
function nextCheckDelay(lastCheck, now = Date.now()) {
  const last = Date.parse(lastCheck ?? "");
  if (!Number.isFinite(last) || last > now) return SOON;
  return Math.max(SOON, EVERY - (now - last));
}

// Which page may ask about updates: Bagman's own pages (served from its local address) and its start pages. Any
// other page, like a bank's sign-in window, gets nothing.
function fromApp(url, origin) {
  let u;
  try {
    u = new URL(String(url));
  } catch {
    return false;
  }
  if (u.protocol === "file:") return /\/ui\/[^/]+\.html$/.test(u.pathname);
  return !!origin && u.origin === origin;
}

function loadKey(path) {
  if (!existsSync(path)) return null;
  const key = createPublicKey(readFileSync(path));
  if (key.asymmetricKeyType !== "ed25519") throw new Error("update key isn't Ed25519");
  return key;
}

// The signed release note, or why it was turned down. A good signature on something odd is still turned down.
function readManifest(bytes, sigText, key) {
  let sig;
  try {
    sig = Buffer.from(String(sigText).trim(), "base64");
  } catch {
    return { error: "signature unreadable" };
  }
  if (sig.length !== 64 || !verify(null, bytes, key, sig)) return { error: "signature doesn't match" };
  let m;
  try {
    m = JSON.parse(bytes.toString("utf8"));
  } catch {
    return { error: "not JSON" };
  }
  if (m?.app !== "bagman-desktop") return { error: "not a Bagman release" };
  if (!VERSION.test(m.version ?? "")) return { error: "bad version" };
  if (m.file !== `Bagman-${m.version}-win.zip`) return { error: "bad file name" };
  if (!Number.isSafeInteger(m.size) || m.size < 1e6 || m.size > 2e9) return { error: "bad size" };
  if (!/^[0-9a-f]{64}$/.test(m.sha256 ?? "")) return { error: "bad hash" };
  return { manifest: { app: m.app, version: m.version, file: m.file, size: m.size, sha256: m.sha256 } };
}

async function get(url, fetchImpl, timeoutMs = 30000) {
  const r = await fetchImpl(url, { redirect: "follow", signal: AbortSignal.timeout(timeoutMs), headers: { "user-agent": "Bagman" } });
  const host = new URL(r.url || url).hostname;
  if (!HOSTS.has(host) && !host.endsWith(".githubusercontent.com") && host !== "127.0.0.1") throw new Error(`update went to ${host}`);
  if (!r.ok) throw new Error(`${r.status} from ${host}`);
  return r;
}

// Is there a newer signed release? Returns { manifest } for one, { none: true } when up to date, { off } when the
// build can't check (no repo named, no key), or throws on a network or signature problem.
async function check({ repo, key, current, fetchImpl = fetch, base = "https://github.com" }) {
  if (!repo || !REPO.test(repo)) return { off: "no repo named" };
  if (!key) return { off: "no update key in this build" };
  const latest = `${base}/${repo}/releases/latest/download`;
  const [json, sig] = await Promise.all([
    get(`${latest}/${MANIFEST}`, fetchImpl).then((r) => r.arrayBuffer()),
    get(`${latest}/${MANIFEST}.sig`, fetchImpl).then((r) => r.text()),
  ]);
  const out = readManifest(Buffer.from(json), sig, key);
  if (out.error) throw new Error(`release turned down: ${out.error}`);
  return newer(out.manifest.version, current) ? { manifest: out.manifest } : { none: true };
}

// Fetches the zip named in a signed manifest into dir, checking size and sha256 as it goes. Returns its path. A zip
// already there with the right hash isn't fetched again.
async function download(manifest, { repo, dir, fetchImpl = fetch, base = "https://github.com" }) {
  mkdirSync(dir, { recursive: true });
  const dest = join(dir, manifest.file);
  if (existsSync(dest) && statSync(dest).size === manifest.size && (await hashFile(dest)) === manifest.sha256) return dest;
  const part = `${dest}.part`;
  rmSync(part, { force: true });
  const r = await get(`${base}/${repo}/releases/download/v${manifest.version}/${manifest.file}`, fetchImpl, 30 * 60 * 1000);
  const hash = createHash("sha256");
  let size = 0;
  const out = createWriteStream(part, { mode: 0o600 });
  // A write that fails (the disk is full) is an "error" event: with no listener it's an uncaught exception, a crash in
  // Electron's main process, and a "drain" that never comes. Kept here and thrown, and the part file goes on any failure.
  let failed = null;
  out.on("error", (e) => { failed ??= e; });
  const settled = (ev) => new Promise((res) => { const done = () => { out.off(ev, done); out.off("error", done); res(); }; out.once(ev, done); out.once("error", done); });
  try {
    try {
      for await (const chunk of r.body) {
        if (failed) throw failed;
        size += chunk.length;
        if (size > manifest.size) throw new Error("download bigger than the release says");
        hash.update(chunk);
        if (!out.write(chunk)) await settled("drain");
      }
    } finally {
      if (!out.destroyed) { const end = settled("finish"); out.end(); await end; }
      if (!out.closed && out.close) await new Promise((res) => out.close(() => res()));
    }
    if (failed) throw failed;
    if (size !== manifest.size || hash.digest("hex") !== manifest.sha256) throw new Error("download doesn't match the signed release");
    renameSync(part, dest);
  } catch (e) {
    rmSync(part, { force: true });
    throw e;
  }
  return dest;
}

function hashFile(path) {
  return new Promise((res, rej) => {
    const h = createHash("sha256");
    require("node:fs").createReadStream(path).on("data", (c) => h.update(c)).on("error", rej).on("end", () => res(h.digest("hex")));
  });
}

// PowerShell treats the curly quotes ‘ ’ ‚ ‛ as single quotes too, so each is doubled like '.
const ps = (s) => `'${String(s).replace(/['\u2018\u2019\u201A\u201B]/g, (q) => q + q)}'`;

// The file a version leaves once it has opened (single-instance lock, window and tray), so the installer knows the new
// version really started. Left before its database starts: a slow first start mustn't be taken for a failed one.
const markerFile = (dataDir, version) => join(dataDir, "updates", `started-${version}.ok`);
function markStarted(dataDir, version) {
  mkdirSync(join(dataDir, "updates"), { recursive: true });
  writeFileSync(markerFile(dataDir, version), new Date().toISOString());
}

// The PowerShell that runs after Bagman closes: checks the zip again, unpacks it beside the app's folder, swaps the
// folders (the old one is kept as <folder>-before-<version>, and only the newest such copy is kept), and opens
// Bagman again. On any failure it puts the old folder back and opens that. Every rename is retried for 20 seconds (a
// virus scanner or the indexer can hold a folder), and whatever is at the app's path is opened, so a lock never leaves
// Bagman closed. Once the new version is open it waits up
// to waitSec for that version's started marker (markerFile); with none, the new version is closed, its folder kept
// as <folder>-failed-<version>, and the last version goes back and opens. A copy started with its own data folder
// (BAGMAN_DESKTOP_DATA) reopens on that folder too, since the reopen runs from Task Scheduler, which doesn't pass it
// along. The data folder isn't touched; the app took a backup before closing.
function applyScript({ appDir, zip, sha256, version, pid, logFile, dataDir = null, marker, waitSec = 180 }) {
  if (!marker) throw new Error("applyScript needs the started marker's path");
  return `$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'
$app = ${ps(appDir)}; $zip = ${ps(zip)}; $want = ${ps(sha256.toUpperCase())}; $ver = ${ps(version)}; $log = ${ps(logFile)}; $ok = ${ps(marker)}
function Say($m) { Add-Content -LiteralPath $log -Value ("{0} {1}" -f (Get-Date -Format o), $m) }
$parent = Split-Path -Parent $app; $leaf = Split-Path -Leaf $app
$new = Join-Path $parent "$leaf-update"; $old = Join-Path $parent "$leaf-before-$ver"
$swapped = $false; $updated = $false
function Rename-Soon($from, $name) { for ($i = 0; $i -lt 20; $i++) { try { Rename-Item -LiteralPath $from -NewName $name; return } catch { if ($i -eq 19) { throw }; Start-Sleep 1 } } }
Say "started $ver (installer pid $PID)"
try {
  for ($i = 0; $i -lt 240 -and (Get-Process -Id ${Number(pid)} -ErrorAction SilentlyContinue); $i++) { Start-Sleep -Milliseconds 500 }
  if (Get-Process -Id ${Number(pid)} -ErrorAction SilentlyContinue) { throw 'Bagman did not close' }
  Say "Bagman closed"
  Start-Sleep 2
  if ((Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash -ne $want) { throw 'zip changed since it was checked' }
  if (Test-Path -LiteralPath $new) { Remove-Item -LiteralPath $new -Recurse -Force }
  Expand-Archive -LiteralPath $zip -DestinationPath $new
  if (-not (Test-Path -LiteralPath (Join-Path $new 'Bagman.exe'))) { throw 'no Bagman.exe in the update' }
  if (Test-Path -LiteralPath $old) { $old = "$old-$(Get-Date -Format yyyyMMddHHmmss)" }
  Rename-Soon $app (Split-Path -Leaf $old)
  $swapped = $true
  Rename-Soon $new $leaf
  $updated = $true
  Say "updated to $ver; the last version is in $old"
  Say "swapped the folders"
  Get-ChildItem -LiteralPath $parent -Directory -Filter "$leaf-before-*" | Where-Object { $_.Name -ne (Split-Path -Leaf $old) } | ForEach-Object { Remove-Item -LiteralPath $_.FullName -Recurse -Force -ErrorAction SilentlyContinue }
  Remove-Item -LiteralPath $zip -Force -ErrorAction SilentlyContinue
} catch {
  Say "update to $ver failed: $_"
  if ($swapped -and -not (Test-Path -LiteralPath $app)) {
    try { Rename-Soon $old $leaf; Say 'put the last version back' } catch { Say "couldn't put the last version back: $_"; try { Rename-Soon $new $leaf; Say 'kept the new version instead' } catch { Say "couldn't put either version in place: $_" } }
  }
  if (Test-Path -LiteralPath $new) { Remove-Item -LiteralPath $new -Recurse -Force -ErrorAction SilentlyContinue }
}
Say "opening Bagman"
# Electron joins the console of whatever opens it: Bagman would then live and die with this script's console window.
$env:ELECTRON_NO_ATTACH_CONSOLE = '1'
${dataDir ? `$env:BAGMAN_DESKTOP_DATA = ${ps(dataDir)}
` : ""}Remove-Item -LiteralPath $ok -Force -ErrorAction SilentlyContinue
try { Start-Process -FilePath (Join-Path $app 'Bagman.exe') } catch { Say "couldn't open Bagman: $_" }
if ($updated) {
  $up = $false
  for ($i = 0; $i -lt ${Number(waitSec)} -and -not $up; $i++) { Start-Sleep 1; $up = Test-Path -LiteralPath $ok }
  if ($up) { Say "$ver started" } else {
    Say "update to $ver failed: the new version didn't start within ${Number(waitSec)} seconds, so the last version was put back"
    $bad = Join-Path $parent "$leaf-failed-$ver"
    try {
      for ($i = 0; $i -lt 20; $i++) {
        # Compared in 8.3 short form on both sides: the app's path may arrive short (C:\\Users\\RUNNER~1\\...) while
        # Windows reports a process's path long, and a mismatch would leave the new version running and its folder locked.
        $fso = $null; $appShort = $app; try { $fso = New-Object -ComObject Scripting.FileSystemObject; $appShort = $fso.GetFolder($app).ShortPath } catch {}
        Get-Process -ErrorAction SilentlyContinue | Where-Object { $p = $_.Path; if (-not $p) { $false } else { try { if (-not $fso) { throw "no fso" }; $fso.GetFile($p).ShortPath.StartsWith("$appShort\\", [StringComparison]::OrdinalIgnoreCase) } catch { $p.StartsWith("$app\\", [StringComparison]::OrdinalIgnoreCase) } } } | Stop-Process -Force -ErrorAction SilentlyContinue
        try { if (Test-Path -LiteralPath $bad) { Remove-Item -LiteralPath $bad -Recurse -Force }; Rename-Item -LiteralPath $app -NewName (Split-Path -Leaf $bad); break } catch { if ($i -eq 19) { throw }; Start-Sleep 1 }
      }
      try { Rename-Soon $old $leaf; Say 'put the last version back' } catch { Say "couldn't put the last version back: $_"; Rename-Soon $bad $leaf; Say 'kept the new version instead' }
    } catch { Say "couldn't put the last version back: $_" }
    # Whatever is at the app's path now (the last version, or the new one if neither move worked) opens again.
    try { Start-Process -FilePath (Join-Path $app 'Bagman.exe') } catch { Say "couldn't open Bagman: $_" }
  }
}
`;
}

// The task name carries the Windows user's name, so two people on one PC don't trip over each other's update.
const TASK = "Bagman update";

// Starts the apply script outside Bagman. A process Bagman starts itself can be ended along with Bagman (Windows
// keeps apps in job objects), which is what stopped 0.2.0 and 0.3.1 from ever swapping folders. A scheduled task
// with no trigger runs as the same person, in their session, but belongs to Task Scheduler, so it outlives
// Bagman. Plain Start-Process is the fallback, and the app waits for the script's "started" line either way.
// 0.5.6: the task runs wscript.exe (a program with no console) on hiddenScript, which starts PowerShell with its
// window hidden from the first moment. Before, the task ran powershell.exe itself, and -WindowStyle Hidden only hides
// a console after it has opened: with Windows Terminal as the default terminal it stayed open for the whole update.
function launchScript({ applyFile, hiddenFile }) {
  if (!hiddenFile) throw new Error("launchScript needs the hidden start file");
  return `$ErrorActionPreference = 'Stop'
$file = ${ps(applyFile)}; $hidden = ${ps(hiddenFile)}; $task = "${TASK} ($env:USERNAME)"
$arg = '//B //Nologo "' + $hidden + '"'
try {
  $a = New-ScheduledTaskAction -Execute 'wscript.exe' -Argument $arg
  $s = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Minutes 15)
  Register-ScheduledTask -TaskName $task -Action $a -Settings $s -Force | Out-Null
  Start-ScheduledTask -TaskName $task
  'launched by task'
} catch {
  "task failed: $($_.Exception.Message)"
  Start-Process -FilePath 'wscript.exe' -ArgumentList $arg
  'launched directly'
}
`;
}

// The hidden start: a VBScript (saved as UTF-16 so any name in the path survives) that runs the apply script in
// PowerShell with window style 0, hidden from creation, and doesn't wait for it.
function hiddenScript({ applyFile }) {
  const cmd = `powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "${applyFile}"`;
  return `CreateObject("WScript.Shell").Run "${cmd.replace(/"/g, '""')}", 0, False\r\n`;
}

// Removes the leftover task after an update. It has no trigger, so it never runs on its own; this is tidying.
function cleanupScript() {
  return `Unregister-ScheduledTask -TaskName "${TASK} ($env:USERNAME)" -Confirm:$false -ErrorAction SilentlyContinue`;
}

// Waits for text to show up in a log past a given size, so the app knows the installer really started.
async function waitForLine(file, from, text, ms = 20000, step = 250) {
  const end = Date.now() + ms;
  for (;;) {
    try {
      const buf = readFileSync(file);
      if (buf.subarray(Math.min(from, buf.length)).toString("utf8").includes(text)) return true;
    } catch {}
    if (Date.now() >= end) return false;
    await new Promise((r) => setTimeout(r, step));
  }
}

// After a restart for an update: did the version actually change? If not, the reason from the installer's log.
function outcome({ pending, current, logText = "" }) {
  const version = pending?.version;
  if (!version) return null;
  if (current === version) return { ok: true, version, from: pending.from ?? null };
  // Only this try's lines: the log keeps earlier tries (an earlier failure isn't why this one didn't finish), and
  // "started 0.5.20" isn't a try at 0.5.2.
  const esc = version.replace(/\./g, "\\.");
  let lines = String(logText).split(/\r?\n/);
  const start = lines.findLastIndex((l) => new RegExp(`\\bstarted ${esc}(?![\\d.])`).test(l));
  if (start >= 0) lines = lines.slice(start);
  const failed = lines.filter((l) => l.includes(`update to ${version} failed:`)).pop();
  let reason;
  // Said with a full stop added (main.cjs), so PowerShell's own ending one goes.
  if (failed) reason = failed.slice(failed.indexOf("failed:") + 7).trim().replace(/[.\s]+$/, "") || "the installer stopped with an error it didn't name, so the old version was kept";
  else if (start >= 0) reason = "the installer stopped partway, so the old version was kept";
  else reason = "the installer never ran";
  return { ok: false, version, from: pending.from ?? current, reason };
}


module.exports = { MANIFEST, EVERY, SOON, TASK, newer, nextCheckDelay, fromApp, loadKey, readManifest, check, download, applyScript, markerFile, markStarted, launchScript, hiddenScript, cleanupScript, waitForLine, outcome, hashFile };
