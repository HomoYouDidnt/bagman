// An account you switch off ("Include in totals", accounts.included) is out of every total, forecast, calendar,
// question and AI answer (migration 0048). 0.4.8 fixed a dozen readers that forgot: a $14.99 charge on an account
// switched off still showed on Home, the calendar and the Transactions totals. 0.5.2's review found more: a fund could
// count a switched-off account's balance, a loan counted its payments, Ask Bagman listed its balance and holdings, and
// the receipt matchers pinned receipts on its charges. This test makes forgetting fail, for every table that carries
// an account's money.
// Every read in src must do one of:
//   transactions           .eq("tracked", true)                      (the row's account is switched on)
//   recurring              .eq("home_active", true) or .eq("home_tracked", true)   (home_active includes tracked)
//   accounts               .eq("included", true)
//   holdings               .eq("tracked", true) (migration 0052) or .eq("account.included", true)
//   loan_payments          .eq("transaction.tracked", true)
//   investment_transactions .eq("account.included", true)
//   funds                  only through loadFunds (lib/funds-load.ts), which counts $0 from a switched-off account
//   any of them            a comment "every account: <why>" on one of the 3 lines above, for a reader that shows or
//                          matches every row on purpose (the Transactions list, the CSV, rules) or reads no money.
// .from(name) with a variable is checked too when the name resolves to a string (or a list of them) in the file.
// Writes (update, insert, upsert, delete) and the files that save what the bank sends are not reads of money.
// Run: node --no-warnings src/lib/tracked-reads.test.ts
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = join(import.meta.dirname, "..");
// Files that never read money for a total, each with why it must see every account:
const SKIP: Record<string, string> = {
  "lib/sync.ts": "saves and merges what the bank sends, for every account it sends",
  "lib/fx.ts": "fetches exchange rates for every currency any account holds, so a switched-on account never lacks one",
  "lib/affirm-sync.ts": "saves Affirm's mail onto the hand-added loans it belongs to",
  "app/api/demo-bank/route.ts": "writes practice data",
  "lib/llm/gate.ts": "the AI's name masking has to know every name it hides, a switched-off account's too",
};

// Files that add up your money, match receipts to your charges or answer Ask Bagman: every read there counts, so an
// "every account" comment can't excuse one. (0.5.2: the taper, the typical month and cash took the date your history
// starts from every account, so a switched-off account's older rows stretched the baseline; the receipt and Amazon
// matchers pinned receipts on its charges.)
const NO_MARK = /^lib\/(taper-load|data|cash|cash-forecast-load|left-this-month-load|bills-calendar-load|funds-load|plan-facts|invest|amazon-sync|receipt-sync)\.ts$|^lib\/llm\//;

const files: string[] = [];
const walk = (d: string) => { for (const f of readdirSync(d)) { const p = join(d, f); if (statSync(p).isDirectory()) walk(p); else if (/\.tsx?$/.test(f) && !/\.test\.ts$/.test(f)) files.push(p); } };
walk(ROOT);

