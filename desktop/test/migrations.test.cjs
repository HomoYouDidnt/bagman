// Bagman's own migrations, every one, on the app's own Postgres with the desktop's Supabase stand-ins.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { mkdtempSync, rmSync, chmodSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { execFileSync } = require("node:child_process");
const { startDb } = require("../lib/db.cjs");

const root = join(__dirname, "..", "..");
let dir, db;
before(async () => {
  dir = mkdtempSync(join(tmpdir(), "bagman-mig-"));
  chmodSync(dir, 0o777);
  db = await startDb({ dir: join(dir, "db"), port: 54393, password: "pw-mig", authenticatorPassword: "auth-pw" });
});
after(async () => {
  await db?.stop();
  rmSync(dir, { recursive: true, force: true });
});

const migrate = () =>
  execFileSync(process.execPath, ["desktop/test/fixtures/run-migrations.mjs"], { cwd: root, env: { ...process.env, SUPABASE_DB_URL: db.url }, encoding: "utf8" });

test("all migrations apply, and a second run has nothing to do", async () => {
  const out = migrate();
  const files = require("node:fs").readdirSync(join(root, "supabase", "migrations")).filter((f) => f.endsWith(".sql"));
  const { rows } = await db.pool.query("select count(*)::int as n from public.schema_migrations");
  assert.equal(rows[0].n, files.length, out);
  migrate();
  assert.equal((await db.pool.query("select count(*)::int as n from public.schema_migrations")).rows[0].n, files.length);
});

test("row security: a signed-in user sees only their own rows; anon sees none", async () => {
  const c = await db.pool.connect();
  const a = "aaaaaaaa-0000-0000-0000-000000000001", b = "bbbbbbbb-0000-0000-0000-000000000002";
  try {
    await c.query("insert into auth.users (id, email) values ($1, 'a@bagman.test'), ($2, 'b@bagman.test') on conflict do nothing", [a, b]);
    await c.query("insert into public.categories (user_id, key, label, icon, color, kind) values ($1, 'b_only', 'B only', 'x', '#000', 'spend') on conflict do nothing", [b]);
    await c.query("begin");
    await c.query("set local role authenticated");
    await c.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: a, role: "authenticated" })]);
    const mine = await c.query("select user_id from public.categories");
    assert.ok(mine.rows.length > 0);
    assert.ok(mine.rows.every((r) => r.user_id === a || r.user_id === null)); // built-in categories are shared
    await c.query("rollback");
    await c.query("begin");
    await c.query("set local role anon");
    const none = await c.query("select count(*)::int as n from public.categories").catch((e) => ({ rows: [{ n: e.code === "42501" ? 0 : -1 }] }));
    assert.equal(none.rows[0].n, 0);
    await c.query("rollback");
    // home_balance is for signed-in users only, like on Supabase
    const g = await c.query("select has_function_privilege('anon', 'public.home_balance(public.accounts)', 'execute') as anon, has_function_privilege('authenticated', 'public.home_balance(public.accounts)', 'execute') as authd").catch(() => null);
    if (g) assert.deepEqual(g.rows[0], { anon: false, authd: true });
  } finally {
    c.release();
  }
});

test("0036 moves the built-in sign-in and found charges to Bagman's names, rows still theirs", async () => {
  const u = "dddddddd-0000-0000-0000-000000000036";
  await db.pool.query("insert into auth.users (id, email) values ($1, 'me@' || 'broke.local')", [u]);
  await db.pool.query(
    `insert into public.recurring (user_id, plaid_stream_id, merchant_name, frequency, average_amount)
     values ($1, 'broke' || ':out:netflix', 'Netflix', 'MONTHLY', 15.49), ($1, 'broke' || ':out:spotify', 'Spotify', 'MONTHLY', 11.99),
            ($1, 'bagman:out:spotify', 'Spotify', 'MONTHLY', 11.99), ($1, 'plaid-stream-1', 'Rent', 'MONTHLY', 1500)`, [u]);
  await db.pool.query("delete from public.schema_migrations where name like '0036%'");
  migrate();
  const { rows } = await db.pool.query("select id, email from auth.users where id = $1", [u]);
  assert.deepEqual(rows, [{ id: u, email: "me@bagman.local" }]);
  const ids = (await db.pool.query("select plaid_stream_id from public.recurring where user_id = $1 order by 1", [u])).rows.map((r) => r.plaid_stream_id);
  assert.deepEqual(ids, ["bagman:out:netflix", "bagman:out:spotify", "plaid-stream-1"]);
  migrate(); // and again: nothing changes
  assert.equal((await db.pool.query("select count(*)::int n from public.recurring where user_id = $1", [u])).rows[0].n, 3);
});

