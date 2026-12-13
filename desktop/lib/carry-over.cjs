// One-time carry-over: rules and hand-added loans from the old install, placed by the user's update as
// <data folder>/import/carry-over.json. Applied once at start, inside one database transaction, then the file is
// renamed to carry-over.done.json with what was done next to it. Nothing else is read from the file: no transactions,
// accounts from a bank, keys or tokens.
//
// Rules: added unless Bagman already has the same rule, then run over past transactions the way "Also update past
// transactions" does when a rule is saved by hand (newest rule wins). A transaction filed under a category listed in
// keep_categories (by key) is left alone. Loans: added as hand-added loans unless one with the same name, payment and
// original amount is there; "still owed" keeps its date (owed_as_of), and bank payments after that date are matched.
const { existsSync, readFileSync, renameSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");

const str = (v, max) => (typeof v === "string" && v.trim() && v.length <= max ? v.trim() : null);
const num = (v) => (v == null || v === "" ? null : Number.isFinite(Number(v)) ? Number(v) : NaN);
const day = (v) => { const n = num(v); return n == null ? null : Number.isInteger(n) && n >= 1 && n <= 31 ? n : NaN; };

/** Checks the file's shape. Throws on anything unexpected, so a bad file changes nothing. */
function parse(data) {
  if (!data || typeof data !== "object") throw new Error("not an object");
  const rules = (data.rules ?? []).map((r, i) => {
    const out = {
      match: str(r.match, 80), category_key: str(r.category_key, 60),
      direction: r.direction == null ? null : ["in", "out"].includes(r.direction) ? r.direction : NaN,
      amount_min: num(r.amount_min), amount_max: num(r.amount_max), day_from: day(r.day_from), day_to: day(r.day_to),
      created_at: r.created_at && !Number.isNaN(Date.parse(r.created_at)) ? new Date(r.created_at).toISOString() : null,
    };
    if (!out.match || !out.category_key || Object.values(out).some((v) => Number.isNaN(v))) throw new Error(`rule ${i + 1} isn't valid`);
    return out;
  });
  const loans = (data.loans ?? []).map((l, i) => {
    const out = {
      name: str(l.name, 80), subtype: str(l.subtype ?? "other", 40), current_balance: num(l.current_balance), apr: num(l.apr),
      debt_payment: num(l.debt_payment), original_amount: num(l.original_amount), pay_match: str(l.pay_match ?? "", 40),
      pay_amount: num(l.pay_amount), pay_day: day(l.pay_day), owed_as_of: /^\d{4}-\d{2}-\d{2}$/.test(l.owed_as_of ?? "") ? l.owed_as_of : null,
      included: l.included !== false,
    };
    if (!out.name || out.current_balance == null || out.current_balance < 0 || !out.owed_as_of || Object.values(out).some((v) => Number.isNaN(v)))
      throw new Error(`loan ${i + 1} isn't valid`);
    return out;
  });
  const keep = (data.keep_categories ?? []).map((k) => str(k, 60)).filter(Boolean);
  return { rules, loans, keep };
}

/** Same test as src/lib/rules.ts matches(), for the fields a carried-over rule has. */
function matches(r, t) {
  const m = (r.match ?? "").trim().toLowerCase();
  const a = Math.abs(Number(t.amount));
  const days = r.day_from != null || r.day_to != null;
  const from = r.day_from ?? r.day_to, to = r.day_to ?? r.day_from, d = t.date ? Number(String(t.date).slice(8, 10)) : null;
  const inDays = !days || (d != null && (from <= to ? d >= from && d <= to : d >= from || d <= to));
  return (!m || `${t.merchant_name ?? ""} ${t.name}`.toLowerCase().includes(m))
    && (r.amount_min == null || a >= Number(r.amount_min))
    && (r.amount_max == null || a <= Number(r.amount_max))
    && (!r.direction || (r.direction === "in" ? Number(t.amount) < 0 : Number(t.amount) > 0))
    && inDays;
}

const fmtDate = (d) => (d instanceof Date ? d.toISOString().slice(0, 10) : String(d ?? "").slice(0, 10));

async function carryOver(client, data) {
  const { rules, loans, keep } = parse(data);
  const users = (await client.query("select id from auth.users")).rows;
  if (users.length !== 1) throw new Error(`expected one person in Bagman, found ${users.length}`);
  const u = users[0].id;
  const cats = (await client.query("select id, key, user_id from public.categories where user_id = $1 or user_id is null", [u])).rows;
  const catId = (key) => (cats.find((c) => c.key === key && c.user_id) ?? cats.find((c) => c.key === key))?.id ?? null;
  const result = { rules_added: 0, rules_already_there: 0, rules_no_category: [], transactions_recategorized: 0, transactions_kept: 0, loans_added: 0, loans_already_there: 0, loan_payments_matched: 0 };

  await client.query("begin");
  try {
    for (const r of rules) {
      const cid = catId(r.category_key);
      if (!cid) { result.rules_no_category.push(r.match); continue; }
      const same = await client.query(
        `select 1 from public.rules where user_id = $1 and lower(match) = lower($2) and category_id = $3 and direction is not distinct from $4
           and amount_min is not distinct from $5 and amount_max is not distinct from $6 and day_from is not distinct from $7 and day_to is not distinct from $8
           and account_id is null`,
        [u, r.match, cid, r.direction, r.amount_min, r.amount_max, r.day_from, r.day_to]);
      if (same.rowCount) { result.rules_already_there++; continue; }
      await client.query(
        `insert into public.rules (user_id, match, category_id, direction, amount_min, amount_max, day_from, day_to, created_at)
         values ($1, $2, $3, $4, $5, $6, $7, $8, coalesce($9::timestamptz, now()))`,
        [u, r.match, cid, r.direction, r.amount_min, r.amount_max, r.day_from, r.day_to, r.created_at]);
      result.rules_added++;
    }

    // Every rule Bagman now has, newest first, over this person's own transactions. Only categories (the carried rules set nothing else).
    const all = (await client.query("select match, category_id, direction, amount_min, amount_max, day_from, day_to, account_id from public.rules where user_id = $1 and category_id is not null order by created_at desc", [u])).rows;
    const keepIds = new Set(keep.map(catId).filter(Boolean));
    const txs = (await client.query("select id, name, merchant_name, amount, date, account_id, category_id from public.transactions where user_id = $1", [u])).rows;
    const changes = new Map();
    for (const t of txs) {
      const r = all.find((x) => (!x.account_id || x.account_id === t.account_id) && matches(x, { ...t, date: fmtDate(t.date) }));
      if (!r || r.category_id === t.category_id) continue;
      if (t.category_id && keepIds.has(t.category_id)) { result.transactions_kept++; continue; }
      if (!changes.has(r.category_id)) changes.set(r.category_id, []);
      changes.get(r.category_id).push(t.id);
    }
    for (const [cid, ids] of changes) {
      await client.query("update public.transactions set category_id = $1 where id = any($2::uuid[])", [cid, ids]);
      result.transactions_recategorized += ids.length;
    }

    for (const l of loans) {
      const same = await client.query(
        "select 1 from public.accounts where user_id = $1 and manual and type = 'loan' and name = $2 and debt_payment is not distinct from $3 and original_amount is not distinct from $4",
        [u, l.name, l.debt_payment, l.original_amount]);
      if (same.rowCount) { result.loans_already_there++; continue; }
      await client.query(
        `insert into public.accounts (user_id, name, type, subtype, current_balance, apr, debt_payment, original_amount, pay_match, pay_amount, pay_day, owed_as_of, included, manual)
         values ($1, $2, 'loan', $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, true)`,
        [u, l.name, l.subtype, l.current_balance, l.apr, l.debt_payment, l.original_amount, l.pay_match, l.pay_amount, l.pay_day, l.owed_as_of, l.included]);
      result.loans_added++;
    }
    if (result.loans_added) result.loan_payments_matched = (await client.query("select public.match_loan_payments_for($1) as n", [u])).rows[0].n;
    await client.query("commit");
  } catch (e) {
    await client.query("rollback").catch(() => {});
    throw e;
  }
  return result;
}

/** Runs the carry-over if the file is there. Returns what was done, or null. Never throws: a failure is logged and the file stays. */
async function runCarryOver(pool, dataDir, log = () => {}) {
  const file = join(dataDir, "import", "carry-over.json");
  if (!pool || !existsSync(file)) return null;
  const client = await pool.connect();
  try {
    const result = await carryOver(client, JSON.parse(readFileSync(file, "utf8")));
    writeFileSync(join(dataDir, "import", "carry-over.result.json"), JSON.stringify({ at: new Date().toISOString(), ...result }, null, 2));
    renameSync(file, join(dataDir, "import", "carry-over.done.json"));
    log(`[carry-over] ${JSON.stringify(result)}`);
    return result;
  } catch (e) {
    log(`[carry-over] not applied: ${e?.message}`);
    try { writeFileSync(join(dataDir, "import", "carry-over.result.json"), JSON.stringify({ at: new Date().toISOString(), error: e?.message }, null, 2)); } catch {}
    return null;
  } finally {
    client.release();
  }
}

module.exports = { carryOver, runCarryOver, parse, matches };
