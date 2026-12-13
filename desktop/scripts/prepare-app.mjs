#!/usr/bin/env node
// Builds Bagman's server for the desktop app into desktop/app-server: self-contained (Next.js standalone), pointed at the
// app's gateway with a stand-in key (the real keys are made per install, at first start).
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, rmSync, readdirSync, writeFileSync } from "node:fs";
import { sourceStamp } from "./source-stamp.mjs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const here = dirname(fileURLToPath(import.meta.url));
const desktop = join(here, "..");
const root = join(desktop, "..");
const { GATEWAY_PORT, PLACEHOLDER_KEY } = createRequire(import.meta.url)("../lib/services.cjs");
const DIST = ".next-desktop";

// A key file in the project folder would be read by the build and could end up inside the app.
for (const f of [".env", ".env.local", ".env.production", ".env.production.local"])
  if (existsSync(join(root, f))) {
    console.error(`Move ${f} out of ${root} first: the desktop build must not include your keys.`);
    process.exit(1);
  }

const env = {
  ...process.env,
  BAGMAN_STANDALONE: "1",
  NEXT_DIST_DIR: DIST,
  NEXT_TELEMETRY_DISABLED: "1",
  NEXT_PUBLIC_SUPABASE_URL: `http://127.0.0.1:${GATEWAY_PORT}`,
  NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: PLACEHOLDER_KEY,
};
const npx = process.platform === "win32" ? "npx.cmd" : "npx";
const r = spawnSync(npx, ["next", "build"], { cwd: root, env, stdio: "inherit", shell: process.platform === "win32" });
if (r.status !== 0) process.exit(r.status ?? 1);

const out = join(desktop, "app-server");
rmSync(out, { recursive: true, force: true });
cpSync(join(root, DIST, "standalone"), out, { recursive: true });
cpSync(join(root, DIST, "static"), join(out, DIST, "static"), { recursive: true });
if (existsSync(join(root, "public"))) cpSync(join(root, "public"), join(out, "public"), { recursive: true });
cpSync(join(root, "supabase", "migrations"), join(out, "supabase", "migrations"), { recursive: true });
for (const f of ["scripts/bagman-mcp.mjs", "src/data/card-referrals.json"])
  if (existsSync(join(root, f))) {
    mkdirSync(dirname(join(out, f)), { recursive: true });
    cpSync(join(root, f), join(out, f));
  }
// Nothing secret or bulky that the standalone trace swept in.
for (const f of readdirSync(out)) if (/^\.env/.test(f)) rmSync(join(out, f));
rmSync(join(out, DIST, "cache"), { recursive: true, force: true });
// Image resizing is off in the desktop build, so its native library (built for this machine, not Windows) goes.
for (const d of ["sharp", "@img"]) rmSync(join(out, "node_modules", d), { recursive: true, force: true });
// What this server was built from, so the tests refuse to run against an older build (a failed build leaves the
// previous one in place).
writeFileSync(join(out, "BUILT_FROM"), sourceStamp(root));
console.log(`Bagman's server is ready in ${out}`);