test("0037: a loan the Gmail reader keeps up to date takes what's owed from it alone; the sign-in table is server-only", async () => {
  const u = "eeeeeeee-0000-0000-0000-000000000037";
  const q = (sql, args) => db.pool.query(sql, args);
  await q("insert into auth.users (id, email) values ($1, 'gmail@bagman.test')", [u]);
  const acct = async (name, extra = {}) => (await q(
    `insert into public.accounts (user_id, name, type, manual, current_balance, owed_as_of, pay_match, debt_payment, affirm_loan_id)
     values ($1, $2, $3, true, $4, '2026-12-01', $5, $6, $7) returning id`,
    [u, name, extra.type ?? "loan", extra.balance ?? 100, extra.match ?? "affirm", extra.pay ?? 20, extra.loan ?? null])).rows[0].id;
  const checking = await acct("Checking", { type: "depository", match: null, pay: null });
  const plain = await acct("Affirm: by hand"), read = await acct("Affirm: from mail", { loan: "QX7P-2LMA" });
  for (const [i, loan] of [[1, plain], [2, read]]) {
    const t = (await q("insert into public.transactions (user_id, account_id, plaid_transaction_id, date, amount, name) values ($1, $2, $3, '2026-12-05', 20, 'AFFIRM PAYMENT') returning id", [u, checking, `t37-${i}`])).rows[0].id;
    await q("insert into public.loan_payments (transaction_id, account_id, user_id) values ($1, $2, $3)", [t, loan, u]);
  }
  const bal = async (id) => Number((await q("select public.balance(a) as b from public.accounts a where id = $1", [id])).rows[0].b);
  assert.equal(await bal(plain), 80, "a hand-kept loan: less the bank payment");
  assert.equal(await bal(read), 100, "a mail-kept loan: the bank payment is already in what the emails say");
  // One account per plan.
  await assert.rejects(acct("Affirm: twice", { loan: "QX7P-2LMA" }), /accounts_affirm_loan/);

  const c = await db.pool.connect();
  try {
    await q("insert into public.gmail_link (user_id, box) values ($1, 'v1.x.y.z')", [u]);
    await q("insert into public.affirm_plans (user_id, loan_id, status, remaining) values ($1, 'QX7P-2LMA', 'open', 100)", [u]);
    // Each check in its own transaction, as the signed-in user: a refused query ends the transaction it's in.
    const asUser = async (sql, args) => {
      await c.query("begin");
      try {
        await c.query("set local role authenticated");
        await c.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: u, role: "authenticated" })]);
        return await c.query(sql, args);
      } finally {
        await c.query("rollback");
      }
    };
    await assert.rejects(asUser("select box from public.gmail_link"), (e) => e.code === "42501", "not even the user reads the sealed sign-in");
    assert.equal((await asUser("select count(*)::int n from public.affirm_plans")).rows[0].n, 1);
    await assert.rejects(asUser("update public.affirm_plans set remaining = 0"), (e) => e.code === "42501");
    await assert.rejects(asUser("update public.accounts set affirm_loan_id = 'X' where id = $1", [plain]), (e) => e.code === "42501");
  } finally {
    c.release();
  }
});

test("0038: a car loan's own rows (payment, principal, interest) aren't income; the checking side stays a loan payment", async () => {
  const u = "eeeeeeee-0000-0000-0000-000000000038";
  const q = (sql, args) => db.pool.query(sql, args);
  await q("insert into auth.users (id, email) values ($1, 'car@bagman.test')", [u]);
  const acct = async (name, type) => (await q("insert into public.accounts (user_id, name, type) values ($1, $2, $3) returning id", [u, name, type])).rows[0].id;
  const checking = await acct("Checking", "depository"), car = await acct("Car loan", "loan");
  const cat = async (key) => (await q("select id from public.categories where user_id is null and key = $1", [key])).rows[0]?.id ?? null;
  const [income, loanPay] = [await cat("INCOME"), await cat("LOAN_PAYMENTS")];
  let n = 0;
  const tx = (account, amount, name, category) => q("insert into public.transactions (user_id, account_id, plaid_transaction_id, date, amount, name, category_id) values ($1, $2, $3, '2026-11-26', $4, $5, $6)",
    [u, account, `t38-${++n}`, amount, name, category]);
  await tx(checking, -1500, "PAYROLL", income);
  await tx(checking, 400, "BANK LOAN PAYMENT", loanPay);
  await tx(car, -400, "PAYMENT", loanPay);
  await tx(car, -310, "PRINCIPAL", income); // as the old rule filed it
  await tx(car, -90, "INTEREST", null);
  const c = await db.pool.connect();
  try {
    const asUser = async (sql, args) => {
      await c.query("begin");
      try {
        await c.query("set local role authenticated");
        await c.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: u, role: "authenticated" })]);
        return (await c.query(sql, args)).rows;
      } finally {
        await c.query("rollback");
      }
    };
    const [m] = await asUser("select sum(income)::float income, sum(spend)::float spend from public.money_rows('2026-11-01', '2026-11-30')");
    assert.deepEqual(m, { income: 1500, spend: 0 }, "pay only; the loan's split isn't income and the payment isn't spend");
    const [all] = await asUser("select money_in::float, money_out::float from public.txn_totals(start_date => '2026-11-01')");
    assert.deepEqual(all, { money_in: 1500, money_out: 0 });
    const [onCar] = await asUser("select money_in::float from public.txn_totals(acct => $1)", [car]);
    assert.equal(onCar.money_in, 400, "picking the loan shows its own rows (payment row is a transfer)");
    // Recurring "income" on the loan or a card goes; real pay and the checking side's bill stay.
    const card = await acct("Card", "credit");
    const stream = (account, name, income) => q("insert into public.recurring (user_id, plaid_stream_id, account_id, merchant_name, frequency, average_amount, is_income) values ($1, $2, $3, $4, 'MONTHLY', 100, $5)",
      [u, `s38-${name}`, account, name, income]);
    await stream(car, "PRINCIPAL", true); await stream(card, "CARD PAYMENT", true); await stream(checking, "PAYROLL", true); await stream(checking, "ICPAYMENT", false);
    const sql = require("node:fs").readFileSync(join(root, "supabase/migrations/0038_loan_rows_not_cash.sql"), "utf8");
    await q(sql.slice(sql.indexOf("delete from public.recurring")));
    const left = (await q("select merchant_name from public.recurring where user_id = $1 order by 1", [u])).rows.map((r) => r.merchant_name);
    assert.deepEqual(left, ["ICPAYMENT", "PAYROLL"]);
  } finally {
    c.release();
  }
});

