// A made-up household's three months of money, put in through whatever schema the database is at (built for 0.4.9's,
// 0001-0048), and a snapshot of everything the pages total from it. Used by upgrade.test.cjs to check that a database
// update loses no row and moves no total it doesn't mean to. Every name, number and id here is invented.
const UID = "0a0a0a0a-1111-4222-8333-444444444449";
const ITEM = "0a0a0a0a-1111-4222-8333-0000000000a1";
const A = {
  checking: "0a0a0a0a-1111-4222-8333-0000000000c1",
  savings: "0a0a0a0a-1111-4222-8333-0000000000c2",
  card: "0a0a0a0a-1111-4222-8333-0000000000c3",
  off: "0a0a0a0a-1111-4222-8333-0000000000c4", // switched off ("Include in totals")
  affirm: "0a0a0a0a-1111-4222-8333-0000000000c5",
  car: "0a0a0a0a-1111-4222-8333-0000000000c6",
};
const MONTHS = ["2026-09", "2026-10", "2026-11"];

// The same "random" every run.
function rng(seed) {
  let s = seed >>> 0;
  return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 2 ** 32);
}
const hex = (n, w = 12) => n.toString(16).padStart(w, "0");
const id = (kind, n) => `0a0a0a0a-1111-4222-${kind}-${hex(n)}`;
const money = (x) => Math.round(x * 100) / 100;

