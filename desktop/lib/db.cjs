// The app's own Postgres: a real Postgres server that lives in the app's data folder and runs only while Bagman runs.
const { existsSync, readFileSync } = require("node:fs");
const { join } = require("node:path");
const { execFile } = require("node:child_process");
const { Pool } = require("pg");

const BOOTSTRAP = readFileSync(join(__dirname, "bootstrap.sql"), "utf8");

// Starts Postgres (creating it the first time), then makes sure the Supabase parts Bagman expects are there.
async function startDb({ dir, port, password, authenticatorPassword, onLog = () => {} }) {
  const { default: EmbeddedPostgres } = await import("embedded-postgres");
  const pg = new EmbeddedPostgres({
    databaseDir: dir,
    port,
    user: "postgres",
    password,
    authMethod: "scram-sha-256",
    persistent: true,
    initdbFlags: ["--encoding=UTF8", "--no-locale"],
    // Only this computer can connect, and it listens on no network card.
    postgresFlags: ["-c", "listen_addresses=127.0.0.1", "-c", "max_connections=50"],
    onLog: (m) => onLog(String(m).trimEnd()),
    onError: (m) => onLog(String(m instanceof Error ? m.message : m).trimEnd()),
  });
  if (!existsSync(join(dir, "PG_VERSION"))) await pg.initialise();
  await pg.start();
  const url = `postgresql://postgres:${encodeURIComponent(password)}@127.0.0.1:${port}/postgres?sslmode=disable`; // local only: no TLS needed
  const pool = new Pool({ connectionString: url, max: 5 });
  await bootstrap(pool, authenticatorPassword);
  return { pg, pool, url, stop: async () => { await pool.end().catch(() => {}); await stopDb(pg, { dir, onLog }); } };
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

module.exports = { startDb, stopDb, bootstrap, BOOTSTRAP };
