// Windows only, run by the GitHub workflows on a Windows runner: starts a built Bagman the way a person would, in a
// fresh data folder of its own, and checks what has broken on real computers before.
//   1. A fresh install starts: its own database, every migration, PostgREST (the DLL that went missing once), the app.
//   2. A fresh person lands on the setup assistant.
//   3. A second copy opened while the first runs quits by itself, and the first keeps going.
//   4. Quitting stops Postgres cleanly, and the next start needs no crash recovery.
// Usage: node test/windows/start-up.mjs <folder with Bagman.exe>
import { spawn, execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const appDir = resolve(process.argv[2] ?? "");
// BAGMAN_TRY_ELECTRON (an Electron binary) runs the same checks on the unpackaged app elsewhere, to try this script out.
const tryOut = process.env.BAGMAN_TRY_ELECTRON;
const exe = tryOut || join(appDir, "Bagman.exe");
const args = tryOut ? [appDir, "--no-sandbox"] : [];
if (process.platform !== "win32" && !tryOut) throw new Error("This check runs on Windows.");
if (!existsSync(exe)) throw new Error(`No Bagman.exe in ${appDir}`);

const data = mkdtempSync(join(tmpdir(), "bagman-start-"));
if (tryOut) chmodSync(data, 0o777); // Postgres runs as its own user when tried out as root
const logFile = join(data, "logs", "bagman.log");
const readLog = () => (existsSync(logFile) ? readFileSync(logFile, "utf8") : "");
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const say = (s) => console.log(`[start-up] ${s}`);
const fail = (why) => {
  console.log("---- bagman.log ----\n" + readLog().slice(-20000));
  throw new Error(why);
};

function launch(env = {}) {
  const p = spawn(exe, args, { env: { ...process.env, BAGMAN_DESKTOP_DATA: data, ...env }, stdio: "ignore" });
  p.done = new Promise((r) => p.once("exit", (code) => r(code)));
  return p;
}
// Waits for a line in the log written after `from` (a length of the log), failing early on a start error.
async function waitFor(re, from, ms, what) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    const part = readLog().slice(from);
    const m = part.match(re);
    if (m) return m;
    if (/\[desktop\] start failed/.test(part)) fail(`Bagman didn't start: ${part.match(/\[desktop\] start failed: ([^\n]*)/)[1]}`);
    await wait(500);
  }
  fail(`Timed out waiting for ${what}`);
}
async function exited(p, ms, what) {
  const code = await Promise.race([p.done, wait(ms).then(() => "still running")]);
  if (code === "still running") fail(`${what} was still running after ${ms / 1000} s`);
  return code;
}
const postgresLeft = () => {
  if (process.platform !== "win32") return 0;
  try {
    return execFileSync("tasklist", ["/FI", "IMAGENAME eq postgres.exe", "/FO", "CSV", "/NH"], { encoding: "utf8" }).split("\n").filter((l) => l.includes("postgres.exe")).length;
  } catch {
    return 0;
  }
};

// 1 and 2: a fresh start, with the smoke run that opens a few pages, records where each landed, then quits.
say(`fresh data folder ${data}`);
const shots = join(data, "shots-1");
mkdirSync(shots); // the smoke run writes into it
mkdirSync(join(data, "shots-2"));
const first = launch({ BAGMAN_DESKTOP_SHOTS: shots });
const [, url] = await waitFor(/\[desktop\] running in embedded mode at (\S+)/, 0, 4 * 60000, "the first start");
say(`running at ${url}`);
const login = await fetch(`${url}/login`, { redirect: "manual" }).catch((e) => fail(`Bagman's page didn't answer: ${e.message}`));
if (login.status >= 500) fail(`Bagman's sign-in page answered ${login.status}`);

// 3: a second copy, with the first still running.
const before = readLog().length;
const second = launch();
const code = await exited(second, 30000, "The second copy");
if (code !== 0) fail(`The second copy quit with code ${code}, expected 0`);
if (/\[desktop\] running in/.test(readLog().slice(before))) fail("The second copy started its own Bagman");
if (first.exitCode !== null) fail("The first copy closed when the second opened");
const still = await fetch(`${url}/login`, { redirect: "manual" }).catch(() => null);
if (!still || still.status >= 500) fail("The first copy stopped answering after the second opened");
say("a second copy quit by itself; the first kept running");

// The smoke run quits by itself once it has its pages.
await exited(first, 4 * 60000, "The first copy");
const home = readFileSync(join(shots, "home.url"), "utf8").trim();
if (!/\/welcome(\?|$)/.test(new URL(home).pathname + new URL(home).search)) fail(`A fresh person landed on ${new URL(home).pathname}, not the setup assistant`);
if (!existsSync(join(shots, "tray.txt"))) fail("The smoke run didn't get as far as the tray");
say("a fresh person lands on the setup assistant");

// 4: the quit stopped Postgres cleanly, and the next start doesn't recover from a crash.
const firstRun = readLog();
if (/stopping it the hard way/.test(firstRun)) fail("Quitting had to stop Postgres the hard way");
await wait(3000);
if (postgresLeft()) fail(`${postgresLeft()} Postgres process(es) were still running after Bagman quit`);
const from = firstRun.length;
const again = launch({ BAGMAN_DESKTOP_SHOTS: join(data, "shots-2") });
await waitFor(/\[desktop\] running in embedded mode at /, from, 4 * 60000, "the second start");
await exited(again, 4 * 60000, "The second start");
const secondRun = readLog().slice(from);
if (/not properly shut down|automatic recovery in progress|was interrupted/i.test(secondRun)) fail("The next start found Postgres hadn't been shut down cleanly");
if (!/database system was shut down at/.test(secondRun)) fail("The next start didn't say Postgres had been shut down cleanly");
if (/stopping it the hard way/.test(secondRun)) fail("The second quit had to stop Postgres the hard way");
say("quit stops Postgres cleanly; the next start needed no recovery");

// 5: run as an administrator (BAGMAN_EXPECT=admin) Bagman starts Postgres through pg_ctl, which drops those rights;
// as a normal user (BAGMAN_EXPECT=normal) it starts Postgres directly, as before.
const how = /starting Postgres through pg_ctl, which drops those rights/;
if (process.env.BAGMAN_EXPECT === "admin" && !how.test(readLog())) fail("Run as an administrator, Bagman didn't start Postgres through pg_ctl");
if (process.env.BAGMAN_EXPECT === "normal" && how.test(readLog())) fail("Run as a normal user, Bagman took the administrator's way");
if (process.env.BAGMAN_EXPECT) say(`run as ${process.env.BAGMAN_EXPECT === "admin" ? "an administrator" : "a normal user"}, Postgres started the right way`);
say("all checks passed");
