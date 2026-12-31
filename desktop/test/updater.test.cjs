// Updates from GitHub Releases (lib/updater.cjs): only a release signed with the private key is taken, and the zip
// has to match what the signed note says. A local server stands in for github.com.
const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const { createHash, generateKeyPairSync, sign } = require("node:crypto");
const { mkdtempSync, readFileSync, existsSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const u = require("../lib/updater.cjs");

const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const other = generateKeyPairSync("ed25519").privateKey;
const zip = Buffer.alloc(1_200_000, 7);
const sha = createHash("sha256").update(zip).digest("hex");
const note = (o = {}) => Buffer.from(JSON.stringify({ app: "bagman-desktop", version: "0.3.0", file: "Bagman-0.3.0-win.zip", size: zip.length, sha256: sha, ...o }));
const sig = (bytes, key = privateKey) => sign(null, bytes, key).toString("base64");

function serve(files) {
  return new Promise((res) => {
    const s = http.createServer((req, rsp) => {
      const body = files[req.url];
      if (body === undefined) return rsp.writeHead(404).end();
      rsp.writeHead(200).end(body);
    });
    s.listen(0, "127.0.0.1", () => res({ base: `http://127.0.0.1:${s.address().port}`, close: () => s.close() }));
  });
}

function release(manifest, signature, zipBody = zip) {
  return serve({
    "/me/bagman/releases/latest/download/bagman-update.json": manifest,
    "/me/bagman/releases/latest/download/bagman-update.json.sig": signature,
    "/me/bagman/releases/download/v0.3.0/Bagman-0.3.0-win.zip": zipBody,
  });
}

test("versions compare as numbers", () => {
  assert.equal(u.newer("0.10.0", "0.9.9"), true);
  assert.equal(u.newer("0.2.0", "0.2.0"), false);
  assert.equal(u.newer("0.1.9", "0.2.0"), false);
  assert.equal(u.newer("1.0", "0.2.0"), false);
});

test("a build with no repo or no key asks nothing of GitHub", async () => {
  const fetchImpl = () => assert.fail("fetched");
  assert.deepEqual(await u.check({ repo: "", key: publicKey, current: "0.2.0", fetchImpl }), { off: "no repo named" });
  assert.deepEqual(await u.check({ repo: "me/../x", key: publicKey, current: "0.2.0", fetchImpl }), { off: "no repo named" });
  assert.deepEqual(await u.check({ repo: "me/bagman", key: null, current: "0.2.0", fetchImpl }), { off: "no update key in this build" });
  assert.equal(u.loadKey(join(tmpdir(), "no-such-key.pem")), null);
});

test("a signed newer release is found and its zip downloads", async () => {
  const m = note();
  const s = await release(m, sig(m));
  try {
    const r = await u.check({ repo: "me/bagman", key: publicKey, current: "0.2.0", base: s.base });
    assert.equal(r.manifest.version, "0.3.0");
    const dir = mkdtempSync(join(tmpdir(), "bagman-upd-"));
    const path = await u.download(r.manifest, { repo: "me/bagman", dir, base: s.base });
    assert.equal(createHash("sha256").update(readFileSync(path)).digest("hex"), sha);
    assert.equal(existsSync(`${path}.part`), false);
    assert.equal(await u.download(r.manifest, { repo: "me/bagman", dir, base: "http://127.0.0.1:9" }), path, "a good zip already there isn't fetched again");
    assert.deepEqual(await u.check({ repo: "me/bagman", key: publicKey, current: "0.3.0", base: s.base }), { none: true });
  } finally {
    s.close();
  }
});

test("a release signed with another key, or changed after signing, is turned down", async () => {
  const m = note();
  for (const [body, signature, why] of [
    [m, sig(m, other), /signature doesn't match/],
    [note({ size: zip.length + 1 }), sig(m), /signature doesn't match/],
    [m, "not base64 at all!!", /signature doesn't match/],
  ]) {
    const s = await release(body, signature);
    try {
      await assert.rejects(u.check({ repo: "me/bagman", key: publicKey, current: "0.2.0", base: s.base }), why);
    } finally {
      s.close();
    }
  }
});

test("a well-signed note that names something odd is still turned down", () => {
  for (const [o, why] of [
    [{ app: "other" }, "not a Bagman release"],
    [{ file: "Bagman-0.3.0-win.exe" }, "bad file name"],
    [{ file: "../Bagman-0.3.0-win.zip" }, "bad file name"],
    [{ size: 10 }, "bad size"],
    [{ sha256: "abc" }, "bad hash"],
    [{ version: "0.3" }, "bad version"],
  ]) {
    const b = note(o);
    assert.equal(u.readManifest(b, sig(b), publicKey).error, why);
  }
});

test("a zip that doesn't match the signed note is thrown away", async () => {
  const m = note();
  const bad = Buffer.from(zip);
  bad[5] = 1;
  const s = await release(m, sig(m), bad);
  try {
    const r = await u.check({ repo: "me/bagman", key: publicKey, current: "0.2.0", base: s.base });
    const dir = mkdtempSync(join(tmpdir(), "bagman-upd-"));
    await assert.rejects(u.download(r.manifest, { repo: "me/bagman", dir, base: s.base }), /doesn't match/);
    assert.equal(existsSync(join(dir, "Bagman-0.3.0-win.zip")), false);
    assert.equal(existsSync(join(dir, "Bagman-0.3.0-win.zip.part")), false);
  } finally {
    s.close();
  }
});

test("a redirect to some other host is refused", async () => {
  const fetchImpl = async () => ({ ok: true, url: "https://evil.example/x", status: 200, text: async () => "", arrayBuffer: async () => new ArrayBuffer(0) });
  await assert.rejects(u.check({ repo: "me/bagman", key: publicKey, current: "0.2.0", fetchImpl }), /went to evil\.example/);
});

test("the apply script checks the zip again, keeps the last version and rolls back on failure", () => {
  const s = u.applyScript({ appDir: "C:\\Users\\Mom's PC\\Downloads\\Bagman", zip: "C:\\x\\Bagman-0.3.0-win.zip", sha256: sha, version: "0.3.0", pid: 4242, logFile: "C:\\x\\update.log", marker: "C:\\x\\started-0.3.0.ok" });
  assert.match(s, /\$app = 'C:\\Users\\Mom''s PC\\Downloads\\Bagman'/, "quotes are escaped");
  assert.ok(s.includes(`'${sha.toUpperCase()}'`));
  assert.match(s, /Get-Process -Id 4242/);
  assert.match(s, /Get-FileHash/);
  assert.match(s, /-before-\$ver/);
  assert.match(s, /put the last version back/);
  assert.match(s, /Start-Process -FilePath \(Join-Path \$app 'Bagman\.exe'\)/);
  assert.doesNotMatch(s, /AppData|Roaming/, "the person's data folder isn't touched");
});

test("the release script signs a zip the app accepts, and keeps the private key out of the repo", async () => {
  const { execFileSync } = require("node:child_process");
  const root = join(__dirname, "..");
  const keyDir = mkdtempSync(join(tmpdir(), "bagman-key-"));
  const work = join(mkdtempSync(join(tmpdir(), "bagman-rel-")), "proj", "desktop"); // the script treats desktop/.. as the repo
  // run the script against a copy of the bits it reads, so the real build folder isn't touched
  const fs = require("node:fs");
  fs.mkdirSync(join(work, "scripts"), { recursive: true });
  fs.mkdirSync(join(work, "build"), { recursive: true });
  fs.mkdirSync(join(work, "dist"), { recursive: true });
  fs.copyFileSync(join(root, "scripts", "release.mjs"), join(work, "scripts", "release.mjs"));
  writeFileSync(join(work, "package.json"), JSON.stringify({ version: "0.3.0" }));
  writeFileSync(join(work, "dist", "Bagman-0.3.0-win.zip"), zip);
  assert.throws(() => execFileSync(process.execPath, ["scripts/release.mjs", "keygen", join(work, "keys")], { cwd: work, stdio: "pipe" }), "a key folder inside the project is refused");
  execFileSync(process.execPath, ["scripts/release.mjs", "keygen", keyDir], { cwd: work, stdio: "pipe" });
  execFileSync(process.execPath, ["scripts/release.mjs", "sign", join(keyDir, "bagman-update-key.private.pem")], { cwd: work, stdio: "pipe" });
  const key = u.loadKey(join(work, "build", "update-key.pem"));
  const out = u.readManifest(readFileSync(join(work, "dist", "release", "bagman-update.json")), readFileSync(join(work, "dist", "release", "bagman-update.json.sig"), "utf8"), key);
  assert.equal(out.error, undefined);
  assert.equal(out.manifest.sha256, sha);
  assert.equal(existsSync(join(work, "dist", "release", "Bagman-0.3.0-win.zip")), true);
  assert.throws(() => execFileSync(process.execPath, ["scripts/release.mjs", "keygen", keyDir], { cwd: work, stdio: "pipe" }), "an existing key isn't overwritten");
  // the release workflow hands the key over in an environment variable, never as a file
  fs.rmSync(join(work, "dist", "release"), { recursive: true });
  execFileSync(process.execPath, ["scripts/release.mjs", "sign", "--env"], { cwd: work, stdio: "pipe", env: { ...process.env, BAGMAN_UPDATE_KEY: readFileSync(join(keyDir, "bagman-update-key.private.pem"), "utf8") } });
  const again = u.readManifest(readFileSync(join(work, "dist", "release", "bagman-update.json")), readFileSync(join(work, "dist", "release", "bagman-update.json.sig"), "utf8"), key);
  assert.equal(again.error, undefined);
  assert.throws(() => execFileSync(process.execPath, ["scripts/release.mjs", "sign", "--env"], { cwd: work, stdio: "pipe", env: { ...process.env, BAGMAN_UPDATE_KEY: "" } }), "an empty key is refused");
  // a key mangled by pasting (CRLF, indented lines, line breaks turned to spaces) still signs
  const pem = readFileSync(join(keyDir, "bagman-update-key.private.pem"), "utf8");
  for (const mangled of [pem.replace(/\n/g, "\r\n"), pem.split("\n").map((l) => "    " + l).join("\n"), pem.replace(/\n/g, " ")]) {
    fs.rmSync(join(work, "dist", "release"), { recursive: true });
    execFileSync(process.execPath, ["scripts/release.mjs", "sign", "--env"], { cwd: work, stdio: "pipe", env: { ...process.env, BAGMAN_UPDATE_KEY: mangled } });
  }
  // the early check: right key passes, the public key or another private key fails
  const check = (v) => execFileSync(process.execPath, ["scripts/release.mjs", "check", "--env"], { cwd: work, stdio: "pipe", env: { ...process.env, BAGMAN_UPDATE_KEY: v } }).toString();
  assert.match(check(pem), /matches/);
  const pubText = readFileSync(join(work, "build", "update-key.pem"), "utf8");
  assert.throws(() => check(pubText.split("\n")[1]), /holds the public key/);
  assert.throws(() => check(other.export({ type: "pkcs8", format: "pem" })), /not the one that matches/);
  // and a wrong paste says what's wrong without printing the secret
  const why = (v) => {
    try {
      execFileSync(process.execPath, ["scripts/release.mjs", "sign", "--env"], { cwd: work, stdio: "pipe", env: { ...process.env, BAGMAN_UPDATE_KEY: v } });
    } catch (e) {
      return String(e.stderr);
    }
    assert.fail("signed with a bad key");
  };
  assert.match(why(" "), /isn't a key: 0 characters/);
  assert.match(why(readFileSync(join(work, "build", "update-key.pem"), "utf8")), /holds a PUBLIC KEY, not the private key/);
  assert.match(why(pem.slice(0, 60)), /cut off/);
  assert.doesNotMatch(why(pem.slice(0, 60)), new RegExp(pem.split("\n")[1].slice(0, 20).replace(/[+/]/g, "\\$&")));
});

test("the next automatic check counts from the last check, not from when Bagman started", () => {
  const now = Date.parse("2026-12-13T23:20:00Z");
  assert.equal(u.nextCheckDelay(null, now), u.SOON);
  assert.equal(u.nextCheckDelay("not a date", now), u.SOON);
  assert.equal(u.nextCheckDelay("2026-12-14T01:00:00Z", now), u.SOON); // a clock set back
  assert.equal(u.nextCheckDelay("2026-12-13T22:20:00Z", now), 11 * 3600e3);
  assert.equal(u.nextCheckDelay("2026-12-13T11:19:00Z", now), u.SOON); // overdue: soon, not another 12 hours
  // Restarting an hour after a check used to push the next one 12 hours out from the restart.
  assert.ok(u.nextCheckDelay("2026-12-13T22:20:00Z", now) < u.EVERY);
});

test("only Bagman's own pages and start pages may ask about updates", () => {
  const origin = "http://127.0.0.1:54400";
  assert.equal(u.fromApp(`${origin}/settings?group=improve`, origin), true);
  assert.equal(u.fromApp("file:///C:/Users/x/Bagman/resources/app/ui/start.html", null), true);
  assert.equal(u.fromApp("http://127.0.0.1:54401/settings", origin), false);
  assert.equal(u.fromApp("https://cdn.example.com/link.html", origin), false);
  assert.equal(u.fromApp("file:///C:/Users/x/Downloads/evil.html", origin), false);
  assert.equal(u.fromApp(`${origin}/settings`, null), false); // before the app is up, nothing but start pages
  assert.equal(u.fromApp(undefined, origin), false);
});

test("every channel the window's bridge uses has a handler, and update channels check who asks", () => {
  const { readFileSync } = require("node:fs");
  const preload = readFileSync(join(__dirname, "..", "ui", "preload.cjs"), "utf8");
  const main = readFileSync(join(__dirname, "..", "main.cjs"), "utf8");
  const used = [...preload.matchAll(/invoke\("([^"]+)"/g)].map((m) => m[1]);
  assert.ok(used.includes("desktop:update-check"), "the page can ask for an update check");
  for (const ch of used) {
    const at = main.indexOf(`ipcMain.handle("${ch}"`);
    assert.ok(at >= 0, `${ch} has a handler`);
    const body = main.slice(at, at + 400);
    assert.match(body, /fromBagman\(e\)|fromStartPage\(e\)/, `${ch} checks the sender`);
  }
});

test("the installer logs that it started before it waits, and curly quotes in a path are escaped too", () => {
  const s = u.applyScript({ appDir: "C:\\Users\\Mom\u2019s PC\\Bagman", zip: "C:\\x\\z.zip", sha256: sha, version: "0.3.2", pid: 4242, logFile: "C:\\x\\update.log", marker: "C:\\x\\started-0.3.0.ok" });
  assert.ok(s.includes("'C:\\Users\\Mom\u2019\u2019s PC\\Bagman'"), "a curly apostrophe is doubled like a straight one");
  assert.ok(s.indexOf('Say "started $ver') < s.indexOf("Get-Process -Id 4242"), "the started line comes before the wait");
  assert.match(s, /Say "swapped the folders"/);
  assert.match(s, /Say "opening Bagman"/);
});

test("the installer is started by a scheduled task so it outlives Bagman, with a direct start as the fallback", () => {
  const s = u.launchScript({ applyFile: "C:\\Users\\O'Neil\\AppData\\Roaming\\Bagman\\updates\\apply-0.3.2.ps1", hiddenFile: "C:\\Users\\O'Neil\\AppData\\Roaming\\Bagman\\updates\\launch-update.vbs" });
  assert.ok(s.includes("$hidden = 'C:\\Users\\O''Neil\\AppData\\Roaming\\Bagman\\updates\\launch-update.vbs'"));
  assert.match(s, /Register-ScheduledTask -TaskName \$task -Action \$a -Settings \$s -Force/);
  assert.match(s, /Start-ScheduledTask -TaskName \$task/);
  assert.match(s, /\$task = "Bagman update \(\$env:USERNAME\)"/, "one task per Windows user");
  assert.doesNotMatch(s, /-RunLevel Highest|-User |SYSTEM/, "runs as the person, never elevated");
  assert.match(u.cleanupScript(), /Unregister-ScheduledTask -TaskName "Bagman update \(\$env:USERNAME\)" -Confirm:\$false/);
  assert.throws(() => u.launchScript({ applyFile: "C:\\x.ps1" }), /hidden start file/);
});

// Dec 31, 2026: an update showed a terminal window (Windows Terminal as the default), it stayed after Bagman
// restarted, printed Electron's warnings, and closing it closed Bagman. PowerShell's -WindowStyle Hidden only hides a
// console after it opens; Electron joins the console of whatever starts it.
test("an update makes no window: the task and the fallback start wscript (no console), which starts PowerShell hidden", () => {
  const s = u.launchScript({ applyFile: "C:\\A\\apply.ps1", hiddenFile: "C:\\A\\launch-update.vbs" });
  assert.match(s, /New-ScheduledTaskAction -Execute 'wscript\.exe' -Argument \$arg/);
  assert.match(s, /catch \{[\s\S]*Start-Process -FilePath 'wscript\.exe' -ArgumentList \$arg/);
  assert.doesNotMatch(s, /-Execute 'powershell\.exe'|Start-Process -FilePath 'powershell\.exe'/, "PowerShell is never the task's own program");
  const v = u.hiddenScript({ applyFile: "C:\\Users\\José\\Bagman\\updates\\apply-0.5.6.ps1" });
  assert.match(v, /^CreateObject\("WScript\.Shell"\)\.Run "powershell\.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File ""C:\\Users\\José\\Bagman\\updates\\apply-0\.5\.6\.ps1""", 0, False\r\n$/, "window style 0, not waited for");
});

test("Bagman reopened by an update is tied to no console, and the unpacking draws no progress bar", () => {
  const s = u.applyScript({ appDir: "C:\\Apps\\Bagman", zip: "C:\\x\\z.zip", sha256: sha, version: "0.5.6", pid: 4242, logFile: "C:\\x\\update.log", marker: "C:\\x\\started-0.5.6.ok" });
  assert.match(s, /^\$ErrorActionPreference = 'Stop'; \$ProgressPreference = 'SilentlyContinue'/);
  const set = s.indexOf("$env:ELECTRON_NO_ATTACH_CONSOLE = '1'");
  assert.ok(set > 0, "set for every open of Bagman");
  const opens = [...s.matchAll(/Start-Process -FilePath \(Join-Path \$app 'Bagman\.exe'\)/g)].map((m) => m.index);
  assert.equal(opens.length, 2, "the open and the roll-back's open");
  assert.ok(opens.every((i) => i > set), "both after it, the roll-back included");
});

test("Bagman waits for the installer's started line, and only past where the log was", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bagman-upd-"));
  const log = join(dir, "update.log");
  writeFileSync(log, "old line: started 0.3.2\n");
  const from = readFileSync(log).length;
  assert.equal(await u.waitForLine(log, from, "started 0.3.2", 300, 50), false, "an old line doesn't count");
  setTimeout(() => writeFileSync(log, "old line: started 0.3.2\n2026-12-13 started 0.3.2 (installer pid 9)\n"), 100);
  assert.equal(await u.waitForLine(log, from, "started 0.3.2", 3000, 50), true);
  assert.equal(await u.waitForLine(join(dir, "missing.log"), 0, "x", 200, 50), false);
});

test("after a restart, Bagman says whether the version changed and, if not, why", () => {
  const pending = { version: "0.3.2", from: "0.3.1" };
  assert.deepEqual(u.outcome({ pending, current: "0.3.2" }), { ok: true, version: "0.3.2", from: "0.3.1" });
  const failed = "t1 started 0.3.2 (installer pid 9)\nt2 update to 0.3.2 failed: zip changed since it was checked\nt3 opening Bagman\n";
  assert.equal(u.outcome({ pending, current: "0.3.1", logText: failed }).reason, "zip changed since it was checked");
  assert.equal(u.outcome({ pending, current: "0.3.1", logText: "t1 started 0.3.2 (installer pid 9)\n" }).reason, "the installer stopped partway, so the old version was kept");
  assert.equal(u.outcome({ pending, current: "0.3.1", logText: "" }).reason, "the installer never ran");
  assert.equal(u.outcome({ pending: null, current: "0.3.1" }), null);
});

test("a copy with its own data folder reopens on that folder after updating; a normal copy sets nothing", () => {
  const sha = "a".repeat(64);
  const base = { appDir: "C:\\Test\\Bagman-desktop", zip: "C:\\x\\z.zip", sha256: sha, version: "0.3.4", pid: 4242, logFile: "C:\\x\\update.log", marker: "C:\\x\\started-0.3.4.ok" };
  const own = u.applyScript({ ...base, dataDir: "C:\\Test\\Mom\u2019s data" });
  const set = own.indexOf("$env:BAGMAN_DESKTOP_DATA = 'C:\\Test\\Mom\u2019\u2019s data'");
  assert.ok(set > 0, "the data folder is set, quoted for PowerShell");
  assert.ok(set < own.indexOf("Start-Process -FilePath (Join-Path $app 'Bagman.exe')"), "before Bagman reopens");
  assert.doesNotMatch(u.applyScript(base), /BAGMAN_DESKTOP_DATA/);
  assert.doesNotMatch(u.applyScript({ ...base, dataDir: null }), /BAGMAN_DESKTOP_DATA/);
});

test("after the swap, the installer waits for the new version's started marker and puts the last version back without it", () => {
  const marker = "C:\\Users\\O'Neil\\AppData\\Roaming\\Bagman\\updates\\started-0.6.0.ok";
  const s = u.applyScript({ appDir: "C:\\Apps\\Bagman", zip: "C:\\x\\z.zip", sha256: sha, version: "0.6.0", pid: 4242, logFile: "C:\\x\\update.log", marker });
  assert.ok(s.includes("$ok = 'C:\\Users\\O''Neil\\AppData\\Roaming\\Bagman\\updates\\started-0.6.0.ok'"), "the marker's path, quoted");
  const clear = s.indexOf("Remove-Item -LiteralPath $ok");
  const open = s.indexOf("Start-Process -FilePath (Join-Path $app 'Bagman.exe')");
  const waits = s.indexOf("Test-Path -LiteralPath $ok");
  assert.ok(clear > 0 && clear < open && open < waits, "an old marker goes before the new version opens, then the wait");
  assert.match(s, /\$updated = \$true/);
  assert.ok(s.indexOf("$updated = $true") > s.indexOf("Rename-Soon $new $leaf"), "only once both folders are swapped");
  assert.match(s, /if \(\$updated\) \{\s+\$up = \$false\s+for \(\$i = 0; \$i -lt 180 -and -not \$up; \$i\+\+\) \{ Start-Sleep 1; \$up = Test-Path -LiteralPath \$ok \}/);
  const back = s.slice(waits);
  assert.match(back, /Say "update to \$ver failed: the new version didn't start within 180 seconds/, "said the way outcome() reads it");
  // Only the new version's processes, matched in 8.3 short form on both sides (a short app path from %TEMP% and a long
  // process path must still match; 0.5.2's first Windows run caught the long-vs-short mismatch), with the plain
  // long-form match as the fallback.
  assert.match(back, /\$appShort = \$fso\.GetFolder\(\$app\)\.ShortPath/, "the app's folder in short form");
  assert.match(back, /\$fso\.GetFile\(\$p\)\.ShortPath\.StartsWith\("\$appShort\\", \[StringComparison\]::OrdinalIgnoreCase\)/, "each process's path in short form, under the app's folder only");
  assert.match(back, /catch \{ \$p\.StartsWith\("\$app\\", \[StringComparison\]::OrdinalIgnoreCase\) \} \} \} \| Stop-Process -Force/, "the plain match as the fallback");
  // The cleanup of older copies keeps this update's copy by name, not by full path (a short and a long form of one
  // path differ as text, and the first Windows run deleted the copy it had just kept).
  assert.match(s, /Where-Object \{ \$_\.Name -ne \(Split-Path -Leaf \$old\) \}/);
  assert.match(back, /Rename-Item -LiteralPath \$app -NewName \(Split-Path -Leaf \$bad\)[\s\S]*Rename-Soon \$old \$leaf[\s\S]*Start-Process -FilePath \(Join-Path \$app 'Bagman\.exe'\)/, "kept aside, the last version back, opened");
  assert.equal(u.outcome({ pending: { version: "0.6.0", from: "0.5.1" }, current: "0.5.1", logText: "t started 0.6.0\nt update to 0.6.0 failed: the new version didn't start within 180 seconds, so the last version was put back\n" }).reason, "the new version didn't start within 180 seconds, so the last version was put back");
  assert.throws(() => u.applyScript({ appDir: "C:\\A", zip: "z", sha256: sha, version: "0.6.0", pid: 1, logFile: "l" }), /marker/);
  // The marker the app leaves is the one the installer waits for.
  const dir = mkdtempSync(join(tmpdir(), "bagman-mark-"));
  u.markStarted(dir, "0.6.0");
  assert.ok(existsSync(u.markerFile(dir, "0.6.0")));
  assert.equal(u.markerFile(dir, "0.6.0"), join(dir, "updates", "started-0.6.0.ok"));
  const main = readFileSync(join(__dirname, "..", "main.cjs"), "utf8");
  assert.match(main, /marker: updater\.markerFile\(dataDir, v\)/, "the app tells the installer where to look");
  assert.match(main, /updater\.markStarted\(dataDir, app\.getVersion\(\)\)/, "and leaves it once it's running");
  const ready = main.slice(main.indexOf("app.whenReady()"));
  assert.ok(ready.indexOf("updater.markStarted(") > 0 && ready.indexOf("updater.markStarted(") < ready.indexOf("await start()"), "as soon as it's open, before the database and its migrations, which can outlast the wait");
});

test("a locked folder never leaves the app's path empty or Bagman closed: every rename retries, and whatever is there opens", () => {
  const s = u.applyScript({ appDir: "C:\\Apps\\Bagman", zip: "C:\\x\\z.zip", sha256: sha, version: "0.6.0", pid: 4242, logFile: "C:\\x\\update.log", marker: "C:\\x\\started-0.6.0.ok" });
  // One retry loop, 20 tries a second apart, the last failure passed on.
  assert.match(s, /function Rename-Soon\(\$from, \$name\) \{ for \(\$i = 0; \$i -lt 20; \$i\+\+\) \{ try \{ Rename-Item -LiteralPath \$from -NewName \$name; return \} catch \{ if \(\$i -eq 19\) \{ throw \}; Start-Sleep 1 \} \} \}/);
  assert.ok(s.indexOf("function Rename-Soon") < s.indexOf("Rename-Soon $app"), "defined before it's used");
  // Every rename but the new version's own (which has its loop, closing the new version between tries) goes through it.
  const bare = [...s.matchAll(/Rename-Item -LiteralPath (\$\w+)/g)].map((m) => m[1]);
  assert.deepEqual(bare, ["$from", "$app"], "no single-try renames left");
  assert.match(s, /Rename-Soon \$app \(Split-Path -Leaf \$old\)\s+\$swapped = \$true\s+Rename-Soon \$new \$leaf/);

  // A failed install: the last version goes back with retries; if it can't, the new one goes in so one copy is there.
  const failed = s.slice(s.indexOf("} catch {\n  Say \"update to $ver failed: $_\""), s.indexOf('Say "opening Bagman"'));
  assert.match(failed, /try \{ Rename-Soon \$old \$leaf; Say 'put the last version back' \} catch \{[^\n]*Rename-Soon \$new \$leaf/);
  assert.ok(failed.indexOf("Rename-Soon $new $leaf") < failed.indexOf("Remove-Item -LiteralPath $new"), "the new folder is removed only if it wasn't used");

  // No started marker: the last version back with retries, else the new folder back; then whatever is there opens,
  // even when the first move (the new version's folder aside) never worked.
  const back = s.slice(s.indexOf("$bad = Join-Path"));
  assert.match(back, /try \{ Rename-Soon \$old \$leaf; Say 'put the last version back' \} catch \{ [^\n]*Rename-Soon \$bad \$leaf; Say 'kept the new version instead' \}/);
  const outer = back.indexOf(`} catch { Say "couldn't put the last version back: $_" }\n`);
  assert.ok(outer > 0, "one catch around the whole put-back");
  assert.match(back.slice(outer), /^\} catch \{[^\n]*\}\n(\s*#[^\n]*\n)?\s*try \{ Start-Process -FilePath \(Join-Path \$app 'Bagman\.exe'\) \} catch/, "the relaunch is after it, so it runs whatever failed");
});