test("0039: receipts are the user's own; only the server adds one; a match must be the user's own charge", async () => {
  const u = "eeeeeeee-0000-0000-0000-000000000039", other = "eeeeeeee-0000-0000-0000-000000000040";
  const q = (sql, args) => db.pool.query(sql, args);
  await q("insert into auth.users (id, email) values ($1, 'r@bagman.test'), ($2, 'o@bagman.test')", [u, other]);
  const acct = async (who) => (await q("insert into public.accounts (user_id, name, type) values ($1, 'Checking', 'depository') returning id", [who])).rows[0].id;
  const txn = async (who, n) => (await q("insert into public.transactions (user_id, account_id, plaid_transaction_id, date, amount, name) values ($1, $2, $3, '2026-12-02', 21.2, 'LANTERN HW') returning id", [who, await acct(who), n])).rows[0].id;
  const mine = await txn(u, "t39-a"), theirs = await txn(other, "t39-b");
  const rid = (await q("insert into public.receipts (user_id, source, merchant, amount, receipt_date, files) values ($1, 'upload', 'Lantern', 21.2, '2026-12-01', $2) returning id",
    [u, JSON.stringify([{ file: `${"a".repeat(64)}.pdf`, name: "r.pdf", mime: "application/pdf", size: 8 }])])).rows[0].id;
  await assert.rejects(q("update public.receipts set transaction_id = $1 where id = $2", [theirs, rid]), /isn't yours/);
  const c = await db.pool.connect();
  const asUser = async (who, sql, args) => {
    await c.query("begin");
    try {
      await c.query("set local role authenticated");
      await c.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: who, role: "authenticated" })]);
      const r = (await c.query(sql, args)).rows;
      await c.query("commit");
      return r;
    } catch (e) {
      await c.query("rollback");
      throw e;
    }
  };
  try {
    assert.equal((await asUser(other, "select count(*)::int n from public.receipts")).at(0).n, 0, "someone else sees none");
    await assert.rejects(asUser(u, "insert into public.receipts (source, files) values ('upload', '[]')"), /permission denied/);
    await assert.rejects(asUser(u, "update public.receipts set files = '[]' where id = $1", [rid]), /permission denied/);
    await assert.rejects(asUser(u, "update public.receipts set transaction_id = $1 where id = $2", [theirs, rid]), /isn't yours/);
    await asUser(u, "update public.receipts set transaction_id = $1, matched = 'hand', tax = true where id = $2", [mine, rid]);
    assert.deepEqual((await q("select transaction_id, matched, tax from public.receipts where id = $1", [rid])).rows[0], { transaction_id: mine, matched: "hand", tax: true });
    await assert.rejects(asUser(u, "select * from public.receipt_mail"), /permission denied/);
    // The charge going away (a pending one replaced by the posted one) leaves the receipt, unmatched.
    await q("delete from public.transactions where id = $1", [mine]);
    assert.equal((await q("select transaction_id from public.receipts where id = $1", [rid])).rows[0].transaction_id, null);
    assert.equal((await asUser(u, "delete from public.receipts where id = $1 returning id", [rid])).length, 1);
  } finally {
    c.release();
  }
});

