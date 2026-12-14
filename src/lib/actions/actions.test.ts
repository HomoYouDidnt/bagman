// node --no-warnings src/lib/actions/actions.test.ts
// 1. Parity: every place the app's screens change something maps to an action in catalog.ts (or is listed below as the
//    app's own housekeeping, with why). A new button that writes and isn't in the list fails here.
// 2. Every action Ask Bagman can run has code in act.ts, and every action the app calls exists.
// 3. What Ask Bagman may propose: unknown actions, extra fields and chained deletes are dropped.
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, basename } from "node:path";
import { ACTIONS, ACTION, check, proposals, actionsPrompt } from "./catalog.ts";

const root = join(import.meta.dirname, "../../..");
const files = (dir: string): string[] => readdirSync(dir).flatMap((f) => {
  const p = join(dir, f);
  return statSync(p).isDirectory() ? (p.includes(`${join("src", "app", "api")}`) ? [] : files(p)) : /\.tsx?$/.test(f) && !/\.test\.tsx?$/.test(f) ? [p] : [];
});
const screens = [...files(join(root, "src/components")), ...files(join(root, "src/app"))];

// What the app writes without the person asking, with why it isn't an action.
const INTERNAL: Record<string, string> = {
  "POST /api/assistant": "sends a chat message to Ask Bagman",
  "debt/page.tsx rpc:match_loan_payments": "matches new bank payments to hand-added loans when Debt opens, as every sync does",
  "(app)/page.tsx rpc:fx_missing": "reads only",
  "transactions/page.tsx rpc:txn_totals": "reads only",
};

