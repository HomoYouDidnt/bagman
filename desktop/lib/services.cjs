// Starts and stops everything behind the window, in order: database, data server, sign-in, gateway, Bagman's server.
// Plain Node (no Electron here), so it's tested on its own.
const net = require("node:net");
const { randomBytes } = require("node:crypto");
const { mkdirSync, readFileSync, rmSync } = require("node:fs");
const { join } = require("node:path");
const jwt = require("./jwt.cjs");
const { startDb } = require("./db.cjs");
const { createAuth } = require("./auth.cjs");
const { createGateway } = require("./gateway.cjs");
const { findPostgrest, postgrestConfig, startPostgrest, waitReady } = require("./postgrest.cjs");
const { startNext, waitHttp } = require("./next-server.cjs");
const { schemaWatch } = require("./schema-watch.cjs");
const { userEnv } = require("./config.cjs");

// Bagman's pages are built against these two values (scripts/prepare-app.mjs); the gateway makes them real.
const GATEWAY_PORT = 54331;
const PLACEHOLDER_KEY = "sb_publishable_bagmandesktop_builtin_key";

const portFree = (port) =>
  new Promise((resolve) => {
    const s = net.createServer();
    s.once("error", () => resolve(false));
    s.listen(port, "127.0.0.1", () => s.close(() => resolve(true)));
  });
async function freePort(from, span = 1) {
  for (let p = from; p < from + 200; p++) {
    let ok = true;
    for (let i = 0; i < span && ok; i++) ok = await portFree(p + i);
    if (ok) return p;
  }
  throw new Error(`No free port near ${from}`);
}

// What Bagman's server left after updating the database at its start (src/lib/migrate.ts migrateAndRecord):
// { at, ok, applied, pending, held, error }, or null when there's no word yet.
const MIGRATIONS_FILE = "migrations.json";
function readMigrations(dataDir) {
  try {
    const r = JSON.parse(readFileSync(join(dataDir, MIGRATIONS_FILE), "utf8"));
    return r && typeof r.ok === "boolean" ? r : null;
  } catch {
    return null;
  }
}
async function waitMigrations(dataDir, ms = 30000, alive = () => true) {
  const end = Date.now() + ms;
  for (;;) {
    const r = readMigrations(dataDir);
    if (r || Date.now() >= end || !alive()) return r;
    await new Promise((res) => setTimeout(res, 250));
  }
}

// Two copies of Bagman can't run at once: they'd both need the one address its pages talk to. Keep the open one;
// this message is for the copy that couldn't start.
const ANOTHER_COPY = "ANOTHER_COPY";
function anotherCopy(port) {
  const e = new Error(`Another Bagman is already open on this computer (it's using port ${port}), and only one can run at a time. Keep that one: close this window and this copy quits. Your data is safe in the open one.`);
  e.code = ANOTHER_COPY;
  return e;
}

/**
 * dataDir    the app's data folder (database, keys file, backups, logs)
 * appDir     Bagman's built server (server.js, supabase/migrations)
 * binDirs    where to look for PostgREST
 * settings   from config.loadSettings; secrets from config.loadSecrets
 * execPath   the Node to run Bagman's server with (Electron's own, in the app)
 * migrateOnly  while restoring an older backup: the migrations the database is brought to (its own), or null for all
 * The result's migrations: what the server's database update said (readMigrations); dbMissing: the db folder was
 * gone but backups are there (lib/db.cjs). A database that won't start throws with stage "db".
 */
