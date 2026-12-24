// Bagman's own tooling sends nothing out: Next.js runs with its usage reporting off, and fonts ship in the app.
// Run: node src/lib/no-phone-home.test.ts
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dirname, "..", "..");
const read = (p: string) => readFileSync(join(root, p), "utf8");

// 1. Every package.json script that runs Next.js goes through scripts/next.mjs, which turns the reporting off.
// (A bare `next build` reports to Next.js; `VAR=1 next ...` doesn't work on Windows.)
const RUNS_NEXT = /(^|[\s;&|(])(npx\s+)?next(\s|$)/;
const bare: string[] = [];
for (const p of ["package.json", "desktop/package.json"]) {
  const scripts: Record<string, string> = JSON.parse(read(p)).scripts ?? {};
  for (const [name, cmd] of Object.entries(scripts)) if (RUNS_NEXT.test(cmd) && !cmd.includes("scripts/next.mjs")) bare.push(`${p} ${name}: ${cmd}`);
}
assert.deepEqual(bare, [], "a script runs Next.js without scripts/next.mjs");
const pkg = JSON.parse(read("package.json"));
for (const s of ["dev", "build", "start"]) assert.match(pkg.scripts[s], /^node scripts\/next\.mjs /, s);
assert.match(read("scripts/next.mjs"), /NEXT_TELEMETRY_DISABLED: "1"/);
// The desktop's own build and server start Next.js themselves, with the reporting off too.
for (const p of ["desktop/scripts/prepare-app.mjs", "desktop/lib/next-server.cjs"]) assert.match(read(p), /NEXT_TELEMETRY_DISABLED: "1"/, p);

// 2. No font, stylesheet or script comes from Google Fonts: next/font/google downloads at every build and dev start.
const files: string[] = [];
const walk = (d: string) => {
  for (const name of readdirSync(d)) {
    if (name === "node_modules" || name.startsWith(".")) continue;
    const p = join(d, name);
    if (statSync(p).isDirectory()) walk(p);
    else if (/\.(ts|tsx|js|mjs|cjs|css|html)$/.test(name) && !/\.test\.ts$/.test(name)) files.push(p);
  }
};
for (const d of ["src", "scripts", "public", join("desktop", "ui")]) walk(join(root, d));
// ...and the config files at the top (next.config.ts and friends).
for (const name of readdirSync(root)) if (/\.(ts|mjs|cjs|js)$/.test(name) && statSync(join(root, name)).isFile()) files.push(join(root, name));
const FONT_CDN = /next\/font\/google|fonts\.(googleapis|gstatic)\.com|use\.typekit|fonts\.bunny/;
const hits = files.flatMap((f) => readFileSync(f, "utf8").split("\n").flatMap((l, i) => (FONT_CDN.test(l) ? [`${f.slice(root.length + 1)}:${i + 1}: ${l.trim().slice(0, 100)}`] : [])));
assert.deepEqual(hits, [], "a font comes from the internet");
assert.match(read("src/app/layout.tsx"), /from "next\/font\/local"/);

// 3. The bundled font files are there, with their licence beside them.
for (const f of ["figtree-latin.woff2", "figtree-latin-ext.woff2", "OFL.txt"]) assert.ok(existsSync(join(root, "src", "fonts", f)), f);
assert.match(read("src/fonts/OFL.txt"), /SIL OPEN FONT LICENSE Version 1\.1/);
console.log(`no-phone-home: ok (${files.length} files)`);
