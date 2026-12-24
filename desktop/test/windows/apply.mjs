// Windows only, run by the Windows check: the update script (updater.applyScript) for real, in PowerShell, on made-up
// app folders. The update test in the release workflow updates from the release before, so it runs the old version's
// script; this one runs the script this version will use for its own next update, before any copy of it ships.
//   1. A new version that starts (its started marker appears): the new folder is in place, the last one kept.
//   2. A new version that never starts: it is moved aside as <folder>-failed-<version>, the last one is back.
//   3. A zip that doesn't match its hash: nothing moves, the last version opens.
//   4. A new version that never starts, whose folder is held by another program (a process with its current folder
//      in it, which Windows won't let a rename move and the script doesn't stop): the put-back can't move it, so the
//      new version stays at the app's path and opens. The app's path is never left empty, nothing is deleted.
//   5. The same, with the last version's folder held: the new one is moved aside, the last one can't come back, so
//      the new one goes back in place and opens.
// A stand-in Bagman.exe (a copy of Windows' whoami.exe, which prints a name and exits) is enough: the script only
// starts it and waits for the marker.
// Usage: node test/windows/apply.mjs
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

if (process.platform !== "win32") throw new Error("This check runs on Windows.");
const require = createRequire(import.meta.url);
const { applyScript } = require("../../lib/updater.cjs");

const exe = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "whoami.exe");
const say = (s) => console.log(`[apply] ${s}`);
const fail = (why, log) => { console.log("---- update.log ----\n" + (existsSync(log) ? readFileSync(log, "utf8") : "(none)")); throw new Error(why); };
const ps = (args) => execFileSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", ...args], { encoding: "utf8", timeout: 240000 });
// A finished process's id, so the script's "wait for Bagman to close" is over at once.
const gonePid = () => spawnSync(exe, [], { stdio: "ignore" }).pid;

function folder(path, tag) {
  mkdirSync(path, { recursive: true });
  copyFileSync(exe, join(path, "Bagman.exe"));
  writeFileSync(join(path, "which.txt"), tag);
}
const which = (path) => (existsSync(join(path, "which.txt")) ? readFileSync(join(path, "which.txt"), "utf8") : null);

// A program whose current folder is `dir`, so Windows refuses to rename the folder while it runs.
const holdOpen = (dir) => require("node:child_process").spawn("powershell.exe", ["-NoProfile", "-Command", "Start-Sleep 70"], { cwd: dir, stdio: "ignore" });

function run(name, { starts, badHash = false, hold = null }) {
  // Windows' temp folder can come back as an 8.3 short name (C:\Users\RUNNER~1\...): kept that way here, since
  // the script must work whichever form its paths arrive in (0.5.2's first run caught it deleting the kept folder).
  const root = mkdtempSync(join(tmpdir(), `bagman-apply-${name}-`));
  const app = join(root, "Bagman"), stage = join(root, "stage"), zip = join(root, "update.zip");
  const log = join(root, "update.log"), marker = join(root, "data", "updates", "started-9.9.9.ok");
  mkdirSync(join(root, "data", "updates"), { recursive: true });
  folder(app, "old");
  folder(stage, "new");
  ps(["-Command", `Compress-Archive -Path '${stage}\\*' -DestinationPath '${zip}'`]);
  const sha = badHash ? "0".repeat(64) : createHash("sha256").update(readFileSync(zip)).digest("hex");
  const script = join(root, "apply.ps1");
  writeFileSync(script, applyScript({ appDir: app, zip, sha256: sha, version: "9.9.9", pid: gonePid(), logFile: log, marker, waitSec: 15 }));
  // The new version "starting": write its marker once the script says it's opening Bagman.
  const watcher = starts
    ? setInterval(() => { if (existsSync(log) && /opening Bagman/.test(readFileSync(log, "utf8"))) { writeFileSync(marker, "ok"); clearInterval(watcher); } }, 200)
    : null;
  // Once the folders are swapped (the new version is at the app's path, the last one is Bagman-before-9.9.9), hold one.
  let holder = null;
  const holding = hold
    ? setInterval(() => { if (existsSync(log) && /opening Bagman/.test(readFileSync(log, "utf8"))) { holder = holdOpen(hold === "new" ? app : join(root, "Bagman-before-9.9.9")); clearInterval(holding); } }, 200)
    : null;
  return new Promise((resolve) => {
    const child = require("node:child_process").spawn("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script], { stdio: "inherit" });
    child.on("exit", (code) => {
      if (watcher) clearInterval(watcher);
      if (holding) clearInterval(holding);
      if (hold && !holder) fail("the folder was never held", log);
      holder?.kill();
      resolve({ code, root, app, log, failed: join(root, "Bagman-failed-9.9.9"), before: join(root, "Bagman-before-9.9.9") });
    });
  });
}

{
  const r = await run("starts", { starts: true });
  if (which(r.app) !== "new") fail(`a version that starts should be in place, found ${which(r.app)}`, r.log);
  if (which(r.before) !== "old") fail("the last version should be kept as Bagman-before-9.9.9", r.log);
  if (!/9\.9\.9 started/.test(readFileSync(r.log, "utf8"))) fail("the log should say the new version started", r.log);
  say("a version that starts stays, the last one is kept");
}
{
  const r = await run("never-starts", { starts: false });
  if (which(r.app) !== "old") fail(`a version that never starts should be put back, found ${which(r.app)}`, r.log);
  if (which(r.failed) !== "new") fail("the version that didn't start should be kept as Bagman-failed-9.9.9", r.log);
  if (!/didn't start within 15 seconds/.test(readFileSync(r.log, "utf8"))) fail("the log should say why", r.log);
  say("a version that never starts is put back");
}
{
  const r = await run("bad-hash", { starts: false, badHash: true });
  if (which(r.app) !== "old") fail(`a zip that doesn't match should change nothing, found ${which(r.app)}`, r.log);
  if (existsSync(r.before) || existsSync(r.failed)) fail("nothing should have moved", r.log);
  if (!/zip changed since it was checked/.test(readFileSync(r.log, "utf8"))) fail("the log should say the zip changed", r.log);
  say("a zip that doesn't match changes nothing");
}
{
  const r = await run("new-held", { starts: false, hold: "new" });
  if (which(r.app) !== "new") fail(`with the new folder held, it should stay at the app's path, found ${which(r.app)}`, r.log);
  if (which(r.before) !== "old") fail("the last version should still be kept as Bagman-before-9.9.9", r.log);
  if (!/couldn't put the last version back/.test(readFileSync(r.log, "utf8"))) fail("the log should say the last version couldn't come back", r.log);
  say("a held new folder stays in place and opens; nothing is deleted");
}
{
  const r = await run("old-held", { starts: false, hold: "old" });
  if (which(r.app) !== "new") fail(`with the last version's folder held, the new one should go back in place, found ${which(r.app)}`, r.log);
  if (which(r.before) !== "old") fail("the last version should still be in Bagman-before-9.9.9", r.log);
  if (!/kept the new version instead/.test(readFileSync(r.log, "utf8"))) fail("the log should say the new version was kept", r.log);
  say("a held last-version folder: the new one goes back in place and opens");
}
say("all five passed");
