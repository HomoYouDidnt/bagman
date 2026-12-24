// "Today" on a page is the user's own day (today() in data.ts reads their time zone), never UTC's: in the evening in
// the Americas UTC is already tomorrow, so a bill due today read as past and a stale check moved a day early.
// Pages and components must not take today from new Date().toISOString().
// Run: node --no-warnings src/lib/local-today.test.ts
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = join(import.meta.dirname, "..");
const files: string[] = [];
const walk = (d: string) => { for (const f of readdirSync(d)) { const p = join(d, f); if (statSync(p).isDirectory()) walk(p); else if (/\.tsx?$/.test(f) && !/\.test\.ts$/.test(f)) files.push(p); } };
for (const d of ["components", "app"]) walk(join(ROOT, d));
const UTC_TODAY = /\btoday\w*\s*=\s*new Date\(\)\.toISOString\(\)\.slice\(0,\s*10\)/;
const bad = files.flatMap((f) => readFileSync(f, "utf8").split("\n").flatMap((l, i) => (UTC_TODAY.test(l) ? [`${relative(ROOT, f)}:${i + 1}`] : [])));
assert.deepEqual(bad, [], "use today() from data.ts (the user's own day)");
console.log(`local today ok (${files.length} files)`);
