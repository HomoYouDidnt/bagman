// An account you switch off ("Include in totals", accounts.included) is out of every total, forecast, calendar,
// question and AI answer (migration 0048). 0.4.8 fixed a dozen readers that forgot: a $14.99 charge on an account
// switched off still showed on Home, the calendar and the Transactions totals. This test makes forgetting fail.
// Every read of transactions or recurring in src must do one of:
//   transactions  .eq("tracked", true)                     (the row's account is switched on)
//   recurring     .eq("home_active", true) or .eq("home_tracked", true)   (home_active includes tracked)
//   either        a comment "every account: <why>" on one of the 3 lines above, for a reader that shows or matches
//                 every row on purpose (the Transactions list, the CSV, rules, receipts) or reads no money.
// Writes (update, insert, upsert, delete) and the files that save what the bank sends are not reads of money.
// Run: node --experimental-strip-types src/lib/tracked-reads.test.ts
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = join(import.meta.dirname, "..");
// Saving and matching what the bank or a mail sends, the action catalog's lookups and undo copies, and the AI's name
// masking (it has to know every name it hides).
const BANK_SIDE = new Set(["lib/sync.ts", "lib/fx.ts", "lib/affirm-sync.ts", "lib/actions/act.ts", "app/api/demo-bank/route.ts", "lib/llm/gate.ts"]);

const files: string[] = [];
const walk = (d: string) => { for (const f of readdirSync(d)) { const p = join(d, f); if (statSync(p).isDirectory()) walk(p); else if (/\.tsx?$/.test(f) && !/\.test\.ts$/.test(f)) files.push(p); } };
walk(ROOT);

// The method chain that follows .from("x"): every .name(args) up to the first thing that isn't one.
function chainAt(src: string, i: number) {
  const start = i;
  const skipStr = (j: number) => { const q = src[j]; j++; while (j < src.length && src[j] !== q) j += src[j] === "\\" ? 2 : 1; return j + 1; };
  for (;;) {
    let j = i;
    while (/\s/.test(src[j] ?? "")) j++;
    if (src[j] !== ".") break;
    j++;
    while (/[\w$]/.test(src[j] ?? "")) j++;
    if (src[j] !== "(") break;
    let depth = 0;
    for (; j < src.length; ) {
      const c = src[j];
      if (c === '"' || c === "'" || c === "`") { j = skipStr(j); continue; }
      if (c === "(") depth++;
      if (c === ")" && --depth === 0) { j++; break; }
      j++;
    }
    i = j;
  }
  return src.slice(start, i);
}

const bad: string[] = [];
let checked = 0, marked = 0;
for (const p of files) {
  const rel = relative(ROOT, p).replaceAll("\\", "/");
  if (BANK_SIDE.has(rel)) continue;
  const src = readFileSync(p, "utf8");
  for (const m of src.matchAll(/\.from\(\s*["'](transactions|recurring)["']\s*\)/g)) {
    const chain = chainAt(src, m.index! + m[0].length);
    if (/\.(update|insert|upsert|delete)\(/.test(chain)) continue;
    checked++;
    const line = src.slice(0, m.index).split("\n").length;
    const above = src.split("\n").slice(Math.max(0, line - 4), line).join("\n");
    if (/every account: \S/.test(above)) { marked++; continue; }
    const ok = m[1] === "transactions"
      ? /\.eq\(\s*["']tracked["']\s*,\s*true\s*\)/.test(chain)
      : /\.eq\(\s*["']home_(active|tracked)["']\s*,\s*true\s*\)/.test(chain);
    if (!ok) bad.push(`${rel}:${line} reads ${m[1]} without ${m[1] === "transactions" ? '.eq("tracked", true)' : '.eq("home_tracked", true) or .eq("home_active", true)'} (or an "every account: why" comment above it)`);
  }
}
assert.deepEqual(bad, [], `\n${bad.join("\n")}`);
// The scan itself: it must find the readers it's meant to guard, and the chain reader must see a filter past a line break.
assert.ok(checked >= 40, `only ${checked} reads found: the scan has gone blind`);
const probe = 'x.from("transactions").select("a, b(c)").eq("user_id", u)\n    .or("name.ilike.*(x)*").eq("tracked", true).order("id"); y.eq("tracked", true)';
assert.match(chainAt(probe, probe.indexOf(")") + 1), /\.eq\("tracked", true\)\.order\("id"\)$/);
assert.doesNotMatch(chainAt('a.from("transactions").select("x"); b.eq("tracked", true)', 22), /tracked/, "a filter after the statement doesn't count");

console.log(`tracked reads ok (${checked} reads: ${checked - marked} keep switched-off accounts out, ${marked} show every account on purpose)`);
