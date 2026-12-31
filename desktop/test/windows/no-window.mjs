// Windows only, run by the Windows check: an update shows no window, and Bagman reopened by an update is tied to no
// console. Dec 31, 2026: an update opened a terminal window that stayed after Bagman restarted, printed Electron's
// warnings, and closed Bagman when it was closed.
//   A. This version's own update start, for real: launch-update.ps1 registers the scheduled task, the task runs
//      wscript.exe on the hidden start file, wscript starts the apply script in PowerShell. A watcher looks for any
//      visible window from that chain (wscript, the PowerShell, its console host, Windows Terminal) the whole time.
//      A stand-in Bagman.exe (whoami.exe) is enough here: the script only opens it and waits for the marker.
//   B. The built Bagman opened from a console the way an update script opens it, then that script ends: once with
//      ELECTRON_NO_ATTACH_CONSOLE (this version's script) and once without (0.5.5's and older scripts, which the
//      first update to this version still runs). Either way Bagman must keep running after the script and its
//      console are gone, and no console host may be left alive for it.
// Usage: node test/windows/no-window.mjs <folder with the built Bagman.exe>
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

if (process.platform !== "win32") throw new Error("This check runs on Windows.");
const require = createRequire(import.meta.url);
const u = require("../../lib/updater.cjs");
const built = resolve(process.argv[2] ?? "");
if (!existsSync(join(built, "Bagman.exe"))) throw new Error("Usage: no-window.mjs <folder with the built Bagman.exe>");

const whoami = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "whoami.exe");
const say = (s) => console.log(`[no-window] ${s}`);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const psq = (s) => `'${String(s).replace(/'/g, "''")}'`;
const ps = (cmd, timeout = 120000) => execFileSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", cmd], { encoding: "utf8", timeout, windowsHide: true });
const fail = (why, log) => { if (log && existsSync(log)) console.log("---- log ----\n" + readFileSync(log, "utf8")); throw new Error(why); };

// Every process whose command line names `tag`, with its children (a console host), and which of them show a window.
// MainWindowHandle is 0 unless the window is visible, so a hidden console never counts.
const watcherScript = (tag, out, seconds) => `
$tag = ${psq(tag)}; $out = ${psq(out)}; $until = (Get-Date).AddSeconds(${seconds}); $seen = @{}
$before = @{}; Get-Process | Where-Object { $_.MainWindowHandle -ne 0 } | ForEach-Object { $before[$_.Id] = 1 }
while ((Get-Date) -lt $until) {
  $mine = @(Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and $_.CommandLine.Contains($tag) })
  $ids = @($mine | ForEach-Object { $_.ProcessId })
  $kids = @(if ($ids.Count) { Get-CimInstance Win32_Process | Where-Object { $ids -contains $_.ParentProcessId } })
  foreach ($p in @($mine) + @($kids)) {
    $g = Get-Process -Id $p.ProcessId -ErrorAction SilentlyContinue
    if ($g -and $g.MainWindowHandle -ne 0 -and -not $seen[$g.Id]) { $seen[$g.Id] = 1; Add-Content -LiteralPath $out -Value ("visible: {0} ({1}) '{2}'" -f $g.ProcessName, $g.Id, $g.MainWindowTitle) }
  }
  # Windows Terminal (the default terminal on Windows 11) owns the windows it hosts: any new one counts.
  Get-Process WindowsTerminal, OpenConsole -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 -and -not $before[$_.Id] -and -not $seen[$_.Id] } | ForEach-Object { $seen[$_.Id] = 1; Add-Content -LiteralPath $out -Value ("visible: {0} ({1}) '{2}'" -f $_.ProcessName, $_.Id, $_.MainWindowTitle) }
  Start-Sleep -Milliseconds 150
}
Add-Content -LiteralPath $out -Value 'watched'
`;
function watch(tag, seconds) {
  const out = join(mkdtempSync(join(tmpdir(), "bagman-watch-")), "seen.txt");
  const file = out.replace(/seen\.txt$/, "watch.ps1");
  writeFileSync(file, watcherScript(tag, out, seconds));
  const p = spawn("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", file], { stdio: "ignore", windowsHide: true });
  const done = new Promise((r) => p.once("exit", r));
  return { stop: async () => { p.kill(); await done; return existsSync(out) ? readFileSync(out, "utf8") : ""; }, done: done.then(() => (existsSync(out) ? readFileSync(out, "utf8") : "")) };
}
// Console hosts whose parent is `pid`: alive after `pid` is gone means another process still holds that console.
const hostsOf = (pid) => ps(`@(Get-CimInstance Win32_Process | Where-Object { $_.ParentProcessId -eq ${Number(pid)} -and ($_.Name -eq 'conhost.exe' -or $_.Name -eq 'OpenConsole.exe') }).Count`).trim();
const alive = (pid) => ps(`[bool](Get-Process -Id ${Number(pid)} -ErrorAction SilentlyContinue)`).trim() === "True";

