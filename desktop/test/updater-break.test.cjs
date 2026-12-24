// Breaking the update on purpose (lib/updater.cjs, the Node side): a download cut off, a disk that fills up while the
// zip comes in, a zip on disk that no longer matches, and what Bagman says after each kind of failed install.
// No network: a made-up fetch stands in for GitHub.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { createHash } = require("node:crypto");
const { Writable } = require("node:stream");
const { tmpdir } = require("node:os");
const { join } = require("node:path");

// createWriteStream that can be told the disk is full after `fullAfter` bytes, the way Windows says ENOSPC.
const realCreate = fs.createWriteStream;
let fullAfter = null;
fs.createWriteStream = (path, opts) => {
  if (fullAfter === null) return realCreate(path, opts);
  let written = 0;
  fs.writeFileSync(path, "");
  return new Writable({
    highWaterMark: 1024,
    write(chunk, _enc, cb) {
      written += chunk.length;
      if (written > fullAfter) return setImmediate(() => cb(Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" })));
      fs.appendFileSync(path, chunk);
      setImmediate(cb);
    },
  });
};
delete require.cache[require.resolve("../lib/updater.cjs")];
const u = require("../lib/updater.cjs");

const zip = Buffer.alloc(1_300_000);
for (let i = 0; i < zip.length; i++) zip[i] = (i * 31) & 0xff;
const manifest = { app: "bagman-desktop", version: "0.5.2", file: "Bagman-0.5.2-win.zip", size: zip.length, sha256: createHash("sha256").update(zip).digest("hex") };
const dir = () => fs.mkdtempSync(join(tmpdir(), "bagman-updbreak-"));

// A response from "GitHub" whose body comes in 64 KB pieces; cut(n) ends the connection after n pieces.
function fetchOf(body, { cut = null } = {}) {
  return async (url) => ({
    ok: true,
    status: 200,
    url,
    body: (async function* () {
      for (let i = 0, n = 0; i < body.length; i += 65536, n++) {
        if (cut !== null && n >= cut) throw Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
        yield body.subarray(i, i + 65536);
      }
    })(),
  });
}
const within = (p, ms, what) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(`${what} never finished`)), ms).unref())]);

test("a download cut off partway leaves no half-downloaded file behind, and the next try starts over", async () => {
  const d = dir();
  await assert.rejects(u.download(manifest, { repo: "me/bagman", dir: d, fetchImpl: fetchOf(zip, { cut: 5 }) }), /ECONNRESET/);
  assert.deepEqual(fs.readdirSync(d), [], "no Bagman-0.5.2-win.zip.part of 320 KB left in the data folder");
  const path = await u.download(manifest, { repo: "me/bagman", dir: d, fetchImpl: fetchOf(zip) });
  assert.equal(await u.hashFile(path), manifest.sha256);
});

test("a disk that fills up during the download is said, not a crash or a check that never ends", async () => {
  const d = dir();
  const uncaught = [];
  const onUncaught = (e) => uncaught.push(e);
  process.on("uncaughtException", onUncaught);
  fullAfter = 200_000;
  try {
    await assert.rejects(within(u.download(manifest, { repo: "me/bagman", dir: d, fetchImpl: fetchOf(zip) }), 5000, "the download"), (e) => e.code === "ENOSPC");
  } finally {
    fullAfter = null;
    await new Promise((r) => setTimeout(r, 50));
    process.off("uncaughtException", onUncaught);
  }
  assert.deepEqual(uncaught, [], "no error left unhandled (in Electron's main process that's a crash dialog)");
  assert.deepEqual(fs.readdirSync(d), [], "and no partial file kept");
});

test("a zip already there that was changed or cut short is fetched again, not used", async () => {
  const d = dir();
  const dest = join(d, manifest.file);
  const bad = Buffer.from(zip);
  bad[1000] ^= 0xff; // same size, different bytes
  fs.writeFileSync(dest, bad);
  assert.equal(await u.download(manifest, { repo: "me/bagman", dir: d, fetchImpl: fetchOf(zip) }), dest);
  assert.equal(await u.hashFile(dest), manifest.sha256);
  fs.writeFileSync(dest, zip.subarray(0, 1000)); // cut short
  await u.download(manifest, { repo: "me/bagman", dir: d, fetchImpl: fetchOf(zip) });
  assert.equal(await u.hashFile(dest), manifest.sha256);
});

