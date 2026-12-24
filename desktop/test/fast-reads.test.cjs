// 0053 (tracked reads that inline) and 0054 (partner sharing gone), proved on a made-up household: every main read
// gives the same rows before and after, a switched-off account, transfers, pending/posted pairs and splits included;
// a former partner with an accepted invite sees nothing of the owner's; and the reads get faster. The reads go through
// the real PostgREST when there is one (BAGMAN_TEST_POSTGREST, a folder, as in e2e-postgrest.test.cjs), through
// supabase-js and allRows (0.5.2's offset paging before, src/lib/all-rows.ts's keyset paging after); the SQL-level
// snapshot (fixtures/upgrade-seed.cjs) runs either way.
// Rows: BAGMAN_FAST_READS_ROWS (default 3,000 transactions). Timings go to the test's diagnostics.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { mkdtempSync, rmSync, chmodSync, readFileSync, readdirSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { execFileSync } = require("node:child_process");
const { createHmac, randomBytes } = require("node:crypto");
const { startDb } = require("../lib/db.cjs");
const { findPostgrest, postgrestConfig, startPostgrest, waitReady } = require("../lib/postgrest.cjs");
const { seed, snapshot, UID, ACCOUNTS: A } = require("./fixtures/upgrade-seed.cjs");

const root = join(__dirname, "..", "..");
const ROWS = Number(process.env.BAGMAN_FAST_READS_ROWS) || 3000;
const DB_PORT = 54420, REST_PORT = 54422; // PostgREST's admin port is 54423
const binDir = process.env.BAGMAN_TEST_POSTGREST;
const binary = binDir ? findPostgrest([binDir]) : null;
const files = readdirSync(join(root, "supabase", "migrations")).filter((f) => f.endsWith(".sql")).sort();
const OLD = files.filter((f) => f < "0053"); // 0.5.2's database
const NEW = files.filter((f) => f < "0055"); // with 0053 and 0054, nothing later
const OTHER = "0b0b0b0b-1111-4222-8333-444444444453"; // the partner the owner shared an account with
const INVEST = "0a0a0a0a-1111-4222-8333-0000000000c7";

// TXN_SELECT as the pages read it now, and as 0.5.2 read it (with owner_label on the account).
const TXN_SELECT = readFileSync(join(root, "src", "lib", "data.ts"), "utf8").match(/export const TXN_SELECT =\s*"([^"]+)"/)[1];
const ACCT_NOW = "account:accounts(id, name, custom_name, mask, included, type)";
assert.ok(TXN_SELECT.includes(ACCT_NOW), "TXN_SELECT's account embed is what this test expects");
const TXN_SELECT_OLD = TXN_SELECT.replace(ACCT_NOW, "account:accounts(id, name, custom_name, mask, included, owner_label, type)");

let dir, db, jwtSecret, rest = null;
const migrate = (only) => execFileSync(process.execPath, ["--no-warnings", "desktop/test/fixtures/run-migrations.mjs"],
  { cwd: root, env: { ...process.env, SUPABASE_DB_URL: db.url, BAGMAN_MIGRATE_ONLY: only.join(",") }, stdio: "pipe" });

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "bagman-fast-"));
  chmodSync(dir, 0o777);
  db = await startDb({ dir: join(dir, "db"), port: DB_PORT, password: "pw-fast", authenticatorPassword: "auth-pw-fast" });
  jwtSecret = randomBytes(32).toString("base64url");
});
after(async () => {
  rest?.kill("SIGTERM");
  await db?.stop();
  rmSync(dir, { recursive: true, force: true });
});

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
function token(sub) {
  const body = `${b64({ alg: "HS256", typ: "JWT" })}.${b64({ sub, role: "authenticated", aud: "authenticated", exp: Math.floor(Date.now() / 1000) + 3600 })}`;
  return `${body}.${createHmac("sha256", jwtSecret).update(body).digest("base64url")}`;
}
const restLog = [];
async function startRest() {
  if (rest && rest.exitCode === null && rest.signalCode === null) {
    const gone = new Promise((r) => rest.once("exit", r));
    rest.kill("SIGTERM");
    await gone; // its port is free again
  }
  rest = startPostgrest({ binary, configPath: join(dir, "postgrest.conf"), config: postgrestConfig({ dbPort: DB_PORT, authenticatorPassword: "auth-pw-fast", jwtSecret, port: REST_PORT }),
    onLog: (m) => restLog.push(m) });
  assert.ok(await waitReady(REST_PORT), `PostgREST started: ${restLog.slice(-5).join(" | ")}`);
}
const client = async (sub) => {
  const { PostgrestClient } = require("@supabase/postgrest-js");
  return new PostgrestClient(`http://127.0.0.1:${REST_PORT}`, { headers: { authorization: `Bearer ${token(sub)}` } });
};

