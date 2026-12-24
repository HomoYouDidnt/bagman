// Bagman's own server (Next.js, built self-contained), run by the app's bundled Node.
const { spawn } = require("node:child_process");
const { join } = require("node:path");

// The server starts with outbound-guard.cjs loaded, so it can only reach the hosts outbound.cjs allows.
function startNext({ execPath, appDir, port, env, allowHosts = [], onLog = () => {} }) {
  const { BAGMAN_MIGRATE_ONLY, ...inherited } = process.env; // only a restore sets it, through env
  const child = spawn(execPath, ["-r", join(__dirname, "outbound-guard.cjs"), join(appDir, "server.js")], {
    cwd: appDir, // Bagman reads supabase/migrations from here
    env: {
      ...inherited,
      ...env,
      ELECTRON_RUN_AS_NODE: "1", // Electron's own binary, acting as plain Node
      NODE_ENV: "production",
      PORT: String(port),
      HOSTNAME: "127.0.0.1", // this computer only
      NEXT_TELEMETRY_DISABLED: "1",
      BAGMAN_ALLOW_HOSTS: allowHosts.join(","),
    },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  child.stdout.on("data", (d) => onLog(String(d).trimEnd()));
  child.stderr.on("data", (d) => onLog(String(d).trimEnd()));
  return child;
}

async function waitHttp(url, ms = 60000, alive = () => true) {
  const end = Date.now() + ms;
  while (Date.now() < end && alive()) {
    try {
      const r = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(2000) });
      if (r.status < 500) return true;
    } catch {}
    await new Promise((r) => setTimeout(r, 300));
  }
  return false;
}

module.exports = { startNext, waitHttp };