test("0040: a repeat payment found from now on waits for review, hidden; the user's answer and shown move together", async () => {
  const u = "eeeeeeee-0000-0000-0000-000000000041";
  const q = (sql, args) => db.pool.query(sql, args);
  await q("insert into auth.users (id, email) values ($1, 'cal@bagman.test')", [u]);
  const ins = async (name, extra = "") => (await q(`insert into public.recurring (user_id, plaid_stream_id, merchant_name, frequency, average_amount, is_income, active${extra ? ", cal_review" : ""})
    values ($1, $2, $2, 'MONTHLY', 10, false, true${extra ? ", $3" : ""}) returning id, active, cal_review`, extra ? [u, name, extra] : [u, name])).rows[0];
  const found = await ins("bagman:found");
  assert.deepEqual([found.active, found.cal_review], [false, "new"], "a sync's insert asks first, even if it says shown");
  const demo = await ins("demo", "yes");
  assert.deepEqual([demo.active, demo.cal_review], [true, "yes"]);
  // A sync re-finding it (upsert on the stream id) leaves it waiting and hidden.
  await q(`insert into public.recurring (user_id, plaid_stream_id, merchant_name, frequency, average_amount, is_income) values ($1, 'bagman:found', 'Found', 'MONTHLY', 12, false)
    on conflict (plaid_stream_id) do update set average_amount = excluded.average_amount`, [u]);
  assert.deepEqual((await q("select active, cal_review, average_amount::float a from public.recurring where id = $1", [found.id])).rows[0], { active: false, cal_review: "new", a: 12 });
  const loan = (await q("insert into public.accounts (user_id, name, type, manual, cal_review) values ($1, 'Affirm: Lamp', 'loan', true, 'new') returning id", [u])).rows[0].id;
  const c = await db.pool.connect();
  const asUser = async (sql, args) => {
    await c.query("begin");
    try {
      await c.query("set local role authenticated");
      await c.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: u, role: "authenticated" })]);
      const r = (await c.query(sql, args)).rows;
      await c.query("commit");
      return r;
    } catch (e) {
      await c.query("rollback");
      throw e;
    }
  };
  try {
    await assert.rejects(asUser("update public.recurring set active = true where id = $1", [found.id]), /Review it first/);
    await asUser("update public.recurring set active = true, cal_review = 'yes' where id = $1", [found.id]);
    assert.deepEqual((await q("select active, cal_review from public.recurring where id = $1", [found.id])).rows[0], { active: true, cal_review: "yes" });
    await asUser("update public.recurring set active = false, cal_review = 'no' where id = $1", [demo.id]);
    await asUser("update public.accounts set cal_review = 'yes' where id = $1", [loan]);
    assert.equal((await q("select cal_review from public.accounts where id = $1", [loan])).rows[0].cal_review, "yes");
    await assert.rejects(asUser("update public.recurring set cal_review = 'maybe' where id = $1", [found.id]), /check/);
  } finally {
    c.release();
  }
});