// 0.5.2's allRows, word for word: offset paging.
async function allRowsOld(page) {
  const out = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await page(from, from + 999);
    if (error) throw new Error(error.message);
    out.push(...(data ?? []));
    if ((data?.length ?? 0) < 1000) return out;
  }
}

// More of the same household: the seed's posted rows again, every 91 days further back, with their splits and loan
// payments. An investment account with holdings, and one on the switched-off account. Repeat charges added to the
// calendar (a new one waits for review, so home_active would be false for all of them).
async function grow(pool) {
  const n = (await pool.query("select count(*)::int n from public.transactions where user_id = $1", [UID])).rows[0].n;
  const copies = Math.max(0, Math.ceil((ROWS - n) / n));
  await pool.query(`insert into public.transactions (id, user_id, account_id, plaid_transaction_id, date, amount, name, merchant_name, pending, category_id,
      custom_name, note, ignored, tags, manual, currency)
    select md5(t.id::text || ':' || g)::uuid, t.user_id, t.account_id, case when t.plaid_transaction_id is null then null else t.plaid_transaction_id || ':' || g end,
      t.date - g * 91, t.amount, t.name, t.merchant_name, false, t.category_id, t.custom_name, t.note, t.ignored, t.tags, t.manual, t.currency
    from public.transactions t cross join generate_series(1, $2::int) g where t.user_id = $1 and not t.pending`, [UID, copies]);
  await pool.query(`insert into public.transaction_splits (user_id, transaction_id, amount, category_id, note)
    select s.user_id, md5(s.transaction_id::text || ':' || g)::uuid, s.amount, s.category_id, s.note
    from public.transaction_splits s cross join generate_series(1, $2::int) g where s.user_id = $1`, [UID, copies]);
  await pool.query(`insert into public.loan_payments (transaction_id, account_id, user_id)
    select md5(p.transaction_id::text || ':' || g)::uuid, p.account_id, p.user_id
    from public.loan_payments p cross join generate_series(1, $2::int) g where p.user_id = $1`, [UID, copies]);
  await pool.query(`insert into public.accounts (id, user_id, name, type, subtype, current_balance, currency, manual)
    values ($1, $2, 'Made-up Brokerage', 'investment', 'brokerage', 5230.18, 'USD', true)`, [INVEST, UID]);
  await pool.query(`insert into public.holdings (user_id, account_id, security_id, name, ticker, type, quantity, price, value, cost_basis) values
    ($1, $2, 'sec-made-up-1', 'Made-up Index Fund', 'MUIF', 'etf', 10, 400, 4000, 3500),
    ($1, $2, 'sec-made-up-2', 'Made-up Tech Co', 'MUTC', 'equity', 5, 246.04, 1230.18, 1600),
    ($1, $3, 'sec-made-up-3', 'Old Savings Bond', null, 'fixed income', 1, 96.4, 96.4, 100)`, [UID, INVEST, A.off]);
  await pool.query("update public.recurring set cal_review = 'yes', active = true where user_id = $1 and status <> 'TOMBSTONED'", [UID]);
  return (await pool.query("select count(*)::int n from public.transactions where user_id = $1", [UID])).rows[0].n;
}

