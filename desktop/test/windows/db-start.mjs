// Starts Bagman's own Postgres once with every log line shown, so a Windows-only start problem is readable in CI
// (the desktop tests only say "failed running before hook"). Made-up password; a throwaway folder.
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { startDb } = require("../../lib/db.cjs");

const dir = mkdtempSync(join(tmpdir(), "bagman-dbstart-"));
if (process.platform !== "win32") chmodSync(dir, 0o777); // a Linux cloud machine runs as root; Postgres runs as its own user there
try {
  const lines = [];
  const db = await startDb({ dir: join(dir, "db"), port: 54391, password: "pw-start-check", authenticatorPassword: "auth-start-check", onLog: (m) => { lines.push(m); console.log(`[db] ${m}`); } });
  // --expect admin | normal: which way Postgres must have been started.
  const expect = process.argv[process.argv.indexOf("--expect") + 1];
  const viaCtl = lines.some((l) => /starting Postgres through pg_ctl, which drops those rights/.test(l));
  if (process.argv.includes("--expect") && viaCtl !== (expect === "admin")) throw new Error(`expected the ${expect} way, got the ${viaCtl ? "admin" : "normal"} way`);
  const r = await db.pool.query("select version()");
  console.log("started:", r.rows[0].version);
  await db.stop();
  if (lines.some((l) => /the hard way/.test(l))) throw new Error("it had to stop Postgres the hard way");
  console.log("stopped");
} catch (e) {
  console.error("DATABASE DID NOT START:", e?.stack ?? e);
  process.exitCode = 1;
} finally {
  rmSync(dir, { recursive: true, force: true });
}
