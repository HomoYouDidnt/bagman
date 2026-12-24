// The app's own Postgres: a real Postgres server that lives in the app's data folder and runs only while Bagman runs.
const { existsSync, readFileSync } = require("node:fs");
const { join } = require("node:path");
const { execFile, spawn } = require("node:child_process");
const { EventEmitter } = require("node:events");
const { Pool } = require("pg");
const { listBackups } = require("./backup.cjs");

const BOOTSTRAP = readFileSync(join(__dirname, "bootstrap.sql"), "utf8");

// Postgres's own "today" (current_date in home_next, home_active) is this computer's day, the same zone the app's
// tick sends as tz. Left alone it's whatever initdb guessed when the folder was made, or UTC.
function serverFlags(tz = Intl.DateTimeFormat().resolvedOptions().timeZone) {
  const zone = typeof tz === "string" && /^[A-Za-z][A-Za-z0-9_+\-/]{0,63}$/.test(tz) ? tz : "UTC";
  return ["-c", "listen_addresses=127.0.0.1", "-c", "max_connections=50", "-c", `timezone=${zone}`];
}

// Starts Postgres (creating it the first time), then makes sure the Supabase parts Bagman expects are there.
// `launch` is for tests: { pgCtl, runAs } forces the pg_ctl start that an administrator gets.
// backupsDir: where backups are kept. No database but backups there means the db folder went missing: it still
// starts (empty, so the app opens), and says so (missingWithBackups), so the person is offered a restore.
async function startDb({ dir, port, password, authenticatorPassword, onLog = () => {}, launch, backupsDir = null } = {}) {
  const { default: EmbeddedPostgres } = await import("embedded-postgres");
  const postgresFlags = serverFlags();
  const last = [];
  const log = (m) => { last.push(m); if (last.length > 4) last.shift(); onLog(m); };
  const pg = new EmbeddedPostgres({
    databaseDir: dir,
    port,
    user: "postgres",
    password,
    authMethod: "scram-sha-256",
    persistent: true,
    initdbFlags: ["--encoding=UTF8", "--no-locale"],
    // Only this computer can connect, and it listens on no network card.
    postgresFlags,
    onLog: (m) => log(String(m).trimEnd()),
    onError: (m) => log(String(m instanceof Error ? m.message : m).trimEnd()),
  });
  const fresh = !existsSync(join(dir, "PG_VERSION"));
  const backupsFound = fresh && backupsDir ? listBackups(backupsDir).length : 0;
  if (backupsFound) onLog(`no database in ${dir}, but ${backupsFound} backup(s) in ${backupsDir}; starting an empty one, and Restore a backup can bring the data back`);
  if (fresh) await pg.initialise(); // initdb drops admin rights by itself
  if (launch || (process.platform === "win32" && (await isElevated()))) {
    onLog(launch ? "starting Postgres through pg_ctl" : "Bagman is running as an administrator; starting Postgres through pg_ctl, which drops those rights");
    const ctl = launch?.pgCtl ?? (await import("@embedded-postgres/windows-x64")).pg_ctl;
    pg.process = await startWithPgCtl({ ctl, dir, port, postgresFlags, onLog, runAs: launch?.runAs ?? {} });
  } else {
    // embedded-postgres rejects with nothing when Postgres exits early; say what Postgres last said instead.
    await pg.start().catch((e) => { throw new Error(`Postgres didn't start: ${e?.message ?? last.join(" ").replace(/\s+/g, " ").slice(-300)}`); });
  }
  const url = `postgresql://postgres:${encodeURIComponent(password)}@127.0.0.1:${port}/postgres?sslmode=disable`; // local only: no TLS needed
  const pool = new Pool({ connectionString: url, max: 5 });
  // An idle connection that drops (Postgres stopping, a restart) is reported on the pool; with no listener Node treats it as a crash.
  pool.on("error", (e) => onLog(`database connection closed: ${e.message}`));
  await bootstrap(pool, authenticatorPassword);
  return { pg, pool, url, missingWithBackups: backupsFound > 0, stop: async () => { await pool.end().catch(() => {}); await stopDb(pg, { dir, onLog, pgCtl: launch?.pgCtl, runAs: launch?.runAs }); } };
}