test("0042: a split charge counts each part in its own category; parts are the user's own and never exceed the charge", async () => {
  const u = "eeeeeeee-0000-0000-0000-000000000042", other = "eeeeeeee-0000-0000-0000-000000000043";
  const q = (sql, args) => db.pool.query(sql, args);
  await q("insert into auth.users (id, email) values ($1, 'split@bagman.test'), ($2, 'split2@bagman.test')", [u, other]);
  const checking = (await q("insert into public.accounts (user_id, name, type) values ($1, 'Card', 'credit') returning id", [u])).rows[0].id;
  const cat = async (key) => (await q("select id from public.categories where user_id is null and key = $1", [key])).rows[0].id;
  const [shop, food, home, xfer] = [await cat("GENERAL_MERCHANDISE"), await cat("FOOD_AND_DRINK"), await cat("HOME_IMPROVEMENT"), await cat("TRANSFER_OUT")];
  const tx = async (id, amount, category) => (await q("insert into public.transactions (user_id, account_id, plaid_transaction_id, date, amount, name, category_id) values ($1, $2, $3, '2026-11-20', $4, 'SAMPLE STORE ORDER', $5) returning id",
    [u, checking, id, amount, category])).rows[0].id;
  const order = await tx("t42-1", 100, shop);
  const plain = await tx("t42-2", 20, food);
  const c = await db.pool.connect();
  try {
    const as = (who) => async (sql, args) => {
      await c.query("begin");
      try {
        await c.query("set local role authenticated");
        await c.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: who, role: "authenticated" })]);
        const r = (await c.query(sql, args)).rows;
        await c.query("commit");
        return r;
      } catch (e) {
        await c.query("rollback");
        throw e;
      }
    };
    const me = as(u), them = as(other);
    await me("insert into public.transaction_splits (transaction_id, amount, category_id) values ($1, 30, $2), ($1, 25.5, $3)", [order, food, home]);
    await assert.rejects(me("insert into public.transaction_splits (transaction_id, amount, category_id) values ($1, 45, $2)", [order, food]), /more than the charge/);
    await assert.rejects(them("insert into public.transaction_splits (transaction_id, amount, user_id) values ($1, 5, $2)", [order, other]), /isn't yours/);
    await assert.rejects(them("insert into public.transaction_splits (transaction_id, amount) values ($1, 5)", [order]), /isn't yours/);
    assert.equal((await them("select count(*)::int n from public.transaction_splits")).at(0).n, 0, "someone else sees none");
    const rows = await me("select category_id, sum(spend)::float spend from public.money_rows('2026-11-01', '2026-11-30') group by 1");
    const by = Object.fromEntries(rows.map((r) => [r.category_id, r.spend]));
    assert.deepEqual([by[shop], by[food], by[home]], [44.5, 50, 25.5], "the rest stays in the charge's own category");
    const [all] = await me("select money_out::float from public.txn_totals(start_date => '2026-11-01')");
    assert.equal(all.money_out, 120, "the total is the same with or without splits");
    const [onFood] = await me("select money_out::float from public.txn_totals(cat => $1)", [food]);
    assert.equal(onFood.money_out, 50, "a category counts its parts of split charges");
    // A part moved to a transfer drops out of spending, and of the page's money out.
    await me("update public.transaction_splits set category_id = $1 where category_id = $2", [xfer, home]);
    assert.equal((await me("select sum(spend)::float s from public.money_rows('2026-11-01', '2026-11-30')")).at(0).s, 94.5);
    // The bank shrinking the charge below its parts leaves the charge's own piece at 0, never negative.
    await q("update public.transactions set amount = 40 where id = $1", [order]);
    const [shrunk] = await me("select sum(spend)::float s from public.money_rows('2026-11-01', '2026-11-30') where category_id = $1", [shop]);
    assert.equal(shrunk.s, 0);
    // Deleting the charge deletes its parts.
    await q("delete from public.transactions where id = $1", [order]);
    assert.equal((await q("select count(*)::int n from public.transaction_splits where user_id = $1", [u])).rows[0].n, 0);
    assert.ok(plain);
  } finally {
    c.release();
  }
});

test("0050: a refund comes off its own category's spending, never below 0 and never as income", async () => {
  const u = "eeeeeeee-0000-0000-0000-000000000050";
  const q = (sql, args) => db.pool.query(sql, args);
  await q("insert into auth.users (id, email) values ($1, 'refund@bagman.test')", [u]);
  const card = (await q("insert into public.accounts (user_id, name, type) values ($1, 'Card', 'credit') returning id", [u])).rows[0].id;
  const shop = (await q("select id from public.categories where user_id is null and key = 'GENERAL_MERCHANDISE'")).rows[0].id;
  const tx = (id, date, amount) => q("insert into public.transactions (user_id, account_id, plaid_transaction_id, date, amount, name, category_id) values ($1, $2, $3, $4, $5, 'SAMPLE SHOE SHOP', $6)", [u, card, id, date, amount, shop]);
  await tx("t50-1", "2026-11-05", 120); // shoes
  await tx("t50-2", "2026-11-12", -60); // half returned the same month
  await tx("t50-3", "2026-12-03", -120); // a later return of something bought before
  const c = await db.pool.connect();
  try {
    await c.query("begin");
    await c.query("set local role authenticated");
    await c.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: u, role: "authenticated" })]);
    const rows = (await c.query("select to_char(month, 'YYYY-MM') m, spend::float, income::float from public.money_by_month('2026-11-01', '2026-12-31') where category_id = $1 order by 1", [shop])).rows;
    await c.query("commit");
    assert.deepEqual(rows.map((r) => [r.m, r.spend, r.income]), [["2026-11", 60, 0], ["2026-12", 0, 0]]);
  } finally {
    c.release();
  }
});

