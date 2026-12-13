// The one-time carry-over of rules and hand-added loans from the old install. Throwaway rows only.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { mkdtempSync, rmSync, chmodSync, mkdirSync, writeFileSync, existsSync, readFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { execFileSync } = require("node:child_process");
const { startDb } = require("../lib/db.cjs");
const { runCarryOver, parse } = require("../lib/carry-over.cjs");

const root = join(__dirname, "..", "..");
let dir, db;
const uid = "dddddddd-0000-0000-0000-000000000004";
const q = async (sql, args) => (await db.pool.query(sql, args)).rows;
const cat = async (key) => (await q("select id from public.categories where key = $1 and user_id is null", [key]))[0].id;
const catOf = async (name) => (await q("select c.key from public.transactions t join public.categories c on c.id = t.category_id where t.name = $1", [name]))[0]?.key;

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "bagman-carry-"));
  chmodSync(dir, 0o777);
  db = await startDb({ dir: join(dir, "db"), port: 54396, password: "pw-carry", authenticatorPassword: "auth-pw" });
  execFileSync(process.execPath, ["desktop/test/fixtures/run-migrations.mjs"], { cwd: root, env: { ...process.env, SUPABASE_DB_URL: db.url }, stdio: "ignore" });
  await q("insert into auth.users (id, email) values ($1, 'd@bagman.test')", [uid]);
  const [item] = await q("insert into public.plaid_items (user_id, plaid_item_id, institution_name) values ($1, 'item-test', 'Test Bank') returning id", [uid]);
  const [acct] = await q("insert into public.accounts (user_id, item_id, plaid_account_id, name, type, subtype, current_balance) values ($1, $2, 'acct-test', 'Checking', 'depository', 'checking', 500) returning id", [uid, item.id]);
  const tx = (name, amount, date, key) => q(
    "insert into public.transactions (user_id, account_id, plaid_transaction_id, date, amount, name, category_id) select $1, $2, $3, $4, $5, $3, id from public.categories where key = $6 and user_id is null",
    [uid, acct.id, name, date, amount, key]);
  await tx("AMAZON MKTPL order", 22.26, "2026-11-20", "GENERAL_MERCHANDISE");
  await tx("Amazon Prime", 14.99, "2026-11-12", "ENTERTAINMENT");
  await tx("Discord Nitro", 9.99, "2026-11-10", "SUBSCRIPTION");
  await tx("Affirm Pay 1", 42.15, "2026-12-16", "GENERAL_SERVICES");
  await tx("Affirm Pay 2", 42.15, "2026-11-16", "GENERAL_SERVICES");
  await tx("ATM CASH DEPOSIT", -100, "2026-11-02", "INCOME");
});
after(async () => {
  await db?.stop();
  rmSync(dir, { recursive: true, force: true });
});

const file = {
  rules: [
    { match: "Amazon", category_key: "ENTERTAINMENT", direction: "out", created_at: "2026-12-01T18:16:51Z" },
    { match: "Discord", category_key: "ENTERTAINMENT", direction: "out", created_at: "2026-12-01T18:16:52Z" },
    { match: "Amazon Prime", category_key: "GENERAL_MERCHANDISE", direction: "out", created_at: "2026-12-01T18:18:23Z" },
    { match: "Affirm", category_key: "LOAN_PAYMENTS", direction: "out", created_at: "2026-12-01T18:16:50Z" },
    { match: "ATM CASH DEPOSIT", category_key: "TRANSFER_IN", direction: null, created_at: "2026-12-01T16:42:51Z" },
    { match: "Nowhere", category_key: "NO_SUCH_KEY", direction: null },
  ],
  loans: [{ name: "Affirm", subtype: "other", current_balance: 84.3, apr: 29.98, debt_payment: 42.15, original_amount: 505.8, pay_match: "affirm", pay_day: 17, owed_as_of: "2026-12-01" }],
  keep_categories: ["SUBSCRIPTION"],
};

test("a bad file changes nothing and stays", async () => {
  assert.throws(() => parse({ rules: [{ match: "", category_key: "X" }] }));
  assert.throws(() => parse({ loans: [{ name: "Affirm", current_balance: -1, owed_as_of: "2026-12-01" }] }));
  mkdirSync(join(dir, "data", "import"), { recursive: true });
  writeFileSync(join(dir, "data", "import", "carry-over.json"), JSON.stringify({ rules: [{ match: "x", category_key: "Y", direction: "sideways" }] }));
  assert.equal(await runCarryOver(db.pool, join(dir, "data")), null);
  assert.ok(existsSync(join(dir, "data", "import", "carry-over.json")));
  assert.equal((await q("select count(*)::int n from public.rules"))[0].n, 0);
});

test("rules and loans come over once, past transactions follow the rules, kept categories stay", async () => {
  writeFileSync(join(dir, "data", "import", "carry-over.json"), JSON.stringify(file));
  const r = await runCarryOver(db.pool, join(dir, "data"));
  assert.equal(r.rules_added, 5);
  assert.deepEqual(r.rules_no_category, ["Nowhere"]);
  assert.equal(await catOf("AMAZON MKTPL order"), "ENTERTAINMENT");
  assert.equal(await catOf("Amazon Prime"), "GENERAL_MERCHANDISE"); // the newer rule wins
  assert.equal(await catOf("Discord Nitro"), "SUBSCRIPTION"); // kept
  assert.equal(await catOf("ATM CASH DEPOSIT"), "TRANSFER_IN");
  assert.equal(await catOf("Affirm Pay 1"), "LOAN_PAYMENTS");
  assert.equal(r.transactions_kept, 1);
  assert.equal(r.transactions_recategorized, 5);
  assert.equal(r.loans_added, 1);
  assert.equal(r.loan_payments_matched, 1); // only the payment after "still owed" was typed
  const [loan] = await q("select public.balance(a) as owed, owed_as_of::text from public.accounts a where manual");
  assert.equal(Number(loan.owed), 42.15);
  assert.equal(loan.owed_as_of, "2026-12-01");
  assert.ok(!existsSync(join(dir, "data", "import", "carry-over.json")));
  assert.equal(JSON.parse(readFileSync(join(dir, "data", "import", "carry-over.result.json"), "utf8")).rules_added, 5);
});

test("running it again adds nothing", async () => {
  writeFileSync(join(dir, "data", "import", "carry-over.json"), JSON.stringify(file));
  const r = await runCarryOver(db.pool, join(dir, "data"));
  assert.equal(r.rules_added, 0);
  assert.equal(r.rules_already_there, 5);
  assert.equal(r.loans_added, 0);
  assert.equal(r.transactions_recategorized, 0);
  assert.equal((await q("select count(*)::int n from public.accounts where manual"))[0].n, 1);
});