test("after a failed install, the reason given is this try's, with each kind of failure in plain words", () => {
  const pending = { version: "0.5.2", from: "0.4.9" };
  const reason = (logText) => u.outcome({ pending, current: "0.4.9", logText }).reason;
  const at = (n) => `2026-12-2${n}T10:00:00.0000000-05:00`;
  // Each failure line the installer writes, and what's said.
  for (const [line, said] of [
    ["update to 0.5.2 failed: zip changed since it was checked", "zip changed since it was checked"],
    ["update to 0.5.2 failed: no Bagman.exe in the update", "no Bagman.exe in the update"],
    ["update to 0.5.2 failed: Bagman did not close", "Bagman did not close"],
    ["update to 0.5.2 failed: the new version didn't start within 180 seconds, so the last version was put back", "the new version didn't start within 180 seconds, so the last version was put back"],
    // PowerShell's own messages end with a full stop; Bagman adds one when it says the reason (main.cjs).
    ["update to 0.5.2 failed: Cannot find path 'C:\\Users\\me\\AppData\\Roaming\\Bagman\\updates\\Bagman-0.5.2-win.zip' because it does not exist.",
      "Cannot find path 'C:\\Users\\me\\AppData\\Roaming\\Bagman\\updates\\Bagman-0.5.2-win.zip' because it does not exist"],
  ]) assert.equal(reason(`${at(1)} started 0.5.2 (installer pid 7)\n${at(1)} ${line}\n${at(1)} opening Bagman\n`), said);
  // An empty reason would break the note ("…didn't install. undefined"), and main.cjs upper-cases its first letter.
  assert.ok(reason(`${at(1)} started 0.5.2 (installer pid 7)\n${at(1)} update to 0.5.2 failed: \n`).length > 0);

  // The first try failed; the second started and was cut off (the PC lost power). The reason is the second's.
  const twoTries = `${at(1)} started 0.5.2 (installer pid 7)\n${at(1)} update to 0.5.2 failed: zip changed since it was checked\n${at(1)} opening Bagman\n${at(2)} started 0.5.2 (installer pid 8)\n${at(2)} Bagman closed\n`;
  assert.equal(reason(twoTries), "the installer stopped partway, so the old version was kept");
  // A try at 0.5.20 isn't a try at 0.5.2.
  assert.equal(reason(`${at(1)} started 0.5.20 (installer pid 7)\n`), "the installer never ran");
});

test("the started marker: one per version, made even when the updates folder is gone", () => {
  const d = dir();
  u.markStarted(d, "0.5.2");
  assert.ok(fs.existsSync(u.markerFile(d, "0.5.2")));
  assert.equal(fs.existsSync(u.markerFile(d, "0.5.1")), false, "an older version's marker isn't this one's");
  fs.rmSync(join(d, "updates"), { recursive: true });
  u.markStarted(d, "0.5.2");
  assert.ok(fs.existsSync(u.markerFile(d, "0.5.2")));
  // The script deletes the marker before it opens the new version, so one left from an earlier try doesn't count.
  const s = u.applyScript({ appDir: "C:\\B\\Bagman", zip: "C:\\z.zip", sha256: "a".repeat(64), version: "0.5.2", pid: 1, logFile: "C:\\l.log", marker: u.markerFile("C:\\data", "0.5.2") });
  assert.ok(s.indexOf("Remove-Item -LiteralPath $ok") < s.indexOf("Start-Process -FilePath (Join-Path $app 'Bagman.exe')"));
});

test("the owner's jump from 0.4.9: what 0.4.9 left in settings.json reads as an update that worked once 0.5.2 is running", () => {
  const { loadSettings, saveSettings } = require("../lib/config.cjs");
  const d = dir();
  // As 0.4.9's applyUpdate saves it just before it closes (its settings had no startAtLogin default yet).
  fs.writeFileSync(join(d, "settings.json"), JSON.stringify({ mode: "embedded", syncHours: 4, startAtLogin: false, notified: {}, lastTick: "2026-12-23T20:00:00.000Z", lastBackup: "2026-12-24T02:00:00.000Z",
    updates: true, lastUpdateCheck: "2026-12-24T01:00:00.000Z", pendingUpdate: { version: "0.5.2", from: "0.4.9", at: "2026-12-24T02:01:00.000Z" } }, null, 2));
  const s = loadSettings(d);
  assert.deepEqual(s.pendingUpdate, { version: "0.5.2", from: "0.4.9", at: "2026-12-24T02:01:00.000Z" });
  // 0.4.9's installer has no started marker to wait for: its log ends at "opening Bagman".
  const log049 = "2026-12-24T02:01:05 started 0.5.2 (installer pid 4242)\n2026-12-24T02:01:09 Bagman closed\n2026-12-24T02:01:30 updated to 0.5.2; the last version is in C:\\Bagman-before-0.5.2\n2026-12-24T02:01:30 swapped the folders\n2026-12-24T02:01:31 opening Bagman\n";
  assert.deepEqual(u.outcome({ pending: s.pendingUpdate, current: "0.5.2", logText: log049 }), { ok: true, version: "0.5.2", from: "0.4.9" });
  // Still pending after a start that didn't finish (main.cjs keeps it until finishUpdate), and saved again unchanged.
  saveSettings(d, s);
  assert.deepEqual(loadSettings(d).pendingUpdate, s.pendingUpdate);
});