// The partner: their own account and rows, and an accepted invite to the owner's checking (0009's sharing).
async function partner(pool) {
  await pool.query("insert into auth.users (id, email) values ($1, 'partner@bagman.test')", [OTHER]);
  await pool.query(`insert into public.accounts (id, user_id, name, type, subtype, current_balance, currency, manual)
    values ('0b0b0b0b-1111-4222-8333-0000000000d1', $1, 'Partner checking', 'depository', 'checking', 300, 'USD', true)`, [OTHER]);
  await pool.query(`insert into public.transactions (user_id, account_id, date, amount, name, manual) values
    ($1, '0b0b0b0b-1111-4222-8333-0000000000d1', '2026-11-04', 12.5, 'PARTNER LUNCH', true)`, [OTHER]);
  await pool.query("update public.accounts set shared = true where id = $1", [A.checking]);
  await pool.query(`insert into public.shares (owner_id, owner_email, partner_email, partner_id, accepted_at)
    values ($1, 'me@bagman.local', 'partner@bagman.test', $2, '2026-11-01')`, [UID, OTHER]);
}

// As a signed-in user, straight in SQL. "refused" when the role can't read the table at all.
async function asUser(pool, sub, sql, args) {
  const c = await pool.connect();
  try {
    await c.query("begin");
    await c.query("set local role authenticated");
    await c.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub, role: "authenticated" })]);
    return (await c.query(sql, args)).rows;
  } catch (e) {
    if (e.code !== "42501") throw e;
    return "refused";
  } finally {
    await c.query("rollback").catch(() => {});
    c.release();
  }
}
// How many of `owner`'s rows each table with a user_id shows `viewer`.
async function seenOf(pool, viewer, owner) {
  const { rows: tabs } = await pool.query(`select format('%I.%I', c.table_schema, c.table_name) t from information_schema.columns c
    join information_schema.tables t using (table_schema, table_name) where c.table_schema = 'public' and c.column_name = 'user_id' and t.table_type = 'BASE TABLE' order by 1`);
  const out = {};
  for (const { t } of tabs) {
    const r = await asUser(pool, viewer, `select count(*)::int n from ${t} where user_id = $1`, [owner]);
    out[t] = r === "refused" ? r : r[0].n;
  }
  return out;
}

const by = (...keys) => (x, y) => { for (const k of keys) if (String(x[k]) !== String(y[k])) return String(x[k]) < String(y[k]) ? -1 : 1; return 0; };
// The main reads, as the pages make them, through PostgREST. paging: the allRows in use. select: TXN_SELECT then or now.
async function reads(db, { allRows, select }) {
  const U = UID;
  const rpc = async (fn, args) => { const { data, error } = await db.rpc(fn, args); if (error) throw new Error(error.message); return data; };
  const one = async (q) => { const { data, error } = await q; if (error) throw new Error(error.message); return data; };
  return {
    // Spending, the taper, the check-in, Ask Bagman: a year and everything, tracked rows only.
    year: await allRows((a, b) => db.from("transactions").select(select).eq("user_id", U).eq("tracked", true).gte("date", "2025-12-01").order("id").range(a, b)),
    all: await allRows((a, b) => db.from("transactions").select(select).eq("user_id", U).eq("tracked", true).order("id").range(a, b)),
    // Transactions page: every row (a switched-off account's too), newest first, a page of 50 and the count.
    list: await one(db.from("transactions").select(`${select}, receipts(id)`, { count: "exact" }).order("date", { ascending: false }).order("id").limit(50)),
    listCount: (await db.from("transactions").select("id", { count: "exact", head: true })).count,
    // Left this month's inputs (left-this-month-load.ts) and the recurring read (checkins, onboarding).
    leftCharges: await allRows((a, b) => db.from("transactions").select("account_id, amount, pending, category:categories(kind), account:accounts!inner(type)")
      .eq("user_id", U).eq("tracked", true).eq("account.type", "credit").eq("ignored", false).gte("date", "2026-11-01").lte("date", "2026-11-30").order("id").range(a, b)),
    leftPending: await allRows((a, b) => db.from("transactions").select("account_id, amount, account:accounts!inner(type)")
      .eq("user_id", U).eq("tracked", true).eq("account.type", "depository").eq("ignored", false).eq("pending", true).gt("amount", 0).order("id").range(a, b)),
    recurring: await one(db.from("recurring").select("id, merchant_name, frequency:home_frequency, average_amount:home_average, last_amount, next_date:home_next, is_income")
      .eq("user_id", U).eq("home_active", true).order("id")),
    holdings: await one(db.from("holdings").select("name, ticker, value, cost_basis, account:accounts!inner(type, subtype)").eq("user_id", U).eq("tracked", true).order("security_id")),
    accounts: await one(db.from("accounts").select("id, name, custom_name, mask, manual").order("name").order("id")),
    // Sets with no order of their own: sorted here.
    money_by_month: (await rpc("money_by_month", { start_date: "2025-01-01", end_date: null })).sort(by("month", "category_id")),
    spend_by_day: (await rpc("spend_by_day", { start_date: "2026-09-01", end_date: null })).sort(by("day")),
    totals: [await rpc("txn_totals", {}), await rpc("txn_totals", { acct: A.off }), await rpc("txn_totals", { start_date: "2026-10-01", end_date: "2026-10-31" })],
  };
}
// 0.5.2's rows carried owner_label: null on every own account. Off, the rows must be the same, byte for byte.
function withoutOwnerLabel(r) {
  const strip = (rows) => rows.map((t) => {
    if (!t.account || !("owner_label" in t.account)) return t;
    assert.equal(t.account.owner_label, null, "owner_label is null on the owner's own account");
    const { owner_label: _, ...account } = t.account;
    return { ...t, account };
  });
  return { ...r, year: strip(r.year), all: strip(r.all), list: strip(r.list) };
}

