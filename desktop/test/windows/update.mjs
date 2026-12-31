// Windows only, run by the release workflow once a release is published: the release before it updates itself to the
// new one the way a person's copy does, and the new version is then the one running.
//   Start the previous release in a fresh data folder, press Check for updates and Restart to update through the same
//   bridge the Improve Bagman page uses (over Chromium's debugging port), then wait for the new version to start.
// Usage: node test/windows/update.mjs <folder with the previous release's Bagman.exe> <new version>
import { spawn, execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const appDir = resolve(process.argv[2] ?? "");
const want = process.argv[3];
const exe = join(appDir, "Bagman.exe");
if (process.platform !== "win32") throw new Error("This check runs on Windows.");
if (!existsSync(exe) || !/^\d+\.\d+\.\d+$/.test(want ?? "")) throw new Error("Usage: update.mjs <folder with Bagman.exe> <new version>");
const versionHere = () => JSON.parse(readFileSync(join(appDir, "resources", "app", "package.json"), "utf8")).version;
const from = versionHere();
const newer2 = (a, b) => { const x = a.split(".").map(Number), y = b.split(".").map(Number); for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i]; return false; };
if (from === want) throw new Error(`The folder already holds ${want}`);

const data = mkdtempSync(join(tmpdir(), "bagman-update-"));
const logFile = join(data, "logs", "bagman.log");
const readLog = () => (existsSync(logFile) ? readFileSync(logFile, "utf8") : "");
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const say = (s) => console.log(`[update] ${s}`);
const fail = (why) => {
  console.log("---- bagman.log ----\n" + readLog().slice(-20000));
  const upd = join(data, "logs", "update.log");
  if (existsSync(upd)) console.log("---- update.log ----\n" + readFileSync(upd, "utf8").slice(-8000));
  throw new Error(why);
};
async function waitFor(re, ms, what, after = 0) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    const m = readLog().slice(after).match(re);
    if (m) return m;
    await wait(1000);
  }
  fail(`Timed out waiting for ${what}`);
}

// Chromium's debugging port, for this test copy only: it runs the page's own bridge calls, nothing more.
const PORT = 9339;
async function inPage(expression) {
  const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
  const page = list.find((t) => t.type === "page" && /^http:\/\/(127\.0\.0\.1|localhost):\d+\//.test(t.url));
  if (!page) fail(`No Bagman page to press the buttons on (${list.map((t) => t.url).join(", ")})`);
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = () => j(new Error("debugging port refused")); });
  const answer = new Promise((r) => { ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.id === 1) r(d.result); }; });
  ws.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression, awaitPromise: true, returnByValue: true } }));
  const r = await Promise.race([answer, wait(120000).then(() => null)]);
  ws.close();
  if (r?.exceptionDetails) fail(`The page said: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`);
  return r?.result?.value;
}

say(`starting ${from} in ${data}`);
const old = spawn(exe, [`--remote-debugging-port=${PORT}`], { env: { ...process.env, BAGMAN_DESKTOP_DATA: data }, stdio: "ignore" });
await waitFor(/\[desktop\] running in embedded mode at /, 4 * 60000, `${from} to start`);
await wait(5000); // the window finishes signing in

let s = await inPage("window.bagmanDesktop.updates.check()");
const until = Date.now() + 10 * 60000;
while (s?.ready !== want && Date.now() < until) {
  if (s?.ready && s.ready !== want) fail(`${from} found ${s.ready}, not ${want}`);
  await wait(5000);
  s = await inPage("window.bagmanDesktop.updates.status()");
}
if (s?.ready !== want) fail(`${from} never got ${want} ready (last status ${JSON.stringify(s)})`);
say(`${from} downloaded and checked ${want}; pressing Restart to update`);
const mark = readLog().length;
inPage("window.bagmanDesktop.updates.restart()").catch(() => {}); // the app closes under it
await Promise.race([new Promise((r) => old.once("exit", r)), wait(3 * 60000)]);
if (old.exitCode === null) fail(`${from} didn't close to update`);

await waitFor(new RegExp(`\\[update\\] now on ${want.replace(/\./g, "\\.")} \\(was ${from.replace(/\./g, "\\.")}\\)`), 6 * 60000, `${want} to start after the update`, mark);
await waitFor(/\[desktop\] running in embedded mode at /, 4 * 60000, `${want} to finish starting`, readLog().indexOf("[update] now on", mark));
if (versionHere() !== want) fail(`The app folder holds ${versionHere()}, not ${want}`);
const after = readLog().slice(mark);
if (/not properly shut down|automatic recovery in progress/i.test(after)) fail(`${from} didn't stop Postgres cleanly before updating`);
// Every database update between the two versions ran (0.5.3 to 0.5.5 skips 0.5.4 but must still get its migrations).
if (/the database update failed|no word from the database update/.test(after)) fail(`${want}'s database updates didn't all run after ${from}: ${after.match(/the database update failed[^\n]*|no word from the database update[^\n]*/)[0]}`);
say(`now on ${want} (was ${from}); Postgres came back without recovery`);

// The update script ends once the new version has started; the new version must not be tied to its console. 0.5.5 and
// older opened Bagman into that console (Dec 31, 2026: the window stayed, and closing it closed Bagman); a version from
// 0.5.6 on starts itself again without it when an older script opens it.
const upd = readFileSync(join(data, "logs", "update.log"), "utf8");
const installer = Number([...upd.matchAll(/installer pid (\d+)/g)].pop()?.[1]);
const ps1 = (cmd) => execFileSync("powershell.exe", ["-NoProfile", "-Command", cmd], { encoding: "utf8", windowsHide: true }).trim();
if (installer) {
  for (let i = 0; i < 240 && ps1(`[bool](Get-Process -Id ${installer} -ErrorAction SilentlyContinue)`) === "True"; i++) await wait(1000);
  await wait(8000);
  const hosts = ps1(`@(Get-CimInstance Win32_Process | Where-Object { $_.ParentProcessId -eq ${installer} -and ($_.Name -eq 'conhost.exe' -or $_.Name -eq 'OpenConsole.exe') }).Count`);
  const running = ps1(`@(Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'Bagman.exe' -and $_.CommandLine -notmatch '--type=' }).Count`);
  if (running === "0") fail(`${want} should still be running after the update script ended`);
  if (newer2(want, "0.5.5") && hosts !== "0") fail(`${want} still holds the update script's console (${hosts} console host(s) alive): closing that window would close Bagman`);
  say(`the update script ended; ${want} runs on${hosts === "0" ? " with no console" : ` (tied to its console: ${hosts}, expected before 0.5.6)`}`);
} else fail("the update log should name the installer's process");

// Close the updated copy and its database; the runner is thrown away after this.
for (const image of ["Bagman.exe", "postgres.exe", "postgrest.exe"]) {
  try { execFileSync("taskkill", ["/F", "/T", "/IM", image], { stdio: "ignore" }); } catch {}
}
say("all checks passed");
