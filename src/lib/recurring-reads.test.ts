// Every read of a repeating charge must see your numbers, not the bank's: your amount, schedule, next date and
// category live in my_* and win through home_average, home_frequency, home_next and home_category (migration 0044);
// home_vouched keeps a schedule you set from being judged stopped by the bank's old last charge; home_active is
// "still running" (not switched off, not removed, not past the day you said it ended: migration 0046).
// Also guarded (0.4.5): no page picks its own window of next dates (upcoming comes from loadUpcoming, which knows
// Affirm, planned items, moves and skips), and no file but lib/freq.ts keeps a table of schedules.
// This fails if any page, total or AI tool reads the bank's own column instead. Run: node src/lib/recurring-reads.test.ts
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = join(import.meta.dirname, "..");
// Files that work on the bank's own numbers on purpose: saving what the bank or the finder reports, and the actions
// that write your my_* columns (they need both to show and undo a change).
const BANK_SIDE = new Set(["lib/sync.ts", "lib/recurring-save.ts", "lib/recurring-find.ts", "lib/actions/act.ts", "app/api/demo-bank/route.ts"]);
const MUST: Record<string, string> = { frequency: "home_frequency", average_amount: "home_average", next_date: "home_next", active: "home_active" };

const files: string[] = [];
const walk = (d: string) => { for (const f of readdirSync(d)) { const p = join(d, f); if (statSync(p).isDirectory()) walk(p); else if (/\.tsx?$/.test(f) && !/\.test\.ts$/.test(f)) files.push(p); } };
walk(ROOT);

let checked = 0;
const constOf = (src: string, name: string) => new RegExp("\\bconst " + name + "\\s*=\\s*([\"'`])([^\"'`]*)\\1").exec(src)?.[2];
const bad: string[] = [];
for (const p of files) {
  const rel = relative(ROOT, p).replaceAll("\\", "/");
  const src = readFileSync(p, "utf8");
  if (rel !== "lib/freq.ts" && /\{\s*WEEKLY\s*:/.test(src)) bad.push(`${rel}: keeps its own table of schedules; use lib/freq.ts`);
  if (!/from\(\s*["']recurring["']\s*\)/.test(src) || BANK_SIDE.has(rel)) continue;
  // Column lists: what each .from("recurring") reads, the literal in its select() or the constant it names.
  const lists: string[] = [];
  for (const at of src.matchAll(/from\(\s*["']recurring["']\s*\)\s*\.select\(\s*(?:(["'`])((?:(?!\1)[^\\]|\\.)*)\1|(\w+)|([^)]*))/g)) {
    if (at[2] != null) lists.push(at[2].replace(/\$\{(\w+)\}/g, (_, n) => constOf(src, n) ?? ""));
    else if (at[3]) lists.push(constOf(src, at[3]) ?? "");
    else bad.push(`${rel}: can't read the columns in select(${at[4]}); give it a literal or a constant`);
  }
  // A helper that takes the columns as an argument (recurring page: q(SEL)) is covered by its constant.
  for (const c of src.matchAll(/\bconst (SEL|REC)\b\s*=\s*(["'`])([^"'`]*)\2/g)) lists.push(c[3]);
  for (const list of lists.filter((l) => /\w/.test(l) && !/^id$/.test(l.trim()))) {
    checked++;
    // The bank's last charge only tells whether it stopped; a schedule you set overrides that, so read both together.
    if (/(^|,)\s*last_date\s*(,|$)/.test(list) && !/vouched:home_vouched/.test(list)) bad.push(`${rel}: reads last_date without vouched:home_vouched, so a schedule you set could look stopped`);
    const cols = list.replace(/\([^()]*\)/g, (x) => x.replace(/,/g, ";")).split(",").map((c) => c.trim());
    for (const c of cols) {
      const [alias, src2] = c.includes(":") ? c.split(":") : [c, c];
      const col = (src2 ?? "").split("(")[0].trim();
      // Raw "active" is fine next to ended_on: that reader ends it on the day itself (the calendar, for past months).
      if (alias === "active" && col === "active" && /(^|,)\s*ended_on\s*(,|$)/.test(list)) continue;
      if (alias in MUST && col !== MUST[alias]) bad.push(`${rel}: "${c}" reads the bank's ${alias}; use ${alias}:${MUST[alias]}`);
      // home_category is a computed relationship (setof categories): read bare, PostgREST drops every charge with no
      // category (0.4.6's taper lost them all, so repeat bills counted as spending and the 0.4.9 alert fired on rent).
      if (col === "home_category" && !/\(/.test(src2 ?? "")) bad.push(`${rel}: "${c}" reads home_category without (...): charges with no category vanish; use category:home_category(id)`);
      if (col === "categories" && alias.startsWith("category")) bad.push(`${rel}: "${c}" reads the bank's category; use category:home_category(...)`);
    }
  }
  for (const f of src.matchAll(/\.(eq|gte|lte|gt|lt|order|neq|in)\(\s*["'](frequency|next_date|average_amount|category_id|active)["']/g))
    bad.push(`${rel}: .${f[1]}("${f[2]}") filters on the bank's column; use its home_* twin`);
  for (const f of src.matchAll(/\.(gte|lte|gt|lt)\(\s*["']home_next["']/g))
    bad.push(`${rel}: .${f[1]}("home_next") picks its own upcoming window; use loadUpcoming (lib/bills-calendar-load.ts)`);
}
assert.deepEqual(bad, [], `\n${bad.join("\n")}`);
assert.ok(checked >= 9, `only ${checked} column lists found: the scan has gone blind`);

console.log(`recurring reads ok (${checked} column lists use your numbers)`);