// ---- A. This version's update start makes no window.
{
  const root = mkdtempSync(join(tmpdir(), "bagman-nowin-"));
  const tag = root.split(/[\\/]/).pop();
  const app = join(root, "Bagman"), stage = join(root, "stage"), zip = join(root, "update.zip"), updates = join(root, "data", "updates");
  const log = join(root, "update.log"), marker = join(updates, "started-9.9.9.ok");
  for (const [dir, tag2] of [[app, "old"], [stage, "new"]]) { mkdirSync(dir, { recursive: true }); copyFileSync(whoami, join(dir, "Bagman.exe")); writeFileSync(join(dir, "which.txt"), tag2); }
  mkdirSync(updates, { recursive: true });
  ps(`Compress-Archive -Path '${stage}\\*' -DestinationPath '${zip}'`);
  const sha = createHash("sha256").update(readFileSync(zip)).digest("hex");
  const gone = spawnSync(whoami, [], { stdio: "ignore" }).pid;
  const script = join(updates, "apply-9.9.9.ps1"), hidden = join(updates, "launch-update.vbs"), launcher = join(updates, "launch-update.ps1");
  // Written the way Bagman writes them (main.cjs): byte-order marks, the hidden start file as UTF-16.
  writeFileSync(script, "\ufeff" + u.applyScript({ appDir: app, zip, sha256: sha, version: "9.9.9", pid: gone, logFile: log, marker, waitSec: 30 }), "utf8");
  writeFileSync(hidden, "\ufeff" + u.hiddenScript({ applyFile: script }), "utf16le");
  writeFileSync(launcher, "\ufeff" + u.launchScript({ applyFile: script, hiddenFile: hidden }), "utf8");
  const w = watch(tag, 90);
  await wait(3000); // the watcher has looked once before anything starts
  // Run the launcher as Bagman does: a hidden PowerShell with no window of its own (execFile with windowsHide).
  const how = execFileSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden", "-File", launcher], { encoding: "utf8", windowsHide: true, timeout: 30000 }).trim();
  say(`launcher: ${how.replace(/\s+/g, " ")}`);
  if (!/launched by task/.test(how)) fail(`the scheduled task should start the update, got: ${how}`, log);
  let text = "";
  for (let i = 0; i < 120 && !/opening Bagman/.test(text); i++) { await wait(250); text = existsSync(log) ? readFileSync(log, "utf8") : ""; }
  if (!/opening Bagman/.test(text)) fail("the update never reached opening Bagman", log);
  writeFileSync(marker, "ok");
  for (let i = 0; i < 120 && !/9\.9\.9 started/.test(text); i++) { await wait(250); text = readFileSync(log, "utf8"); }
  if (!/9\.9\.9 started/.test(text)) fail("the update should finish", log);
  const pid = Number(text.match(/installer pid (\d+)/)?.[1]);
  for (let i = 0; i < 60 && alive(pid); i++) await wait(500);
  if (alive(pid)) fail("the update script should end once the new version started", log);
  const seen = await w.stop();
  try { ps(u.cleanupScript()); } catch {}
  if (/visible:/.test(seen)) fail(`an update showed a window:\n${seen}`, log);
  if (readFileSync(join(app, "which.txt"), "utf8") !== "new") fail("the new version should be in place", log);
  say("A: the update ran start to finish through the scheduled task with no window shown");
}

// ---- B. Bagman opened from an update script's console stays up, and holds no console, after the script ends.
async function openedFromScript(name, withVar) {
  const data = mkdtempSync(join(tmpdir(), `bagman-console-${name}-`));
  const tag = data.split(/[\\/]/).pop();
  const opener = join(data, "open.ps1");
  // What the apply script does at its end: (this version: the variable), Start-Process Bagman, wait, end.
  writeFileSync(opener, "\ufeff" + `$env:BAGMAN_DESKTOP_DATA = ${psq(data)}
${withVar ? "$env:ELECTRON_NO_ATTACH_CONSOLE = '1'\n" : ""}Start-Process -FilePath ${psq(join(built, "Bagman.exe"))}
Start-Sleep 25
`, "utf8");
  // A console of its own, hidden, as the scheduled task's PowerShell has (the tag names it for finding it).
  const hidden = join(data, "open.vbs");
  writeFileSync(hidden, "\ufeff" + `CreateObject("WScript.Shell").Run "powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File ""${opener}""", 0, False\r\n`, "utf16le");
  spawn("wscript.exe", ["//B", "//Nologo", hidden], { stdio: "ignore", windowsHide: true, detached: true }).unref();
  let pid = 0;
  for (let i = 0; i < 40 && !pid; i++) { await wait(250); pid = Number(ps(`@(Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'powershell.exe' -and $_.CommandLine -and $_.CommandLine.Contains(${psq(tag)}) })[0].ProcessId`).trim()) || 0; }
  if (!pid) fail(`${name}: the opener never started`);
  for (let i = 0; i < 80 && alive(pid); i++) await wait(500);
  if (alive(pid)) fail(`${name}: the opener should have ended`);
  await wait(8000); // a relaunched copy is up by now
  const log = join(data, "logs", "bagman.log");
  const running = ps(`@(Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'Bagman.exe' -and $_.CommandLine -notmatch '--type=' }).Count`).trim();
  const hosts = hostsOf(pid);
  try { execFileSync("taskkill", ["/F", "/T", "/IM", "Bagman.exe"], { stdio: "ignore" }); } catch {}
  try { execFileSync("taskkill", ["/F", "/T", "/IM", "postgres.exe"], { stdio: "ignore" }); } catch {}
  try { execFileSync("taskkill", ["/F", "/T", "/IM", "postgrest.exe"], { stdio: "ignore" }); } catch {}
  if (running === "0") fail(`${name}: Bagman should still be running after the script ended`, log);
  if (hosts !== "0") fail(`${name}: Bagman still holds the script's console (${hosts} console host(s) alive); closing that window would close Bagman`, log);
  if (!existsSync(log) || !/\[desktop\]/.test(readFileSync(log, "utf8"))) fail(`${name}: Bagman never wrote its log`, log);
  say(`B: opened by ${withVar ? "this version's" : "an older"} update script, Bagman runs on with no console after the script ends`);
}
await openedFromScript("this-version", true);
await openedFromScript("older-script", false);
say("all checks passed");