async function seed(pool) {
  const q = (sql, args) => pool.query(sql, args);
  const cat = async (key) => (await q("select id from public.categories where user_id is null and key = $1", [key])).rows[0].id;
  const C = {};
  for (const k of ["INCOME", "TRANSFER_IN", "TRANSFER_OUT", "CREDIT_CARD_PAYMENT", "LOAN_PAYMENTS", "FOOD_AND_DRINK", "GROCERIES", "GENERAL_MERCHANDISE",
    "TRANSPORTATION", "RENT_AND_UTILITIES", "ENTERTAINMENT", "PERSONAL_CARE", "MEDICAL", "OTHER"]) C[k] = await cat(k);
  const subs = (await q("select id from public.categories where user_id is null and key = 'SUBSCRIPTIONS'")).rows[0]?.id ?? C.ENTERTAINMENT;

  await q(`insert into auth.users (id, email, email_confirmed_at, raw_user_meta_data) values ($1, 'me@bagman.local', '2026-08-01', $2)`, [UID, {
    profile: { currency: "USD", country: "US", household: 4, payday: "biweekly", goals: ["move", "emergency fund"] },
    bigAlert: { amount: 400, since: "2026-10-01" },
    tone: "plain",
    onboarded: true,
  }]);
  await q(`insert into public.categories (id, user_id, key, label, icon, color, kind, essential) values
    ($1, $2, 'pets', 'Pets', 'paw', '#a16207', 'spend', true), ($3, $2, 'side_gig', 'Side gig', 'income', '#16a34a', 'income', null)`,
    [id("8111", 1), UID, id("8111", 2)]);
  C.pets = id("8111", 1);
  C.side = id("8111", 2);

  await q(`insert into public.plaid_items (id, user_id, plaid_item_id, access_token, institution_id, institution_name, status, last_synced_at, provider)
    values ($1, $2, 'item-made-up-1', 'access-made-up-not-real', 'ins_made_up', 'Made-up Credit Union', 'good', '2026-11-30T12:00:00Z', 'plaid')`, [ITEM, UID]);
  const acct = (aid, name, type, extra = {}) => q(
    `insert into public.accounts (id, user_id, item_id, plaid_account_id, name, type, subtype, current_balance, available_balance, credit_limit, currency,
       included, manual, apr, debt_payment, original_amount, pay_match, pay_amount, pay_day, owed_as_of, affirm_loan_id, custom_name)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'USD', $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21)`,
    [aid, UID, extra.manual ? null : ITEM, extra.manual ? null : `pa-${name.toLowerCase().replace(/\W+/g, "-")}`, name, type, extra.subtype ?? null,
      extra.balance ?? 0, extra.available ?? null, extra.limit ?? null, extra.included ?? true, extra.manual ?? false, extra.apr ?? null,
      extra.pay ?? null, extra.original ?? null, extra.match ?? null, extra.payAmount ?? null, extra.payDay ?? null, extra.owedAsOf ?? null,
      extra.loan ?? null, extra.custom ?? null]);
  await acct(A.checking, "Everyday Checking", "depository", { subtype: "checking", balance: 2412.37, available: 2390.11 });
  await acct(A.savings, "Rainy Day Savings", "depository", { subtype: "savings", balance: 1850, available: 1850 });
  await acct(A.card, "Cashback Card", "credit", { subtype: "credit card", balance: 734.52, limit: 3000, apr: 24.99, pay: 35 });
  await acct(A.off, "Old Joint Checking", "depository", { subtype: "checking", balance: 96.4, included: false, custom: "Mom's old account" });
  await acct(A.affirm, "Affirm: Sofa", "loan", { manual: true, balance: 412.5, pay: 68.75, original: 825, match: "affirm", payAmount: 68.75, payDay: 14, owedAsOf: "2026-11-14", loan: "MADE-UP-7Q2L" });
  await acct(A.car, "Car loan", "loan", { subtype: "auto", balance: 8120.44, apr: 6.9, pay: 289, original: 14000 });

  const r = rng(49);
  let n = 0;
  const txns = [];
  const tx = (account, date, amount, name, category, extra = {}) => {
    const t = { id: id("9111", ++n), account, date, amount: money(amount), name, category, ...extra };
    txns.push(t);
    return t;
  };
  const shops = [
    ["GROCERIES", ["FRESH MART #12", "MADE-UP FOODS", "CORNER GROCER"], 25, 140],
    ["FOOD_AND_DRINK", ["TACO SPOT", "BEAN THERE CAFE", "PIZZA PALACE"], 6, 48],
    ["GENERAL_MERCHANDISE", ["TARGET-ISH STORE", "AMAZING ONLINE", "DOLLAR PLUS"], 8, 160],
    ["TRANSPORTATION", ["GAS N GO", "QUICK FUEL"], 30, 65],
    ["PERSONAL_CARE", ["CLIP JOINT"], 18, 40],
    ["MEDICAL", ["NEIGHBORHOOD PHARMACY"], 5, 60],
  ];
  for (const m of MONTHS) {
    // Pay, every other Friday-ish, and a side gig.
    for (const d of ["03", "17"]) tx(A.checking, `${m}-${d}`, -1450 - Math.round(r() * 80), "PAYROLL MADE-UP EMPLOYER", C.INCOME);
    tx(A.checking, `${m}-21`, -120 - Math.round(r() * 60), "ETSY-ISH PAYOUT", C.side);
    // Bills.
    tx(A.checking, `${m}-01`, 1395, "SUNNY ACRES RENT", C.RENT_AND_UTILITIES);
    tx(A.checking, `${m}-09`, 88.4 + Math.round(r() * 2000) / 100, "MADE-UP POWER CO", C.RENT_AND_UTILITIES);
    tx(A.card, `${m}-05`, 15.49, "NETFLIX-ISH", subs);
    tx(A.card, `${m}-11`, 11.99, "SPOTIFY-ISH", subs);
    // Transfers, card payment, loan payments.
    tx(A.checking, `${m}-04`, 200, "TRANSFER TO SAVINGS", C.TRANSFER_OUT);
    tx(A.savings, `${m}-04`, -200, "TRANSFER FROM CHECKING", C.TRANSFER_IN);
    tx(A.checking, `${m}-25`, 400, "CASHBACK CARD PAYMENT", C.CREDIT_CARD_PAYMENT);
    tx(A.card, `${m}-25`, -400, "PAYMENT THANK YOU", C.CREDIT_CARD_PAYMENT);
    tx(A.checking, `${m}-14`, 68.75, "AFFIRM PAYMENT", C.LOAN_PAYMENTS, { loanPayment: A.affirm });
    tx(A.checking, `${m}-20`, 289, "AUTO LOAN PMT", C.LOAN_PAYMENTS, { loanPayment: A.car });
    tx(A.car, `${m}-20`, -289, "PAYMENT", C.LOAN_PAYMENTS);
    // Everyday spending, on checking and the card.
    for (let i = 0; i < 78; i++) {
      const [key, names, lo, hi] = shops[Math.floor(r() * shops.length)];
      const day = String(1 + Math.floor(r() * 28)).padStart(2, "0");
      tx(r() < 0.55 ? A.card : A.checking, `${m}-${day}`, lo + r() * (hi - lo), names[Math.floor(r() * names.length)], C[key], r() < 0.1 ? { tags: ["family"] } : {});
    }
    // The switched-off account still has activity of its own.
    tx(A.off, `${m}-10`, 42.15, "MADE-UP CABLE", C.RENT_AND_UTILITIES);
    tx(A.off, `${m}-12`, -42.15, "DEPOSIT", C.INCOME);
  }
  // Pending and posted pairs (the bank's pending row, then the posted one with its own id and final amount).
  for (const [i, [day, pend, post, name]] of [["2026-11-27", 54.12, 54.12, "FRESH MART #12"], ["2026-11-28", 30, 36.5, "TACO SPOT"], ["2026-11-29", 1, 47.8, "GAS N GO"]].entries()) {
    tx(A.card, day, pend, name, C[i === 0 ? "GROCERIES" : i === 1 ? "FOOD_AND_DRINK" : "TRANSPORTATION"], { pending: true, plaid: `pend-${i}` });
    tx(A.card, day, post, name, C[i === 0 ? "GROCERIES" : i === 1 ? "FOOD_AND_DRINK" : "TRANSPORTATION"], { plaid: `post-${i}` });
  }
  tx(A.card, "2026-11-30", 22.4, "BEAN THERE CAFE", C.FOOD_AND_DRINK, { pending: true });
  // Refunds: smaller than the month's spending in their category, and one bigger (a return of last month's buy).
  const refunds = [
    tx(A.card, "2026-09-19", -39.99, "AMAZING ONLINE REFUND", C.GENERAL_MERCHANDISE),
    tx(A.checking, "2026-10-08", -12.5, "FRESH MART #12 RETURN", C.GROCERIES),
    tx(A.card, "2026-11-06", -64, "TARGET-ISH STORE RETURN", C.GENERAL_MERCHANDISE),
    tx(A.card, "2026-10-30", -210, "CLIP JOINT REFUND", C.pets), // more than October's Pets spending: floored at 0
  ];
  tx(A.card, "2026-10-02", 35.25, "PET PALACE", C.pets);
  tx(A.card, "2026-09-12", 61.1, "PET PALACE", C.pets);
  // An ignored row and a by-hand row.
  tx(A.checking, "2026-10-15", 500, "DUPLICATE CHARGE (BANK ERROR)", C.OTHER, { ignored: true });
  tx(A.checking, "2026-11-03", 20, "Cash for yard sale", C.OTHER, { manual: true, plaid: null, note: "made-up note" });
  // A charge split three ways, and one split two ways that leaves part on its own category.
  const split1 = tx(A.card, "2026-10-12", 182.3, "TARGET-ISH STORE", C.GENERAL_MERCHANDISE, { custom: "Target run" });
  const split2 = tx(A.checking, "2026-11-16", 96, "MADE-UP WAREHOUSE", C.GROCERIES);
  // A charge in no category at all, and a credit in none.
  tx(A.card, "2026-09-23", 17.77, "MYSTERY MERCHANT", null);
  tx(A.checking, "2026-11-22", -15, "VENMO-ISH FROM A FRIEND", null);

  for (const t of txns) {
    await q(`insert into public.transactions (id, user_id, account_id, plaid_transaction_id, date, amount, name, merchant_name, pending, category_id, custom_name,
        note, ignored, tags, manual, currency)
      values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, 'USD')`,
      [t.id, UID, t.account, t.plaid === undefined ? `pt-${t.id.slice(-6)}` : t.plaid, t.date, t.amount, t.name, t.name.split(" ")[0], t.pending ?? false, t.category,
        t.custom ?? null, t.note ?? null, t.ignored ?? false, t.tags ?? [], t.manual ?? false]);
    if (t.loanPayment) await q("insert into public.loan_payments (transaction_id, account_id, user_id) values ($1, $2, $3)", [t.id, t.loanPayment, UID]);
  }
  const split = (t, amount, category, note) => q("insert into public.transaction_splits (user_id, transaction_id, amount, category_id, note) values ($1, $2, $3, $4, $5)", [UID, t.id, amount, category, note]);
  await split(split1, 64.1, C.GROCERIES, "food part");
  await split(split1, 28.2, C.PERSONAL_CARE, null);
  await split(split1, 90, C.GENERAL_MERCHANDISE, "the rest, filed the same");
  await split(split2, 40, C.pets, "dog food");

  // Repeating charges and pay.
  const stream = (sid, name, freq, avg, extra = {}) => q(
    `insert into public.recurring (id, user_id, plaid_stream_id, account_id, merchant_name, frequency, average_amount, last_amount, last_date, next_date, is_income,
       active, status, category_id, ended_on, my_amount, my_frequency, my_next, my_category_id)
     values ($1, $2, $3, $4, $5, $6, $7, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)`,
    [sid, UID, `stream-${sid.slice(-4)}`, extra.account ?? A.checking, name, freq, avg, extra.last ?? "2026-11-05", extra.next ?? "2026-12-05", extra.income ?? false,
      extra.active ?? true, extra.status ?? "MATURE", extra.category ?? null, extra.ended ?? null, extra.myAmount ?? null, extra.myFreq ?? null, extra.myNext ?? null, extra.myCat ?? null]);
  await stream(id("7111", 1), "Netflix-ish", "MONTHLY", 15.49, { account: A.card, category: subs });
  await stream(id("7111", 2), "Spotify-ish", "MONTHLY", 11.99, { account: A.card, category: subs, myAmount: 12.99 });
  await stream(id("7111", 3), "Sunny Acres Rent", "MONTHLY", 1395, { last: "2026-11-01", next: "2026-12-01", category: C.RENT_AND_UTILITIES });
  await stream(id("7111", 4), "Payroll", "BIWEEKLY", 1490, { income: true, category: C.INCOME, myFreq: "SEMI_MONTHLY", myNext: "2026-12-03" });
  await stream(id("7111", 5), "Gym-ish", "MONTHLY", 29.99, { status: "TOMBSTONED", active: false, ended: "2026-10-01" });
  await stream(id("7111", 6), "Made-up Cable", "MONTHLY", 42.15, { account: A.off, category: C.RENT_AND_UTILITIES }); // on the switched-off account

  await q(`insert into public.rules (user_id, match, amount_min, amount_max, category_id, rename, ignore, add_tags, account_id, day_from, day_to, direction) values
    ($1, 'PET PALACE', null, null, $2, 'Pet Palace', false, '{family}', null, null, null, 'out'),
    ($1, 'DUPLICATE', 400, 600, null, null, true, '{}', $3, 10, 20, null),
    ($1, 'ETSY', null, null, $4, null, false, '{}', null, null, null, 'in')`, [UID, C.pets, A.checking, C.side]);
  await q(`insert into public.planned (user_id, name, amount, income, day, note, active) values
    ($1, 'Birthday money from Gramma-ish', 50, true, 12, null, true), ($1, 'Daycare', 260, false, 1, 'made-up', true), ($1, 'Old plan', 99, false, 20, null, false)`, [UID]);
  await q(`insert into public.budgets (user_id, category_id, amount) values ($1, $2, 500), ($1, $3, 180), ($1, $4, 75)`, [UID, C.GROCERIES, C.FOOD_AND_DRINK, C.pets]);
  await q(`insert into public.receipts (user_id, source, message_id, merchant, amount, charged, receipt_date, order_ref, files, transaction_id, matched, tax, note, hidden) values
    ($1, 'email', 'msgmadeup01', 'Target-ish Store', 182.3, 182.3, '2026-10-12', 'ORD-1', '[{"name":"r1.pdf","file":"${"a".repeat(64)}.pdf"}]', $2, 'auto', false, null, false),
    ($1, 'upload', null, 'Neighborhood Pharmacy', 18.4, null, '2026-11-02', null, '[]', null, 'none', true, 'made-up HSA', false),
    ($1, 'email', 'msgmadeup02', 'Amazing Online', 39.99, 39.99, '2026-09-19', 'ORD-2', '[]', $3, 'hand', false, null, true)`, [UID, split1.id, refunds[0].id]);
  await q(`insert into public.affirm_plans (user_id, loan_id, merchant, amount, total, finance_charge, schedule, status, paid, remaining, next_due, next_amount, per_payment, account_id)
    values ($1, 'MADE-UP-7Q2L', 'Made-up Sofas', 825, 825, 0, '[{"due":"2026-12-14","amount":68.75}]', 'open', 412.5, 412.5, '2026-12-14', 68.75, 68.75, $2)`, [UID, A.affirm]);
  await q(`insert into public.affirm_events (user_id, message_id, kind, loan_id, merchant, amount, event_date, data) values
    ($1, 'affmadeup1', 'plan', 'MADE-UP-7Q2L', 'Made-up Sofas', 825, '2026-06-14', '{}'), ($1, 'affmadeup2', 'payment', 'MADE-UP-7Q2L', null, 68.75, '2026-11-14', '{}')`, [UID]);
  await q(`insert into public.cal_changes (user_id, item, op, on_date, to_date) values ($1, $2, 'move', '2026-12-01', '2026-12-02')`, [UID, `s:${id("7111", 3)}`]);
  await q(`insert into public.cal_changes (user_id, item, op, to_date, name, amount, income) values ($1, 'once', 'add', '2026-12-18', 'Yard sale', 120, true)`, [UID]);
  await q(`insert into public.bookmarks (user_id, kind, href, label) values ($1, 'page', '/budgets', 'Budgets')`, [UID]);
  const thread = (await q(`insert into public.chat_threads (user_id, title, provider) values ($1, 'Can we afford the move?', 'claude') returning id`, [UID])).rows[0].id;
  await q(`insert into public.chat_messages (thread_id, user_id, role, content) values ($1, $2, 'user', 'made-up question'), ($1, $2, 'assistant', 'made-up answer')`, [thread, UID]);
  await q(`insert into public.gmail_link (user_id, box, email, receipts_on) values ($1, 'v1.made-up.sealed.box', 'me@example.test', true)`, [UID]);
  await q(`insert into public.receipt_mail (user_id, message_id, kind) values ($1, 'msgmadeup01', 'receipt'), ($1, 'msgmadeup09', 'not')`, [UID]);
  await q(`insert into public.action_log (user_id, action, by, summary, undo) values ($1, 'recategorize', 'ai', 'Filed 3 Pet Palace charges under Pets', '{"ids":[]}')`, [UID]);
  await q(`insert into public.checkins (user_id, facts, summary) values ($1, '{"left": 412}', 'made-up check-in')`, [UID]);
  await q(`insert into public.exchange_rates (date, base, quote, rate) values ('2026-11-01', 'USD', 'EUR', 0.92)`);
  return { uid: UID, accounts: A, refunds: refunds.map((t) => ({ date: t.date, category: t.category, amount: t.amount })), transactions: txns.length };
}