const ms = async (f, runs = 3) => {
  await f(); // warm: plans and PostgREST's schema cache
  const t = [];
  for (let i = 0; i < runs; i++) { const s = process.hrtime.bigint(); await f(); t.push(Number(process.hrtime.bigint() - s) / 1e6); }
  return Math.round(t.sort((a, b) => a - b)[Math.floor(runs / 2)]);
};

test("0053 and 0054: the same rows before and after, a former partner sees none, and the reads are faster", async (t) => {
  migrate(OLD);
  await seed(db.pool);
  const rows = await grow(db.pool);
  assert.ok(rows >= ROWS * 0.95, `${rows} transactions`);
  await partner(db.pool);

  // Before: 0.5.2's functions and policies. The partner's invite works, so the test sees the policy it takes away.
  const was = await snapshot(db.pool);
  const sawBefore = await seenOf(db.pool, OTHER, UID);
  assert.ok(sawBefore["public.accounts"] === 1 && sawBefore["public.transactions"] > 100 && sawBefore["public.recurring"] >= 2,
    `0.5.2's partner policy is live: ${JSON.stringify(sawBefore)}`);
  let restWas = null, timeWas = null;
  const { allRows } = await import("../../src/lib/all-rows.ts");
  if (binary) {
    await startRest();
    const me = await client(UID);
    restWas = await reads(me, { allRows: allRowsOld, select: TXN_SELECT_OLD });
    timeWas = {
      year: await ms(() => allRowsOld((a, b) => me.from("transactions").select(TXN_SELECT_OLD).eq("user_id", UID).eq("tracked", true).gte("date", "2025-12-01").order("id").range(a, b))),
      all: await ms(() => allRowsOld((a, b) => me.from("transactions").select(TXN_SELECT_OLD).eq("user_id", UID).eq("tracked", true).order("id").range(a, b))),
      recurring: await ms(() => me.from("recurring").select("id").eq("user_id", UID).eq("home_active", true)),
    };
  } else t.diagnostic("no PostgREST (BAGMAN_TEST_POSTGREST): SQL-level reads only");

  migrate(NEW);
  const fns = (await db.pool.query(`select p.oid::regprocedure::text f, p.proconfig, p.prosqlbody is not null atomic from pg_proc p
    where p.oid in ('public.account_tracked(uuid)'::regprocedure, 'public.tracked(public.transactions)'::regprocedure, 'public.tracked(public.holdings)'::regprocedure,
      'public.home_tracked(public.recurring)'::regprocedure, 'public.home_active(public.recurring)'::regprocedure) order by 1`)).rows;
  assert.equal(fns.length, 5);
  for (const f of fns) assert.ok(f.proconfig === null && f.atomic, `${f.f}: no SET clause, body bound when it was made`);

  // The same rows and totals, every way the pages read them, at the SQL level and every table's rows unchanged.
  const now = await snapshot(db.pool);
  for (const [tname, n] of Object.entries(was.counts)) {
    if (tname === "public.schema_migrations") continue;
    assert.equal(now.counts[tname], n, `${tname} rows`);
    assert.deepEqual(now.rows[tname], was.rows[tname], `${tname}: no row changed, shares included`);
  }
  for (const k of ["money_by_month", "spend_by_day", "txn_totals", "left"]) assert.deepEqual(now[k], was[k], k);
  assert.ok(was.left.recurring.some((r) => r.active) && was.left.recurring.some((r) => !r.tracked), "a running stream, and one on the switched-off account");

  // The owner's former partner now sees nothing of the owner's, in any table; the owner sees nothing of the partner's.
  const sawAfter = await seenOf(db.pool, OTHER, UID);
  for (const [tname, n] of Object.entries(sawAfter)) assert.ok(n === 0 || n === "refused", `the former partner sees ${n} of the owner's ${tname}`);
  for (const who of [UID, OTHER]) {
    assert.equal(await asUser(db.pool, who, "select count(*) from public.shares"), "refused", "the app's sign-in can't read shares now");
    assert.equal(await asUser(db.pool, who, "insert into public.shares (partner_email) values ('someone@bagman.test')"), "refused", "or make an invite");
  }
  assert.equal(await asUser(db.pool, UID, "update public.accounts set shared = false where id = $1", [A.checking]), "refused", "or mark an account shared");
  for (const [tname, n] of Object.entries(await seenOf(db.pool, UID, OTHER))) assert.ok(n === 0 || n === "refused", `the owner sees ${n} of the partner's ${tname}`);
  const gone = (await db.pool.query(`select count(*)::int n from pg_proc where proname in ('shared_account_ids', 'accept_share', 'owner_label')
    and pronamespace = 'public'::regnamespace`)).rows[0].n;
  assert.equal(gone, 0);
  assert.equal((await db.pool.query("select count(*)::int n from pg_policies where policyname = 'partner reads shared'")).rows[0].n, 0);

  if (!binary) return;
  await startRest(); // a fresh schema cache, as at the app's next start
  const me = await client(UID);
  const restNow = await reads(me, { allRows, select: TXN_SELECT });
  assert.deepEqual(restNow, withoutOwnerLabel(restWas), "every main read through PostgREST: the same rows, in the same order");
  assert.deepEqual((await reads(me, { allRows: allRowsOld, select: TXN_SELECT })).all, restNow.all, "keyset and offset paging agree");
  const offAcct = (await me.from("transactions").select("id", { count: "exact", head: true }).eq("account_id", A.off)).count;
  assert.ok(offAcct > 0 && !restNow.all.some((x) => x.account.id === A.off), "a switched-off account's rows: listed, never tracked");
  assert.ok(restNow.all.some((x) => x.splits.length) && restNow.all.some((x) => x.pending) && restNow.all.some((x) => x.category?.kind === "transfer"),
    "splits, a pending row and transfers are in the compared rows");
  const partnerRows = await (await client(OTHER)).from("transactions").select("id").eq("user_id", UID);
  assert.deepEqual(partnerRows.data, [], "through PostgREST too: the former partner sees none of the owner's transactions");
  const owner = await (await client(OTHER)).from("accounts").select("owner_label");
  assert.ok(owner.error, "owner_label is gone");

  const timeNow = {
    year: await ms(() => allRows((a, b) => me.from("transactions").select(TXN_SELECT).eq("user_id", UID).eq("tracked", true).gte("date", "2025-12-01").order("id").range(a, b))),
    all: await ms(() => allRows((a, b) => me.from("transactions").select(TXN_SELECT).eq("user_id", UID).eq("tracked", true).order("id").range(a, b))),
    recurring: await ms(() => me.from("recurring").select("id").eq("user_id", UID).eq("home_active", true)),
  };
  const offsetNow = await ms(() => allRowsOld((a, b) => me.from("transactions").select(TXN_SELECT).eq("user_id", UID).eq("tracked", true).order("id").range(a, b)));
  t.diagnostic(`${rows} transactions (${restNow.year.length} in the year read, ${restNow.all.length} tracked). ms before → after: ` +
    `year ${timeWas.year} → ${timeNow.year}, all ${timeWas.all} → ${timeNow.all} (offset paging after: ${offsetNow}), recurring ${timeWas.recurring} → ${timeNow.recurring}`);
  assert.ok(timeNow.all < timeWas.all, "the full read is faster");
});