async function startServices({ dataDir, appDir, binDirs = [], settings, secrets, execPath = process.execPath, log = () => {}, say = () => {}, gatewayPort = GATEWAY_PORT, migrateOnly = null }) {
  const stops = [];
  const stop = async () => {
    for (const s of stops.reverse()) await s().catch(() => {});
    stops.length = 0;
  };
  try {
    // Another Bagman already holds the address the pages are built for. Say so before starting anything, so this copy
    // doesn't set up a database it can't use.
    if (!(await portFree(gatewayPort))) throw anotherCopy(gatewayPort);
    const nextPort = await freePort(3210);
    const siteUrl = `http://127.0.0.1:${nextPort}`;
    const desktopKey = randomBytes(32).toString("base64url");
    let pool, dbUrl, anonKey, serviceKey, gateway;
    let dbMissing = false;
    const schema = schemaWatch(); // waits out PostgREST's reload after the app updates the database (schema-watch.cjs)

    if (settings.mode === "embedded") {
      const binary = findPostgrest(binDirs);
      if (!binary) throw new Error("This copy of Bagman doesn't include its data server (PostgREST).");
      say("Starting your database…");
      mkdirSync(dataDir, { recursive: true });
      const db = await startDb({ dir: join(dataDir, "db"), port: await freePort(54340), password: secrets.dbPassword, authenticatorPassword: secrets.authenticatorPassword, backupsDir: join(dataDir, "backups"), onLog: (m) => log(`[db] ${m}`) }).catch((e) => {
        throw Object.assign(e instanceof Error ? e : new Error(String(e)), { stage: "db" });
      });
      stops.push(db.stop);
      dbMissing = db.missingWithBackups;
      pool = db.pool;
      dbUrl = db.url;
      anonKey = jwt.apiKey("anon", secrets.jwtSecret);
      serviceKey = jwt.apiKey("service_role", secrets.jwtSecret);
      const restPort = await freePort(54350, 2);
      const rest = startPostgrest({
        binary,
        configPath: join(dataDir, "postgrest.conf"),
        config: postgrestConfig({ dbPort: db.pg.options.port, authenticatorPassword: secrets.authenticatorPassword, jwtSecret: secrets.jwtSecret, port: restPort }),
        onLog: (m) => { schema.rest(m); log(`[rest] ${m}`); },
      });
      stops.push(async () => rest.kill());
      if (!(await waitReady(restPort))) throw new Error("Bagman's data server didn't start.");
      const auth = createAuth({ pool, secret: secrets.jwtSecret, siteUrl });
      gateway = createGateway({ port: gatewayPort, origins: () => [siteUrl], placeholder: PLACEHOLDER_KEY, anonKey, serviceKey, auth, rest: `http://127.0.0.1:${restPort}`, onError: (e) => log(`[auth] ${e?.stack ?? e}`) });
    } else throw new Error("Bagman hasn't set up its database yet.");

    await gateway.listen().catch((e) => {
      throw e.code === "EADDRINUSE" ? anotherCopy(gatewayPort) : new Error(e.message);
    });
    stops.push(gateway.close);

    const env = {
      ...userEnv(dataDir),
      BAGMAN_DATA_DIR: dataDir,
      BAGMAN_DESKTOP_KEY: desktopKey,
      ...(secrets.vaultKey ? { BAGMAN_VAULT_KEY: secrets.vaultKey } : {}),
      BAGMAN_NO_AUTO_UPDATE: "1",
      ALLOW_SETUP_WRITES: "1",
      NEXT_PUBLIC_SUPABASE_URL: `http://127.0.0.1:${gatewayPort}`,
      NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: PLACEHOLDER_KEY,
      SUPABASE_SERVICE_ROLE_KEY: serviceKey,
      ...(dbUrl ? { SUPABASE_DB_URL: dbUrl } : {}),
    };

    let child = null;
    let wanted = true;
    let only = migrateOnly;
    let migrations = null;
    const launch = async () => {
      say("Opening Bagman…");
      rmSync(join(dataDir, MIGRATIONS_FILE), { force: true });
      migrations = null;
      const limit = Array.isArray(only) ? { BAGMAN_MIGRATE_ONLY: only.join(",") } : {};
      child = startNext({ execPath, appDir, port: nextPort, env: { ...env, ...userEnv(dataDir), BAGMAN_DATA_DIR: dataDir, ...limit }, allowHosts: settings.allowHosts ?? [], onLog: (m) => { schema.app(m); log(`[app] ${m}`); } });
      const me = child;
      me.on("exit", (code) => {
        log(`[app] exited ${code}`);
        if (wanted && me === child) setTimeout(() => wanted && me === child && launch().catch((e) => log(`[app] restart failed: ${e.message}`)), 2000);
      });
      if (!(await waitHttp(`${siteUrl}/api/setup/first-run`, 90000, () => me.exitCode === null))) throw new Error("Bagman's server didn't start. The log in the data folder says why.");
      migrations = await waitMigrations(dataDir, 30000, () => me.exitCode === null);
      if (!migrations) log("[app] no word from the database update after 30 s");
      else if (!migrations.ok) log(`[app] the database update failed: ${migrations.error ?? "no reason given"}`);
      if (!(await schema.wait())) log("[rest] still reloading its table list after 15 s; going on");
    };
    await launch();
    stops.push(async () => {
      wanted = false;
      child?.kill();
    });

    return {
      siteUrl,
      nextPort,
      desktopKey,
      pool,
      anonKey,
      serviceKey,
      mode: settings.mode,
      dbMissing,
      get migrations() {
        return migrations;
      },
      // After keys change in setup: start Bagman's server again with them. After a restore: again with every
      // migration (migrateOnly null), so the ones newer than the backup run on its rows.
      restartApp: async ({ migrateOnly: next = null } = {}) => {
        only = next;
        const old = child;
        child = null;
        old?.kill();
        await new Promise((r) => (old && old.exitCode === null ? old.once("exit", r) : r()));
        await launch();
      },
      stop,
    };
  } catch (e) {
    await stop();
    throw e;
  }
}

module.exports = { startServices, readMigrations, waitMigrations, MIGRATIONS_FILE, freePort, portFree, anotherCopy, ANOTHER_COPY, GATEWAY_PORT, PLACEHOLDER_KEY };