// Postgres refuses to run with administrator rights (a hijacked database server would own the computer), so when
// Bagman itself runs as an administrator ("Run as administrator", or an admin account with Windows' prompts turned
// off) it can't start Postgres directly. pg_ctl, Postgres's own launcher, starts it with a restricted token that
// drops those rights, exactly as Postgres documents for Windows. The admin check itself stays on.
function isElevated() {
  // fltmc answers only for an elevated process, in any language of Windows.
  return new Promise((res) => execFile("fltmc", [], { windowsHide: true, timeout: 5000 }, (err) => res(!err)));
}

// Starts Postgres through pg_ctl and returns a stand-in for its process: pid, exitCode, signalCode and an "exit"
// event, which is all stopDb and embedded-postgres's own stop use. pg_ctl hands the server our output pipes, so
// Postgres's own lines keep reaching the log.
async function startWithPgCtl({ ctl, dir, port, postgresFlags, onLog, runAs = {}, timeoutSec = 60 }) {
  const opts = ["-p", String(port), ...postgresFlags].join(" ");
  const tail = [];
  const code = await new Promise((res, rej) => {
    const child = spawn(ctl, ["start", "-w", "-t", String(timeoutSec), "-D", dir, "-o", opts], { ...runAs, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    const each = (d) => String(d).split(/\r?\n/).filter(Boolean).forEach((l) => { tail.push(l); if (tail.length > 20) tail.shift(); onLog(l); });
    child.stdout.on("data", each);
    child.stderr.on("data", each);
    child.on("error", rej);
    child.on("exit", (c) => res(c));
  });
  if (code !== 0) throw new Error(`Postgres didn't start through pg_ctl (exit ${code}): ${tail.slice(-3).join(" | ")}`);
  const pid = Number(readFileSync(join(dir, "postmaster.pid"), "utf8").split(/\r?\n/)[0]);
  if (!Number.isInteger(pid) || pid <= 0) throw new Error("Postgres started but its process id couldn't be read");
  return watchPid(pid);
}

function watchPid(pid, everyMs = 300) {
  const proc = Object.assign(new EventEmitter(), { pid, exitCode: null, signalCode: null });
  const alive = () => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; } };
  const timer = setInterval(() => {
    if (alive()) return;
    clearInterval(timer);
    proc.exitCode = 0;
    proc.emit("exit", 0, null);
    proc.emit("close", 0, null);
  }, everyMs);
  timer.unref();
  proc.kill = (signal) => { try { process.kill(pid, signal); } catch {} };
  return proc;
}

// embedded-postgres stops Postgres on Windows with taskkill /f, a hard kill, so every quit left the database to
// recover at the next start. pg_ctl's fast stop shuts it down properly (sessions end, a final checkpoint, a clean
// shutdown); the hard kill is only the fallback if that doesn't finish.
async function stopDb(pg, { dir, onLog = () => {}, platform = process.platform, pgCtl, runAs = {}, timeoutSec = 20 } = {}) {
  const proc = pg.process;
  if (!proc) return "not running";
  if (platform === "win32" || pgCtl) {
    try {
      const ctl = pgCtl ?? (await import("@embedded-postgres/windows-x64")).pg_ctl;
      const exited = proc.exitCode !== null || proc.signalCode !== null ? Promise.resolve() : new Promise((res) => proc.once("exit", res));
      await new Promise((res, rej) =>
        execFile(ctl, ["stop", "-D", dir, "-m", "fast", "-w", "-t", String(timeoutSec)], { ...runAs, windowsHide: true, timeout: (timeoutSec + 5) * 1000 }, (err, out, errOut) =>
          err ? rej(new Error(`${String(errOut || out || "").trim()} (${err.code ?? err.message})`)) : res(),
        ),
      );
      await Promise.race([exited, new Promise((res) => setTimeout(res, 5000))]);
      if (proc.exitCode !== null || proc.signalCode !== null) {
        pg.process = undefined; // so embedded-postgres has nothing left to kill
        return "stopped cleanly";
      }
      onLog("[db] Postgres said it stopped but is still running; stopping it the hard way");
    } catch (e) {
      onLog(`[db] couldn't stop Postgres cleanly: ${e.message}; stopping it the hard way`);
    }
  }
  await pg.stop().catch(() => {});
  return "stopped";
}

async function bootstrap(pool, authenticatorPassword) {
  await pool.query(BOOTSTRAP);
  const { rows } = await pool.query("select format('alter role authenticator with login password %L', $1::text) as sql", [authenticatorPassword]);
  await pool.query(rows[0].sql);
}

module.exports = { startDb, stopDb, bootstrap, BOOTSTRAP, startWithPgCtl, watchPid, isElevated, serverFlags };