test("0051: funds are the user's own; another user sees none; a fund can't count someone else's account", async () => {
  const u = "eeeeeeee-0000-0000-0000-000000000051", other = "eeeeeeee-0000-0000-0000-000000000052";
  const q = (sql, args) => db.pool.query(sql, args);
  await q("insert into auth.users (id, email) values ($1, 'fund@bagman.test'), ($2, 'fund2@bagman.test')", [u, other]);
  const theirs = (await q("insert into public.accounts (user_id, name, type) values ($1, 'Savings', 'depository') returning id", [other])).rows[0].id;
  const c = await db.pool.connect();
  const as = (who) => async (sql, args) => {
    await c.query("begin");
    try {
      await c.query("set local role authenticated");
      await c.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: who, role: "authenticated" })]);
      const r = (await c.query(sql, args)).rows;
      await c.query("commit");
      return r;
    } catch (e) {
      await c.query("rollback");
      throw e;
    }
  };
  try {
    const me = as(u), them = as(other);
    await me("insert into public.funds (name, target, saved) values ('Car repair', 1000, 200)");
    assert.equal((await me("select count(*)::int n from public.funds")).at(0).n, 1);
    assert.equal((await them("select count(*)::int n from public.funds")).at(0).n, 0, "someone else sees none");
    await assert.rejects(me("insert into public.funds (name, target, account_id) values ('Roof', 500, $1)", [theirs]), /isn't yours/);
    await assert.rejects(me("insert into public.funds (name, target, saved) values ('Bad', 100, -5)"));
    await assert.rejects(me("insert into public.funds (name, target) values ('car repair ', 50)"), /duplicate|unique/);
    await c.query("set role anon");
    await assert.rejects(c.query("select * from public.funds"), /permission denied/);
    await c.query("reset role");
  } finally {
    c.release();
  }
});

test("0052: a switched-off account's money is nobody's: no loan payment from it matches or counts, no fund can pick it, its holdings aren't tracked", async () => {
  const u = "eeeeeeee-0000-0000-0000-000000000521";
  const q = (sql, args) => db.pool.query(sql, args);
  await q("insert into auth.users (id, email) values ($1, 'off@bagman.test')", [u]);
  const acct = async (name, type, manual, included) => (await q("insert into public.accounts (user_id, name, type, manual, plaid_account_id, current_balance, included) values ($1, $2, $3, $4, $5, 500, $6) returning id",
    [u, name, type, manual, `mig-0052-${name}`, included])).rows[0].id;
  const off = await acct("off", "depository", false, false), own = await acct("own", "depository", false, true), invest = await acct("inv", "investment", false, false);
  const loan = (await q(`insert into public.accounts (user_id, name, type, manual, current_balance, owed_as_of, pay_match, pay_amount, included)
    values ($1, 'Sample loan', 'loan', true, 600, current_date - 100, 'samplelend', 75, true) returning id`, [u])).rows[0].id;
  const txn = async (a, days, name) => (await q("insert into public.transactions (user_id, account_id, plaid_transaction_id, date, amount, name) values ($1, $2, $3, current_date - $4::int, 75, $5) returning id", [u, a, `mig-0052-${name}`, days, name])).rows[0].id;
  const ownA = await txn(own, 70, "SAMPLELEND A"), oldOff = await txn(off, 45, "SAMPLELEND B"), ownC = await txn(own, 38, "SAMPLELEND C"), newOff = await txn(off, 5, "SAMPLELEND D");
  // What 0.5.0 could have left: the switched-off account's payment already tied to the loan.
  await q("insert into public.loan_payments (transaction_id, account_id, user_id) values ($1, $2, $3)", [oldOff, loan, u]);
  await q("select public.match_loan_payments_for($1)", [u]);
  const links = (await q("select transaction_id, account_id from public.loan_payments where user_id = $1 order by transaction_id", [u])).rows;
  assert.deepEqual(Object.fromEntries(links.map((r) => [r.transaction_id, r.account_id])), { [ownA]: loan, [oldOff]: loan, [ownC]: loan },
    "his own two match (the old link no longer blocks the one 7 days after it); the new switched-off one doesn't; the old link is left as it was");
  const owed = async () => Number((await q("select public.balance(a) b from public.accounts a where id = $1", [loan])).rows[0].b);
  assert.equal(await owed(), 450, "only his own payments count: the old link from a switched-off account doesn't");
  assert.equal((await q("select public.loan_paid(a) p from public.accounts a where id = $1", [loan])).rows[0].p, "150");

  const c = await db.pool.connect();
  const me = async (sql, args) => {
    await c.query("begin");
    try {
      await c.query("set local role authenticated");
      await c.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: u, role: "authenticated" })]);
      const r = (await c.query(sql, args)).rows;
      await c.query("commit");
      return r;
    } catch (e) {
      await c.query("rollback");
      throw e;
    }
  };
  try {
    await assert.rejects(me("select public.link_loan_payment($1, $2)", [newOff, loan]), /switched off/, "a switched-off payment can't be linked by hand");
    await me("select public.link_loan_payment($1, null)", [oldOff]); // the way he takes an old one off
    assert.equal((await q("select account_id from public.loan_payments where transaction_id = $1", [oldOff])).rows[0].account_id, null);
    await me("select public.link_loan_payment($1, $2)", [newOff, null]); // marking one "not a loan payment" is always fine
    // Funds: a new fund, or a changed one, can't count a switched-off account; one already pointing at it is left alone.
    await assert.rejects(me("insert into public.funds (name, target, account_id) values ('Roof', 500, $1)", [off]), /switched off/);
    const [f] = await me("insert into public.funds (name, target, account_id) values ('Car', 500, $1) returning id", [own]);
    await q("update public.accounts set included = false where id = $1", [own]);
    await me("update public.funds set name = 'Car repair' where id = $1", [f.id]);
    await assert.rejects(me("update public.funds set account_id = $1 where id = $2", [off, f.id]), /switched off/);
    await q("update public.accounts set included = true where id = $1", [own]);
    // Holdings: tracked like transactions.
    await q("insert into public.holdings (user_id, account_id, security_id, value) values ($1, $2, 'mig-0052', 100), ($1, $3, 'mig-0052b', 50)", [u, invest, own]);
    assert.deepEqual((await me("select h.security_id, public.tracked(h) t from public.holdings h order by 1")).map((r) => [r.security_id, r.t]), [["mig-0052", false], ["mig-0052b", true]]);
    // Counter-example: switched on, the old link (put back) counts and the new payment matches.
    await q("update public.accounts set included = true where id = $1", [off]);
    await q("update public.loan_payments set account_id = $1 where transaction_id = $2", [loan, oldOff]);
    assert.equal(await owed(), 375);
  } finally {
    c.release();
  }
});

