// The app's own Postgres: a real Postgres server that lives in the app's data folder and runs only while Bagman runs.
const { existsSync, readFileSync } = require("node:fs");
const { join } = require("node:path");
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
  return { pg, pool, url, stop: async () => { await pool.end().catch(() => {}); await pg.stop().catch(() => {}); } };
}

async function bootstrap(pool, authenticatorPassword) {
  await pool.query(BOOTSTRAP);
  const { rows } = await pool.query("select format('alter role authenticator with login password %L', $1::text) as sql", [authenticatorPassword]);
  await pool.query(rows[0].sql);
}

module.exports = { startDb, bootstrap, BOOTSTRAP };
