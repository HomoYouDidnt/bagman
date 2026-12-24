// Bagman has no Supabase service: its database, data server and sign-ins all run inside the desktop app.
// This keeps it that way. Run: node src/lib/no-supabase.test.ts
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { validate } from "./envfile.ts";
import { isLocalDb } from "./migrate.ts";

const root = join(import.meta.dirname, "..", "..");
const require = createRequire(import.meta.url);

// 1. No code reaches a Supabase service, its CLI, or the ports the old Docker setup used (54321-54324).
const BANNED = /supabase\.(co|com|io)\b|supabase(@[\d.]+)? start|\b5432[1-4]\b|mcp\.supabase|docker|buy\.stripe\.com/i;
const files: string[] = [];
const walk = (d: string) => {
  for (const name of readdirSync(d)) {
    if (name === "node_modules" || name.startsWith(".")) continue;
    const p = join(d, name);
    if (statSync(p).isDirectory()) walk(p);
    else if (/\.(ts|tsx|js|mjs|cjs|html|json|sql)$/.test(name) && !/\.test\.(ts|cjs)$/.test(name)) files.push(p); // tests may name a Supabase address to check it's refused
  }
};
for (const d of ["src", "scripts", "supabase", "public", join("desktop", "lib"), join("desktop", "ui"), join("desktop", "scripts")]) walk(join(root, d));
files.push(join(root, "desktop", "main.cjs"));
const hits = files.flatMap((f) => readFileSync(f, "utf8").split("\n").map((line, i) => [f.slice(root.length + 1), i + 1, line] as const)).filter(([, , line]) => BANNED.test(line));
assert.deepEqual(hits.map(([f, n, l]) => `${f}:${n}: ${l.trim().slice(0, 100)}`), [], "a Supabase service, its CLI or Docker is referenced");
assert.ok(files.length > 100, `only ${files.length} files checked`);

// 2. The desktop's outside-connection guard refuses every Supabase host.
const { makeAllowed, hostsFrom } = require(join(root, "desktop", "lib", "outbound.cjs"));
const allowed = makeAllowed(hostsFrom([]));
for (const h of ["abcdefghijklmnopqrst.supabase.co", "api.supabase.com", "mcp.supabase.com", "aws-0-us-east-1.pooler.supabase.com"]) assert.equal(allowed(h), false, h);
assert.equal(allowed("127.0.0.1"), true);

// 3. No page can point Bagman at another database: the setup page refuses every database setting.
const r = validate({ NEXT_PUBLIC_SUPABASE_URL: "https://x.supabase.co", NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: "sb_publishable_abcdefghij", SUPABASE_SERVICE_ROLE_KEY: "sb_secret_abcdefghij", SUPABASE_DB_URL: "postgresql://u:p@db.example.com:5432/postgres", SUPABASE_DB_PASSWORD: "x" });
assert.deepEqual(r.clean, {});
assert.equal(Object.keys(r.errors).length, 5);

// 4. ...and the desktop ignores them in its keys file, setting its own every start.
const { DESKTOP_OWNED } = require(join(root, "desktop", "lib", "config.cjs"));
for (const k of ["NEXT_PUBLIC_SUPABASE_URL", "NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY", "SUPABASE_SERVICE_ROLE_KEY", "SUPABASE_DB_URL", "SUPABASE_DB_PASSWORD"]) assert.ok(DESKTOP_OWNED.test(k), k);

// 5. Database updates only run against the database on this computer.
assert.equal(isLocalDb("postgresql://postgres:pw@127.0.0.1:54340/postgres?sslmode=disable"), true);
assert.equal(isLocalDb("postgresql://postgres:pw@localhost:54340/postgres"), true);
assert.equal(isLocalDb("postgresql://postgres.abc:pw@aws-0-us-east-1.pooler.supabase.com:5432/postgres"), false);
assert.equal(isLocalDb("postgresql://postgres:pw@192.168.1.50:5432/postgres"), false);
assert.equal(isLocalDb("not a url"), false);

// 6. The Supabase-only dependencies are gone from the app.
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
assert.ok(!("@modelcontextprotocol/sdk" in pkg.dependencies), "the Supabase sign-in's MCP client is back in the app");
assert.ok(!pkg.scripts.app && !pkg.scripts.migrate, "the Docker-era start or migrate script is back");
// 7. The app's old name is gone, outside the few places that read settings and backups saved under it, and the
// licence (MIT asks that the original notice stay). Whole words only: brokerage and broken are fine.
const OLD_NAME = new RegExp(["\\b", "br", "oke", "(?!rage|n|r)"].join(""), "i");
const LEGACY_OK = new Set(["README.md", "desktop/test/fixtures/backup-0.4.9.cjs", "desktop/lib/backup.cjs", "desktop/lib/legacy-names.cjs", "src/lib/saved-local.ts", "supabase/migrations/0036_bagman_names.sql"]);
const everyFile: string[] = [];
const walkAll = (d: string) => {
  for (const name of readdirSync(d)) {
    if (["node_modules", "dist", "app-server", "vendor", ".git", ".next", ".next-desktop"].includes(name)) continue;
    const p = join(d, name);
    if (statSync(p).isDirectory()) walkAll(p);
    else if (/\.(ts|tsx|js|mjs|cjs|html|json|sql|md|css|yml|cmd|ps1|example)$/.test(name) && !/package-lock\.json$/.test(name)) everyFile.push(p);
  }
};
walkAll(root);
const named = everyFile.map((f) => f.slice(root.length + 1).replace(/\\/g, "/")).filter((f) => !LEGACY_OK.has(f) && !/\.test\.(ts|cjs)$/.test(f))
  .flatMap((f) => readFileSync(join(root, f), "utf8").split("\n").flatMap((l, i) => (OLD_NAME.test(l) ? [`${f}:${i + 1}: ${l.trim().slice(0, 100)}`] : [])));
assert.deepEqual(named, [], "the old app name is back");
console.log(`no-supabase: ok (${files.length} files; old name checked in ${everyFile.length})`);