test("0054: with partner sharing gone, another user sees none of the first user's rows in any table, an accepted invite or not", async () => {
  const u = "eeeeeeee-0000-0000-0000-000000000541", other = "eeeeeeee-0000-0000-0000-000000000542";
  const q = (sql, args) => db.pool.query(sql, args);
  await q("insert into auth.users (id, email) values ($1, 'owner54@bagman.test'), ($2, 'partner54@bagman.test')", [u, other]);
  const acct = (await q("insert into public.accounts (user_id, name, type, manual, current_balance, shared) values ($1, 'Checking', 'depository', true, 900, true) returning id", [u])).rows[0].id;
  const txn = (await q("insert into public.transactions (user_id, account_id, date, amount, name, manual) values ($1, $2, '2026-11-02', 30, 'GROCER', true) returning id", [u, acct])).rows[0].id;
  await q("insert into public.transaction_splits (user_id, transaction_id, amount, note) values ($1, $2, 10, 'part')", [u, txn]);
  await q("insert into public.recurring (user_id, plaid_stream_id, account_id, merchant_name, frequency, average_amount, cal_review, active) values ($1, 'mig-0054', $2, 'Rent', 'MONTHLY', 900, 'yes', true)", [u, acct]);
  await q("insert into public.holdings (user_id, account_id, security_id, name, value) values ($1, $2, 'mig-0054-sec', 'Fund', 100)", [u, acct]);
  await q("insert into public.budgets (user_id, category_id, amount) select $1, id, 50 from public.categories where user_id is null limit 1", [u]);
  // The share 0009 would have honoured: accepted, unexpired, for this account. It stays in the table, unused.
  await q("insert into public.shares (owner_id, owner_email, partner_email, partner_id, accepted_at) values ($1, 'owner54@bagman.test', 'partner54@bagman.test', $2, now())", [u, other]);
  const { rows: tabs } = await q(`select format('%I.%I', c.table_schema, c.table_name) t from information_schema.columns c
    join information_schema.tables t using (table_schema, table_name) where c.table_schema = 'public' and c.column_name = 'user_id' and t.table_type = 'BASE TABLE' order by 1`);
  const c = await db.pool.connect();
  const as = async (who, sql, args) => {
    await c.query("begin");
    try {
      await c.query("set local role authenticated");
      await c.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: who, role: "authenticated" })]);
      return (await c.query(sql, args)).rows;
    } catch (e) {
      if (e.code === "42501") return "refused";
      throw e;
    } finally {
      await c.query("rollback");
    }
  };
  try {
    let mine = 0;
    for (const { t } of tabs) {
      const theirs = await as(other, `select count(*)::int n from ${t} where user_id = $1`, [u]);
      assert.ok(theirs === "refused" || theirs[0].n === 0, `${t}: the other user sees ${JSON.stringify(theirs)} of the first user's rows`);
      const own = await as(u, `select count(*)::int n from ${t} where user_id = $1`, [u]);
      if (own !== "refused") mine += own[0].n;
    }
    assert.ok(mine >= 6, "the first user still sees their own rows");
    assert.equal(await as(other, "select count(*) from public.shares"), "refused");
    assert.equal((await q("select count(*)::int n from public.shares where owner_id = $1", [u])).rows[0].n, 1, "the invite's row is kept");
    assert.equal((await q("select count(*)::int n from pg_proc where proname in ('shared_account_ids', 'accept_share', 'owner_label') and pronamespace = 'public'::regnamespace")).rows[0].n, 0);
  } finally {
    c.release();
  }
});

