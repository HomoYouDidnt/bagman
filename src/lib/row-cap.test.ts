// PostgREST answers at most 1,000 rows a request (db-max-rows in desktop/lib/postgrest.cjs, as on Supabase), and asking
// for more gets 1,000 with no error. 0.5.2's review found readers that asked for 2,000 to 5,000 and silently got 1,000:
// the receipt and Amazon matchers (an unordered 1,000 of the charges, so a match could just be missing), the receipts
// page's charges to pick from, the 60-day forecast's pace, and the calendar's money so far this month. This test makes
// that fail:
//   - no .limit() above 1,000 anywhere in src;
//   - a read of a table that grows without end (below) pages with allRows/.range(), or is bounded: one row
//     (.single, .maybeSingle, by id, head counts), .limit() up to 1,000, a chunk of ids (.in(col, a slice)), or a
//     comment "bounded: <why>" on one of the 3 lines above.
// desktop/test/e2e-postgrest.test.cjs checks the same against the real PostgREST with more than 1,000 rows.
// Run: node --no-warnings src/lib/row-cap.test.ts
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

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

const ROOT = join(import.meta.dirname, "..");
const GROWS = ["transactions", "receipts", "amazon_mail", "receipt_mail", "affirm_events", "investment_transactions", "loan_payments", "transaction_splits"];
const MAX = 1000;

export function capProblems(src: string, rel: string) {
  const bad: string[] = [];
  const lineOf = (i: number) => src.slice(0, i).split("\n").length;
  for (const m of src.matchAll(/\.limit\(\s*([\d_]+)\s*\)/g)) {
    const n = Number(m[1].replaceAll("_", ""));
    if (n > MAX) bad.push(`${rel}:${lineOf(m.index!)} asks for .limit(${n}): PostgREST sends ${MAX} at most, with no error. Page it with allRows.`);
  }
  let reads = 0;
  for (const m of src.matchAll(/\.from\(\s*["'](\w+)["']\s*\)/g)) {
    if (!GROWS.includes(m[1])) continue;
    const chain = chainAt(src, m.index! + m[0].length);
    if (/^\s*\.(update|insert|upsert|delete)\(/.test(chain)) continue;
    reads++;
    const line = lineOf(m.index!);
    const lines = src.split("\n");
    const above = lines.slice(Math.max(0, line - 4), line).join("\n");
    // a query built up, then paged a few lines on (up to the next read)
    const rest = src.slice(m.index! + m[0].length), next = rest.indexOf(".from(");
    const after = (next < 0 ? rest : rest.slice(0, next)).split("\n").slice(0, 5).join("\n");
    const bounded = /bounded: \S/.test(above)
      || /\.(range|single|maybeSingle)\(|head:\s*true|\.eq\(\s*["']id["']/.test(chain)
      || /\.limit\(\s*[\w.]+\s*\)/.test(chain) // a number past 1,000 is caught above
      || /\.in\(\s*["']\w+["']\s*,\s*(c|chunk|ids\.slice\([^)]*\)|[\w.]+\.slice\([^)]*\))\s*\)/.test(chain)
      || /\.range\(/.test(after)
      || /allRows\b/.test(above + lines[line - 1]); // inside an allRows page callback
    if (!bounded) bad.push(`${rel}:${line} reads ${m[1]} with no bound: past ${MAX} rows PostgREST drops the rest. Page it with allRows (or say "bounded: why").`);
  }
  return { bad, reads };
}

const files: string[] = [];
const walk = (d: string) => { for (const f of readdirSync(d)) { const p = join(d, f); if (statSync(p).isDirectory()) walk(p); else if (/\.tsx?$/.test(f) && !/\.test\.ts$/.test(f)) files.push(p); } };
walk(ROOT);
const bad: string[] = [];
let reads = 0;
for (const p of files) {
  const r = capProblems(readFileSync(p, "utf8"), relative(ROOT, p).replaceAll("\\", "/"));
  bad.push(...r.bad);
  reads += r.reads;
}
assert.deepEqual(bad, [], `\n${bad.join("\n")}`);
assert.ok(reads >= 60, `only ${reads} reads found: the scan has gone blind`);
// Counter-examples: each is caught, and its fix passes.
const n = (s: string) => capProblems(s, "x.ts").bad.length;
assert.equal(n('db.from("transactions").select("id").limit(5000)'), 1, "5,000 asked for: 1,000 come back");
assert.equal(n('db.from("receipts").select("id").order("date").limit(3000)'), 1);
assert.equal(n('db.from("transactions").select("id").gte("date", d)'), 1, "a date window alone can hold more than 1,000");
assert.equal(n('allRows((a, b) => db.from("transactions").select("id").order("id").range(a, b))'), 0);
assert.equal(n('let q = db.from("transactions").select("id");\nif (x) q = q.eq("a", 1);\nawait q.order("id").range(a, b);'), 0);
assert.equal(n('db.from("transactions").select("id").limit(1000)'), 0);
assert.equal(n('db.from("affirm_events").select("id"),\n  allRows((a, b) => db.from("transactions").select("id").order("id").range(a, b))'), 1, "the next read's paging doesn't count");
assert.equal(n('db.from("transactions").select("id").in("plaid_transaction_id", ids.slice(i, i + 500))'), 0);
assert.equal(n('// bounded: one loan\'s payments\ndb.from("loan_payments").select("id").eq("account_id", x)'), 0);
console.log(`row cap ok (${reads} reads of growing tables, none past ${MAX} rows)`);