// The method chain that follows .from("x"): every .name(args) up to the first thing that isn't one.
export function chainAt(src: string, i: number) {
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

const eqTrue = (col: string) => new RegExp(`\\.eq\\(\\s*["']${col.replace(".", "\\.")}["']\\s*,\\s*true\\s*\\)`);
// Asking for only the switched-off ones (to name them and say why they don't count) is on purpose too.
const eqFalse = (col: string) => new RegExp(`\\.eq\\(\\s*["']${col.replace(".", "\\.")}["']\\s*,\\s*false\\s*\\)`);
type Rule = { ok: (chain: string, rel: string) => boolean; want: string };
const RULES: Record<string, Rule> = {
  transactions: { ok: (c) => eqTrue("tracked").test(c), want: '.eq("tracked", true)' },
  recurring: { ok: (c) => eqTrue("home_active").test(c) || eqTrue("home_tracked").test(c), want: '.eq("home_tracked", true) or .eq("home_active", true)' },
  accounts: { ok: (c) => eqTrue("included").test(c), want: '.eq("included", true)' },
  holdings: { ok: (c) => eqTrue("tracked").test(c) || eqTrue("account.included").test(c), want: '.eq("tracked", true)' },
  loan_payments: { ok: (c) => eqTrue("transaction.tracked").test(c), want: '.eq("transaction.tracked", true)' },
  investment_transactions: { ok: (c) => eqTrue("account.included").test(c), want: '.eq("account.included", true)' },
  funds: { ok: (_c, rel) => rel === "lib/funds-load.ts", want: "loadFunds (lib/funds-load.ts)" },
};
const TABLES = Object.keys(RULES);

/** What .from(x) reads: a string, a list of strings (a loop over tables), or null when the file doesn't say. */
export function tablesOf(src: string, arg: string, at: number): string[] | null {
  const lit = /^\s*["'`](\w+)["'`]\s*$/.exec(arg);
  if (lit) return [lit[1]];
  const id = /^\s*([A-Za-z_$][\w$]*)\s*$/.exec(arg)?.[1];
  if (!id) return null;
  const before = src.slice(0, at);
  // the nearest `const id = "x"` / `let id = "x"` / `for (const id of ["a", "b"])` / `const id of NAMES` before it
  const decl = [...before.matchAll(new RegExp(`(?:const|let|var)\\s+${id}\\s*(=|of)\\s*([^;\\n)]+)`, "g"))].at(-1);
  if (!decl) return null;
  const rhs = decl[2].trim();
  const strs = (s: string) => [...s.matchAll(/["'`](\w+)["'`]/g)].map((m) => m[1]);
  if (decl[1] === "=" && /^["'`]\w+["'`]$/.test(rhs)) return strs(rhs);
  if (decl[1] === "of" && rhs.startsWith("[")) return strs(rhs);
  if (decl[1] === "of" && /^[A-Za-z_$][\w$]*$/.test(rhs)) {
    const list = new RegExp(`(?:const|let)\\s+${rhs}\\s*=\\s*\\[([^\\]]*)\\]`).exec(src);
    return list ? strs(list[1]) : null;
  }
  return null;
}

/** Every read in one file that keeps a switched-off account's money in, as "line: what's wrong". */
export function badReads(src: string, rel: string) {
  const bad: string[] = [];
  let checked = 0, marked = 0;
  for (const m0 of src.matchAll(/\.from\(/g)) {
    // the argument, up to its own closing paren
    let j = m0.index! + m0[0].length, depth = 1;
    for (; j < src.length && depth; j++) if (src[j] === "(") depth++; else if (src[j] === ")") depth--;
    const m = Object.assign([src.slice(m0.index!, j), src.slice(m0.index! + m0[0].length, j - 1)], { index: m0.index! });
    const chain = chainAt(src, j);
    if (/^\s*\.(update|insert|upsert|delete)\(/.test(chain)) continue;
    const tables = tablesOf(src, m[1], m.index!);
    const line = src.slice(0, m.index).split("\n").length;
    const above = src.split("\n").slice(Math.max(0, line - 4), line).join("\n");
    const marker = /every account: \S/.test(above);
    if (!tables) {
      // .from(something) the file doesn't name: a storage bucket or a table in a variable. Only a write is fine.
      if (/^\s*\.(select|rpc)\(/.test(chain) && !marker && !/storage\./.test(src.slice(Math.max(0, m.index! - 40), m.index))) bad.push(`${rel}:${line} reads .from(${m[1].trim()}), a table this check can't name: use a string, or say "every account: why"`);
      continue;
    }
    for (const t of tables.filter((x) => TABLES.includes(x))) {
      checked++;
      // In a file that adds up money only a list of loan payments' ids (to leave them out of spending) can be marked.
      if (marker && (!NO_MARK.test(rel) || t === "loan_payments")) { marked++; continue; }
      if (t === "accounts" && eqFalse("included").test(chain)) continue;
      if (t === "transactions" && eqFalse("tracked").test(chain)) continue;
      if (!RULES[t].ok(chain, rel)) bad.push(`${rel}:${line} reads ${t} without ${RULES[t].want} (or an "every account: why" comment above it)`);
    }
  }
  return { bad, checked, marked };
}

const bad: string[] = [];
let checked = 0, marked = 0;
for (const p of files) {
  const rel = relative(ROOT, p).replaceAll("\\", "/");
  if (rel in SKIP) continue;
  const r = badReads(readFileSync(p, "utf8"), rel);
  bad.push(...r.bad);
  checked += r.checked;
  marked += r.marked;
}
assert.deepEqual(bad, [], `\n${bad.join("\n")}`);
// The scan itself: it must find the readers it's meant to guard, and the chain reader must see a filter past a line break.
assert.ok(checked >= 90, `only ${checked} reads found: the scan has gone blind`);
const probe = 'x.from("transactions").select("a, b(c)").eq("user_id", u)\n    .or("name.ilike.*(x)*").eq("tracked", true).order("id"); y.eq("tracked", true)';
assert.match(chainAt(probe, probe.indexOf(")") + 1), /\.eq\("tracked", true\)\.order\("id"\)$/);
assert.doesNotMatch(chainAt('a.from("transactions").select("x"); b.eq("tracked", true)', 22), /tracked/, "a filter after the statement doesn't count");
// Counter-examples, one per rule: each must be caught, and its fix must pass.
const one = (src: string, rel = "lib/x.ts") => badReads(src, rel).bad.length;
assert.equal(one('db.from("accounts").select("id, balance").eq("type", "depository")'), 1, "a fund's account list from every account");
assert.equal(one('db.from("accounts").select("id, balance").eq("included", true)'), 0);
assert.equal(one('db.from("holdings").select("value, account:accounts(name)")'), 1, "Ask Bagman's holdings from every account");
assert.equal(one('db.from("holdings").select("value").eq("tracked", true)'), 0);
assert.equal(one('db.from("loan_payments").select("account_id, transaction:transactions(amount)")'), 1);
assert.equal(one('db.from("investment_transactions").select("amount")'), 1);
assert.equal(one('db.from("funds").select("*")'), 1, "funds read outside loadFunds");
assert.equal(one('db.from("funds").select("*")', "lib/funds-load.ts"), 0);
assert.equal(one('const t = "accounts";\nawait db.from(t).select("id")'), 1, "a table in a variable is still a read");
assert.equal(one('for (const t of ["holdings", "budgets"]) await db.from(t).select("id")'), 1);
assert.equal(one('const T = ["holdings", "budgets"];\nfor (const t of T) await db.from(t).select("id")'), 1);
assert.equal(one('for (const t of TABLES) await db.from(t).delete().eq("user_id", u)'), 0, "a write is fine");
assert.equal(one('await db.from(pick()).select("id")'), 1, "a table the check can't name, read: flagged");
assert.equal(one('// every account: names only, to say why\ndb.from("accounts").select("name")'), 0);
assert.equal(one('db.from("accounts").select("name").eq("included", false)'), 0, "only the switched-off ones, to name them");
assert.equal(one('// every account: only the date your history starts\ndb.from("transactions").select("date").order("date").limit(1)', "lib/taper-load.ts"), 1,
  "a file that adds up your money can't excuse a read");

console.log(`tracked reads ok (${checked} reads: ${checked - marked} keep switched-off accounts out, ${marked} show every account on purpose)`);