// Everything the pages total, read as the signed-in user, plus every table's rows.
async function snapshot(pool, uid = UID, { tables: withTables = true } = {}) {
  const c = await pool.connect();
  try {
    const out = { counts: {}, rows: {} };
    const { rows: tabs } = await c.query(`select format('%I.%I', table_schema, table_name) t from information_schema.tables
      where table_schema in ('public', 'auth') and table_type = 'BASE TABLE' order by 1`);
    for (const { t } of tabs) {
      out.counts[t] = (await c.query(`select count(*)::int n from ${t}`)).rows[0].n;
      if (withTables) out.rows[t] = (await c.query(`select coalesce(json_agg(x order by x::text), '[]') r from (select row_to_json(y)::text x from ${t} y) z`)).rows[0].r;
    }
    await c.query("begin");
    await c.query("set local role authenticated");
    await c.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: uid, role: "authenticated" })]);
    const all = async (sql, args) => (await c.query(sql, args)).rows.map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, v instanceof Date ? v.toISOString().slice(0, 10) : v])));
    out.money_by_month = await all("select month, category_id, spend::text, income::text, n::int from public.money_by_month('2026-01-01') order by 1, 2");
    out.spend_by_day = await all("select day, spend::text from public.spend_by_day('2026-01-01') order by 1");
    const totals = async (args) => (await all("select money_out::text, money_in::text from public.txn_totals(q => $1, cat => $2, acct => $3, tag => $4, start_date => $5, end_date => $6)", args))[0];
    out.txn_totals = { all: await totals([null, null, null, null, null, null]), family: await totals([null, null, null, "family", null, null]), store: await totals(["TARGET", null, null, null, null, null]), october: await totals([null, null, null, null, "2026-10-01", "2026-10-31"]) };
    for (const a of Object.values(A)) out.txn_totals[`acct ${a}`] = await totals([null, null, a, null, null, null]);
    for (const { id: cat } of await all("select distinct category_id as id from public.transactions where category_id is not null order by 1")) out.txn_totals[`cat ${cat}`] = await totals([null, cat, null, null, null, null]);
    // What Home's "Left this month" and the cash forecast start from.
    out.left = {
      accounts: await all("select a.id, a.type, a.included, public.balance(a)::text as balance, public.home_balance(a)::text as home_balance from public.accounts a order by a.id"),
      recurring: await all("select r.id, public.home_active(r) as active, public.home_average(r)::text as average, public.home_next(r) as next, public.home_frequency(r) as freq, public.home_tracked(r) as tracked from public.recurring r order by r.id"),
      planned: await all("select name, amount::text, income, day, active from public.planned order by name"),
      tracked: await all("select count(*)::int n, sum(amount)::text total from public.transactions t where public.tracked(t) and not t.ignored"),
    };
    await c.query("rollback");
    return out;
  } finally {
    c.release();
  }
}

module.exports = { seed, snapshot, UID, ACCOUNTS: A };