test("0055: Sync now's ask record is the server's alone; a signed-in person reads their own link's status, not it", async () => {
  const u = "eeeeeeee-0000-0000-0000-000000000551";
  const q = (sql, args) => db.pool.query(sql, args);
  await q("insert into auth.users (id, email) values ($1, 'asks55@bagman.test')", [u]);
  await q("insert into public.plaid_items (user_id, plaid_item_id, access_token, institution_name, refresh_asked_at, refresh_blocked, refresh_blocked_at, refresh_blocked_keys) values ($1, 'mig-0055', 'access-sandbox-mig', 'Sample Bank', now(), 'keys', now(), 'tag')", [u]);
  await assert.rejects(q("update public.plaid_items set refresh_blocked = 'maybe' where plaid_item_id = 'mig-0055'"), /plaid_items_refresh_blocked/);
  const c = await db.pool.connect();
  const as = async (sql) => {
    await c.query("begin");
    try {
      await c.query("set local role authenticated");
      await c.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: u, role: "authenticated" })]);
      return (await c.query(sql)).rows;
    } catch (e) {
      if (e.code === "42501") return "refused";
      throw e;
    } finally {
      await c.query("rollback");
    }
  };
  try {
    assert.deepEqual(await as("select institution_name, status from public.plaid_items"), [{ institution_name: "Sample Bank", status: "ok" }]);
    for (const col of ["refresh_asked_at", "refresh_blocked", "refresh_blocked_at", "refresh_blocked_keys"]) assert.equal(await as(`select ${col} from public.plaid_items`), "refused", col);
  } finally {
    c.release();
    await q("delete from auth.users where id = $1", [u]);
  }
});

test("0056: a stream the bank couldn't schedule reads Bagman's reading of its charges, only while neither the bank nor you set one", async () => {
  const u = "eeeeeeee-0000-0000-0000-000000000561";
  const q = (sql, args) => db.pool.query(sql, args);
  await q("insert into auth.users (id, email) values ($1, 'irregular56@bagman.test')", [u]);
  try {
    await q(`insert into public.recurring (user_id, plaid_stream_id, merchant_name, frequency, average_amount, last_date, seen_frequency, seen_next, seen_amount)
      values ($1, 'mig-0056-a', 'Sample Insurance', 'UNKNOWN', 288.6, current_date - 3, 'MONTHLY', current_date + 25, 471.35),
             ($1, 'mig-0056-b', 'Sample Insurance B', 'UNKNOWN', 288.6, current_date - 40, 'MONTHLY', current_date - 10, 471.35),
             ($1, 'mig-0056-c', 'Sample Insurance C', 'MONTHLY', 288.6, current_date - 3, 'WEEKLY', current_date + 2, 471.35),
             ($1, 'mig-0056-e', 'Sample Insurance E', 'UNKNOWN', 288.6, current_date - 3, null, null, null)`, [u]);
    await q(`insert into public.recurring (user_id, plaid_stream_id, merchant_name, frequency, average_amount, last_date, seen_frequency, seen_next, seen_amount, my_frequency, my_next, my_amount)
      values ($1, 'mig-0056-d', 'Sample Insurance D', 'UNKNOWN', 288.6, current_date - 3, 'MONTHLY', current_date + 25, 471.35, 'QUARTERLY', current_date + 7, 300)`, [u]);
    const read = async (id) => (await q(`select public.home_frequency(r) f, public.home_next(r) - current_date n, public.home_average(r)::float a, public.home_guessed(r) g, public.home_vouched(r) v
      from public.recurring r where plaid_stream_id = $1`, [id])).rows[0];
    assert.deepEqual(await read("mig-0056-a"), { f: "MONTHLY", n: 25, a: 471.35, g: true, v: false }, "Bagman's reading: schedule, next day and recent amount");
    const b = await read("mig-0056-b");
    assert.equal(b.f, "MONTHLY");
    assert.ok(b.n >= 0 && b.n <= 31, `a passed estimate steps on a month at a time, like the bank's (${b.n} days)`);
    assert.deepEqual(await read("mig-0056-c"), { f: "MONTHLY", n: null, a: 288.6, g: false, v: false }, "the bank named a schedule: its own numbers, the reading ignored");
    assert.deepEqual(await read("mig-0056-d"), { f: "QUARTERLY", n: 7, a: 300, g: false, v: true }, "yours win over both");
    assert.deepEqual(await read("mig-0056-e"), { f: "UNKNOWN", n: null, a: 288.6, g: false, v: false }, "no reading: as before 0.5.4");
    await assert.rejects(q("update public.recurring set seen_frequency = 'SOMETIMES' where plaid_stream_id = 'mig-0056-a'"), /recurring_seen_frequency_check/);
    await assert.rejects(q("update public.recurring set seen_amount = 0 where plaid_stream_id = 'mig-0056-a'"), /recurring_seen_amount_check/);
  } finally {
    await q("delete from auth.users where id = $1", [u]);
  }
});