type Site = { key: string; file: string };
const found: Site[] = [];
const acted: { id: string; file: string }[] = [];
for (const f of screens) {
  const src = readFileSync(f, "utf8");
  // A page is named by its folder: "debt/page.tsx".
  const file = /^(page|layout)\.tsx$/.test(basename(f)) ? `${basename(join(f, ".."))}/${basename(f)}` : basename(f);
  const add = (key: string) => found.push({ key, file: relative(root, f) });
  // table writes: .from("t") ... .insert/.update/.upsert/.delete( in the same statement
  for (const m of src.matchAll(/\.from\("(\w+)"\)((?:(?!;\s*\n)[\s\S]){0,240}?)\.(insert|update|upsert|delete)\(/g)) add(`${file} ${m[1]}`);
  // a table held in a variable: const db = createClient().from("planned"); db.update(...)
  for (const m of src.matchAll(/const (\w+) = (?:createClient\(\)|\w+\(\))\.from\("(\w+)"\)/g))
    if (new RegExp(`\\b${m[1]}\\.(insert|update|upsert|delete)\\(`).test(src)) add(`${file} ${m[2]}`);
  for (const m of src.matchAll(/\.rpc\("(\w+)"/g)) add(`${file} rpc:${m[1]}`);
  if (/\bupdateMeta\(/.test(src.replace(/import[^;]*updateMeta[^;]*;/g, ""))) add(`${file} meta`);
  for (const m of src.matchAll(/fetch\(\s*["'`](\/api\/[\w/-]+)[^)]*?\{[^}]*method:\s*"POST"/g)) add(`POST ${m[1]}`);
  for (const m of src.matchAll(/\bact\(\s*"([\w.]+)"|<ActButton[^>]*\baction="([\w.]+)"/g)) acted.push({ id: m[1] ?? m[2], file: relative(root, f) });
}
const mapped = new Map<string, string>();
for (const a of ACTIONS) for (const u of a.ui) mapped.set(u, a.id);
const missing = [...new Set(found.map((s) => s.key))].filter((k) => !mapped.has(k) && !(k in INTERNAL));
assert.deepEqual(missing, [], `These screens change something that no action in lib/actions/catalog.ts covers (add it, with what Ask Bagman may do):\n${missing.map((k) => `  ${k} (${found.find((s) => s.key === k)!.file})`).join("\n")}`);
const stale = [...mapped.keys()].filter((k) => !found.some((s) => s.key === k));
assert.deepEqual(stale, [], `catalog.ts lists screens that no longer write that: ${stale.join(", ")}`);
for (const a of acted) assert.ok(ACTION.has(a.id), `${a.file} calls act("${a.id}"), which isn't in catalog.ts`);
assert.ok(acted.length >= 3, "the scan found no act() calls");
assert.ok(found.length > 40, `found only ${found.length} write sites: the scan broke`);

// Every runnable action has its code; nothing in act.ts runs that the catalog doesn't name.
const actSrc = readFileSync(join(import.meta.dirname, "act.ts"), "utf8");
const runs = [...actSrc.slice(actSrc.indexOf("const RUN")).matchAll(/^ {2}"([\w.]+)": async/gm)].map((m) => m[1]);
assert.deepEqual(ACTIONS.filter((a) => a.ai === "run").map((a) => a.id).sort(), [...runs].sort(), "act.ts and catalog.ts disagree on what Ask Bagman can run");
for (const a of ACTIONS) {
  assert.ok(a.tier !== "typed" || a.word || a.ai === "open", `${a.id}: a typed action needs its word`);
  assert.ok(a.ai !== "block" || a.block, `${a.id}: which card?`);
  assert.equal(typeof a.describe({}), "string");
}
// Deleting, unlinking, keys, the AI's own access and wiping data are never something Ask Bagman can press.
for (const id of ["bank.link", "bank.unlink", "keys.set", "ai.settings", "data.clear", "mail.connect"]) assert.equal(ACTION.get(id)!.ai, "open", id);
for (const id of ["account.delete", "transaction.delete"]) assert.equal(ACTION.get(id)!.tier, "typed", id);

// What Ask Bagman may propose.
assert.equal(check({ action: "recurring.cancel", args: { stream: "Ironhaus Gym" } }).ok, true);
assert.equal(check({ action: "recurring.cancel", args: { stream: "Ironhaus Gym", confirm: "DELETE" } }).ok, false, "unknown fields are refused");
assert.equal(check({ action: "recurring.cancel", args: { stream: "x" }, confirm: "DELETE" }).ok, false, "a proposal can't carry a confirm");
assert.equal(check({ action: "data.wipe_everything", args: {} }).ok, false);
assert.equal(check({ action: "calendar.add_once", args: { name: "Car registration", amount: -5, date: "2027-01-03" } }).ok, false);
assert.equal(check({ action: "recurring.edit", args: { stream: "Gym" } }).ok, false, "an edit has to change something");
{
  const p = proposals([{ action: "account.delete", args: { account: "Old cash jar" } }, { action: "recurring.cancel", args: { stream: "Gym" } }]);
  assert.equal(p.run.length, 0, "a delete is never chained with anything");
  const q = proposals([{ action: "account.delete", args: { account: "Old cash jar" } }]);
  assert.equal(q.run.length, 1);
  const r = proposals([{ action: "data.clear", args: {} }, { action: "bank.unlink", args: {} }]);
  assert.equal(r.run.length, 0, "wiping data and unlinking only ever open their screen");
  assert.deepEqual(r.open.map((d) => d.id), ["data.clear", "bank.unlink"]);
  assert.equal(proposals("not a list").run.length, 0);
  assert.equal(proposals(Array.from({ length: 9 }, () => ({ action: "payment.skip", args: { item: "Gym", date: "2027-01-01" } }))).run.length, 5, "at most five at once");
}
const prompt = actionsPrompt();
for (const a of ACTIONS.filter((x) => x.ai === "run")) assert.ok(prompt.includes(a.id), a.id);
assert.ok(!/secret|token|key=/i.test(prompt));
console.log(`actions ok (${found.length} write sites, ${ACTIONS.length} actions)`);
