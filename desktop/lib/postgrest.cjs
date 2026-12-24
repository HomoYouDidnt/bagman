// PostgREST, the open-source data server Supabase itself runs, started for the app's own Postgres.
// The program ships inside the app (resources/postgrest, from desktop/vendor/postgrest), with its MIT licence beside it.
const { spawn } = require("node:child_process");
const { existsSync, writeFileSync } = require("node:fs");
const { delimiter, join } = require("node:path");

const binaryName = process.platform === "win32" ? "postgrest.exe" : "postgrest";
const findPostgrest = (dirs) => dirs.map((d) => join(d, binaryName)).find((p) => existsSync(p)) ?? null;

// The same settings Supabase uses for its API: the public schema, anon for callers without a sign-in,
// at most 1,000 rows per request (Supabase's max_rows), and the install's own JWT secret.
function postgrestConfig({ dbPort, authenticatorPassword, jwtSecret, port }) {
  const q = (s) => `"${String(s).replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
  return [
    `db-uri = ${q(`postgres://authenticator:${encodeURIComponent(authenticatorPassword)}@127.0.0.1:${dbPort}/postgres?sslmode=disable`)}`,
    `db-schemas = "public"`,
    `db-anon-role = "anon"`,
    `db-extra-search-path = "public"`,
    `db-max-rows = 1000`,
    `db-pool = 10`,
    `db-channel-enabled = true`, // reloads its table list when Bagman changes the schema (see bootstrap.sql)
    `jwt-secret = ${q(jwtSecret)}`,
    `jwt-secret-is-base64 = false`,
    `server-host = "127.0.0.1"`,
    `server-port = ${port}`,
    `admin-server-port = ${port + 1}`,
    `log-level = "warn"`,
    "",
  ].join("\n");
}

// The Windows build of PostgREST links libpq.dll (and its OpenSSL and libintl DLLs) instead of
// carrying them, and quits before printing anything when Windows can't find them. The app's own
// Postgres ships the same DLLs, so put its bin folder first on PostgREST's PATH.
function postgresBinDir() {
  if (process.platform !== "win32") return null;
  // The package only exports its JS, so look it up along Node's node_modules search path.
  const dirs = module.paths.map((m) => join(m, "@embedded-postgres", "windows-x64", "native", "bin"));
  return dirs.find((d) => existsSync(join(d, "libpq.dll"))) ?? null;
}

const EXIT_HINTS = { 3221225781: "a DLL it needs is missing (libpq.dll)", 3221225595: "a DLL it needs failed to load" };

function startPostgrest({ binary, configPath, config, onLog = () => {} }) {
  writeFileSync(configPath, config, { mode: 0o600 });
  const env = { ...process.env };
  const libDir = postgresBinDir();
  if (libDir) {
    const key = Object.keys(env).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
    env[key] = `${libDir}${delimiter}${env[key] ?? ""}`;
  }
  const child = spawn(binary, [configPath], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true, env });
  child.stdout.on("data", (d) => onLog(String(d).trimEnd()));
  child.stderr.on("data", (d) => onLog(String(d).trimEnd()));
  child.on("error", (e) => onLog(`couldn't start: ${e.message}`));
  child.on("exit", (code, signal) => {
    if (signal === "SIGTERM" || signal === "SIGKILL") return;
    const u = code == null ? null : code >>> 0;
    onLog(`stopped (exit ${code ?? signal}${u && EXIT_HINTS[u] ? `: ${EXIT_HINTS[u]}` : ""})`);
  });
  return child;
}

// Ready once the admin port says so (PostgREST has loaded the schema).
async function waitReady(port, ms = 30000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try {
      const r = await fetch(`http://127.0.0.1:${port + 1}/ready`, { signal: AbortSignal.timeout(1000) });
      if (r.ok) return true;
    } catch {}
    await new Promise((r) => setTimeout(r, 300));
  }
  return false;
}

module.exports = { findPostgrest, postgrestConfig, postgresBinDir, startPostgrest, waitReady };
