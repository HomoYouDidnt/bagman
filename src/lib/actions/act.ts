// Runs the actions in catalog.ts as the signed-in person (row security decides whose rows they are), writes each one
// to the activity log with what it takes to put it back, and undoes them from there. Used by /api/act, which both the
// app's own buttons and Ask Bagman's confirmed offers call. Ask Bagman never calls this itself: its offer only shows
// up as a card, and the person's press on that card is what sends it here.
import type { SupabaseClient } from "@supabase/supabase-js";
import { ACTION, check } from "@/lib/actions/catalog";
import { loadCalendar } from "@/lib/bills-calendar-load";
import { nextDueOn } from "@/lib/bills-calendar";

const TABLES = ["recurring", "cal_changes", "planned", "accounts", "transactions", "rules", "funds"] as const;
type Table = (typeof TABLES)[number];
export type Step =
  | { op: "update"; table: Table; id: string; set: Record<string, unknown> }
  | { op: "delete"; table: Table; id: string }
  | { op: "insert"; table: Table; row: Record<string, unknown> };
type Ctx = { db: SupabaseClient; uid: string; today: string };
type Done = { summary: string; undo: Step[] | null };
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- each executor's args were checked against its schema
type Args = Record<string, any>;

/** A problem the person can act on: its message is shown as is. */
export class Refused extends Error {}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ITEM = /^(s|l|p):([0-9a-f-]{36})$/i;
const norm = (s: string | null | undefined) => (s ?? "").toLowerCase().replace(/\s+/g, " ").trim();

async function ok<T>(p: PromiseLike<{ data: T; error: { message: string } | null }>, what = "Couldn't save that.") {
  const { data, error } = await p;
  if (error) throw new Refused(/Review it first/.test(error.message) ? error.message : what);
  return data;
}

/** One row by id, or by name (exact first, then contains). Several with one name: the newest. Different names: ask. */
async function pick<T extends { id: string }>(rows: T[], ref: string, nameOf: (r: T) => string, newest: (r: T) => string, what: string): Promise<T> {
  const id = ITEM.exec(ref)?.[2] ?? (UUID.test(ref) ? ref : null);
  if (id) {
    const r = rows.find((x) => x.id === id);
    if (!r) throw new Refused(`I couldn't find that ${what}.`);
    return r;
  }
  const want = norm(ref);
  let hits = rows.filter((r) => norm(nameOf(r)) === want);
  if (!hits.length) hits = rows.filter((r) => norm(nameOf(r)).includes(want) || (want.length >= 4 && want.includes(norm(nameOf(r)))));
  if (!hits.length) throw new Refused(`I couldn't find a ${what} called "${ref}".`);
  const names = [...new Set(hits.map((r) => nameOf(r)))];
  if (names.length > 1) throw new Refused(`Which ${what}: ${names.slice(0, 5).join(", ")}?`);
  return hits.sort((a, b) => newest(b).localeCompare(newest(a)))[0];
}

type Rec = { id: string; merchant_name: string; last_date: string | null; active: boolean; cal_review: string; is_income: boolean;
  ended_on: string | null; my_amount: number | null; my_frequency: string | null; my_next: string | null; my_category_id: string | null; home_tracked: boolean };
// A repeating charge by name is one on an account you count: "cancel Netflix" never lands on a switched-off account's
// Netflix (0.5.1 searched every account). By id (a button on a row you pressed) it's that row, wherever it is.
const stream = async (c: Ctx, ref: string, only?: (r: Rec) => boolean) => {
  // every account: by id it's the row you pressed; by name only switched-on ones are searched, below
  const rows = (await ok(c.db.from("recurring").select("id, merchant_name, last_date, active, cal_review, is_income, ended_on, my_amount, my_frequency, my_next, my_category_id, home_tracked").eq("user_id", c.uid))) as Rec[];
  const byId = !!ITEM.exec(ref) || UUID.test(ref);
  const mine = byId ? rows : rows.filter((r) => r.home_tracked);
  const pool = only ? mine.filter(only) : mine;
  try {
    return { s: await pick(pool.length ? pool : mine, ref, (r) => r.merchant_name, (r) => `${r.active ? 1 : 0}${r.last_date ?? ""}`, "repeating charge"), all: mine };
  } catch (e) {
    if (!byId && e instanceof Refused && rows.some((r) => !r.home_tracked && norm(r.merchant_name).includes(norm(ref))))
      throw new Refused(`${ref} is on an account you switched off, so it isn't yours here. Switch the account on in Accounts to change it.`);
    throw e;
  }
};
const category = async (c: Ctx, label: string) => {
  const rows = (await ok(c.db.from("categories").select("id, label, key"))) as { id: string; label: string; key: string | null }[];
  return pick(rows, label, (r) => r.label, () => "", "category");
};
type Acct = { id: string; name: string; custom_name: string | null; manual: boolean; type: string; included: boolean; pay_amount: number | null; pay_day: number | null; pay_match: string | null; apr: number | null };
const account = async (c: Ctx, ref: string, only?: (a: Acct) => boolean, what = "account") => {
  // every account: you name the account to change (switching one back on, renaming it); a fund's filter is savingsLike
  const rows = (await ok(c.db.from("accounts").select("id, name, custom_name, manual, type, included, pay_amount, pay_day, pay_match, apr").eq("user_id", c.uid))) as Acct[];
  return pick(only ? rows.filter(only) : rows, ref, (a) => a.custom_name || a.name, () => "", what);
};
type FundRow = { id: string; name: string; target: number; saved: number; account_id: string | null; sort: number; saved_month: string | null; saved_month_amount: number; created_at: string; user_id: string };
// every account: the rows themselves, to change or undo; what a fund counts is loadFunds' (funds-load.ts)
const funds = async (c: Ctx) => (await ok(c.db.from("funds").select("*").eq("user_id", c.uid), "Funds aren't set up yet. Restart Bagman to finish its update.")) as FundRow[];
// The accounts a fund can count: cash you keep in the bank (savings, checking, money market), never a card or a loan,
// and only one you count: a switched-off account isn't your money.
const savingsLike = (a: Acct) => a.type === "depository" && a.included;
const fundAccount = async (c: Ctx, ref: string) => {
  try {
    return await account(c, ref, savingsLike, "savings account");
  } catch (e) {
    if (!(e instanceof Refused)) throw e;
    const off = await account(c, ref, (a) => a.type === "depository" && !a.included).catch(() => null);
    if (off) throw new Refused(`${off.custom_name || off.name} is switched off, so a fund can't count it. Switch it on in Accounts first.`);
    throw e;
  }
};
const prior = <T extends Record<string, unknown>>(row: T, keys: string[]) => Object.fromEntries(keys.map((k) => [k, row[k] ?? null]));
const upd = async (c: Ctx, table: Table, id: string, set: Record<string, unknown>, before: Record<string, unknown>): Promise<Step> => {
  await ok(c.db.from(table).update(set).eq("id", id));
  return { op: "update", table, id, set: before };
};

// A payment on the calendar, as the calendar shows it on that day (a moved one is found by the day it moved from).
type Pay = { item: string; on: string; name: string; amount: number; income: boolean; once?: string };
async function payment(c: Ctx, ref: string, date: string): Promise<Pay> {
  const cal = await loadCalendar(c.db, c.uid, date.slice(0, 7), c.today);
  const at = cal.events.filter((e) => e.item && (e.date === date || e.movedFrom === date));
  const m = ITEM.exec(ref);
  const exact = at.filter((e) => norm(e.name) === norm(ref));
  const hits = m ? at.filter((e) => e.item === `${m[1]}:${m[2]}`) : exact.length ? exact : at.filter((e) => norm(e.name).includes(norm(ref)));
  if (!hits.length) throw new Refused(`Nothing called "${ref}" is on the calendar on ${date}.`);
  if (new Set(hits.map((e) => e.key)).size > 1) throw new Refused(`Which one on ${date}: ${hits.map((e) => e.name).join(", ")}?`);
  const e = hits[0];
  return { item: e.item!, on: e.movedFrom ?? e.date, name: e.name, amount: e.amount, income: e.kind === "income", once: e.once ? e.changeId : undefined };
}
type Change = { id: string; item: string; op: string; on_date: string | null; to_date: string | null; name: string | null; amount: number | null; income: boolean; user_id: string; created_at: string };
async function setChange(c: Ctx, p: Pay, op: "skip" | "paid" | "hide" | "move", to?: string): Promise<Step[]> {
  const old = (await ok(c.db.from("cal_changes").select("*").eq("user_id", c.uid).eq("item", p.item).eq("on_date", p.on).neq("op", "add"))) as Change[];
  const undo: Step[] = [];
  for (const o of old) {
    await ok(c.db.from("cal_changes").delete().eq("id", o.id));
    undo.push({ op: "insert", table: "cal_changes", row: o });
  }
  const made = (await ok(c.db.from("cal_changes").insert({ item: p.item, op, on_date: p.on, to_date: to ?? null, name: p.name.slice(0, 80), amount: p.amount > 0 ? p.amount : null, income: p.income }).select("id").single())) as { id: string };
  undo.push({ op: "delete", table: "cal_changes", id: made.id });
  return undo;
}
const money = (n: number) => `$${Number(n).toFixed(2)}`;

const RUN: Record<string, (c: Ctx, a: Args) => Promise<Done>> = {
  "recurring.cancel": async (c, a) => {
    const { s } = await stream(c, a.stream, (r) => !r.ended_on && !r.is_income);
    const on = a.on ?? c.today;
    // Off everywhere that lists live charges (they all read active), and ended for the calendar and the recharge check.
    const undo = [await upd(c, "recurring", s.id, on <= c.today ? { ended_on: on, active: false } : { ended_on: on }, prior(s, on <= c.today ? ["ended_on", "active"] : ["ended_on"]))];
    return { summary: `Marked ${s.merchant_name} as cancelled from ${on}.`, undo };
  },
  "recurring.restore": async (c, a) => {
    const { s, all } = await stream(c, a.stream, (r) => !!r.ended_on);
    if (!s.ended_on) throw new Refused(`${s.merchant_name} isn't marked as cancelled.`);
    // A cancel covers every copy with that name (a bank can start a fresh one), so a restore does too.
    const undo: Step[] = [];
    for (const r of all.filter((x) => x.ended_on && norm(x.merchant_name) === norm(s.merchant_name) && x.is_income === s.is_income))
      undo.push(await upd(c, "recurring", r.id, r.cal_review === "new" ? { ended_on: null } : { ended_on: null, active: true }, prior(r, ["ended_on", "active"])));
    return { summary: `Put ${s.merchant_name} back as active.`, undo };
  },
  "recurring.edit": async (c, a) => {
    const { s } = await stream(c, a.stream);
    const set: Record<string, unknown> = {};
    if (a.amount != null) set.my_amount = a.amount;
    if (a.frequency) set.my_frequency = a.frequency;
    if (a.next) set.my_next = a.next;
    if (a.category) set.my_category_id = (await category(c, a.category)).id;
    const undo = [await upd(c, "recurring", s.id, set, prior(s, Object.keys(set)))];
    return { summary: `Changed ${s.merchant_name}.`, undo };
  },
  "recurring.reset": async (c, a) => {
    const { s } = await stream(c, a.stream);
    const keys = ["my_amount", "my_frequency", "my_next", "my_category_id"];
    const undo = [await upd(c, "recurring", s.id, Object.fromEntries(keys.map((k) => [k, null])), prior(s, keys))];
    return { summary: `${s.merchant_name} uses the bank's numbers again.`, undo };
  },
  "recurring.show": async (c, a) => {
    const { s } = await stream(c, a.stream);
    const undo = [await upd(c, "recurring", s.id, { active: a.shown, cal_review: a.shown ? "yes" : "no" }, prior(s, ["active", "cal_review"]))];
    return { summary: a.shown ? `Showing ${s.merchant_name}.` : `Hid ${s.merchant_name}.`, undo };
  },
  "calendar.review": async (c, a) => {
    const review = a.add ? "yes" : "no";
    try {
      const { s } = await stream(c, a.item, (r) => r.cal_review === "new");
      const undo = [await upd(c, "recurring", s.id, { cal_review: review, active: a.add }, prior(s, ["cal_review", "active"]))];
      return { summary: a.add ? `Added ${s.merchant_name} to the calendar.` : `${s.merchant_name} isn't a repeat payment.`, undo };
    } catch (e) {
      if (!(e instanceof Refused)) throw e;
      const l = await account(c, a.item, (x) => x.manual && x.type === "loan", "loan");
      // every account: one row by id, for its undo
      const before = (await ok(c.db.from("accounts").select("cal_review").eq("id", l.id).single())) as { cal_review: string };
      const undo = [await upd(c, "accounts", l.id, { cal_review: review }, before)];
      return { summary: a.add ? `Added ${l.custom_name || l.name} to the calendar.` : `${l.custom_name || l.name} stays off the calendar.`, undo };
    }
  },
  "payment.skip": async (c, a) => {
    const p = await payment(c, a.item, a.date);
    if (p.once) return { summary: `Removed ${p.name} on ${a.date}.`, undo: await dropOnce(c, p.once) };
    return { summary: `Skipped ${p.name} on ${p.on}.`, undo: await setChange(c, p, "skip") };
  },
  "payment.hide": async (c, a) => {
    const p = await payment(c, a.item, a.date);
    if (p.once) return { summary: `Removed ${p.name} on ${a.date}.`, undo: await dropOnce(c, p.once) };
    return { summary: `Hid ${p.name} on ${p.on}.`, undo: await setChange(c, p, "hide") };
  },
  "payment.paid": async (c, a) => {
    const p = await payment(c, a.item, a.date);
    if (p.once) throw new Refused(`${p.name} is a one-time item you added: remove it once it's paid.`);
    return { summary: `Marked ${p.name} on ${p.on} as paid.`, undo: await setChange(c, p, "paid") };
  },
  "payment.move": async (c, a) => {
    const p = await payment(c, a.item, a.date);
    if (p.once) {
      const old = (await ok(c.db.from("cal_changes").select("to_date").eq("id", p.once).single())) as { to_date: string };
      await ok(c.db.from("cal_changes").update({ to_date: a.to }).eq("id", p.once));
      return { summary: `Moved ${p.name} to ${a.to}.`, undo: [{ op: "update", table: "cal_changes", id: p.once, set: old }] };
    }
    if (a.to === p.on) throw new Refused("That's the day it's already on.");
    return { summary: `Moved ${p.name} from ${p.on} to ${a.to}.`, undo: await setChange(c, p, "move", a.to) };
  },
  "payment.reset": async (c, a) => {
    const rows = ((await ok(c.db.from("cal_changes").select("*").eq("user_id", c.uid).neq("op", "add"))) as Change[])
      .filter((r) => r.on_date === a.date || r.to_date === a.date);
    const m = ITEM.exec(a.item);
    const hits = m ? rows.filter((r) => r.item === `${m[1]}:${m[2]}`) : rows.filter((r) => norm(r.name).includes(norm(a.item)));
    if (hits.length !== 1) throw new Refused(hits.length ? "Which one?" : `You haven't changed "${a.item}" on ${a.date}.`);
    await ok(c.db.from("cal_changes").delete().eq("id", hits[0].id));
    return { summary: `${hits[0].name ?? "That payment"} is back as Bagman had it.`, undo: [{ op: "insert", table: "cal_changes", row: hits[0] }] };
  },
  "calendar.add_once": async (c, a) => {
    const made = (await ok(c.db.from("cal_changes").insert({ item: "once", op: "add", to_date: a.date, name: a.name, amount: a.amount, income: !!a.income }).select("id").single())) as { id: string };
    return { summary: `Added ${a.name}, ${money(a.amount)} on ${a.date}.`, undo: [{ op: "delete", table: "cal_changes", id: made.id }] };
  },
  "planned.edit": async (c, a) => {
    const rows = (await ok(c.db.from("planned").select("id, name, amount, income, day, note, active, created_at").eq("user_id", c.uid))) as ({ id: string; name: string; created_at: string } & Record<string, unknown>)[];
    const p = await pick(rows, a.planned, (r) => r.name, (r) => r.created_at, "planned item");
    const set = Object.fromEntries(Object.entries({ name: a.name, amount: a.amount, day: a.day, active: a.active }).filter(([, v]) => v !== undefined));
    if (!Object.keys(set).length) throw new Refused("Say what to change.");
    const undo = [await upd(c, "planned", p.id, set, prior(p, Object.keys(set)))];
    return { summary: `Changed ${p.name}.`, undo };
  },
  "planned.remove": async (c, a) => {
    const rows = (await ok(c.db.from("planned").select("*").eq("user_id", c.uid))) as ({ id: string; name: string; created_at: string } & Record<string, unknown>)[];
    const p = await pick(rows, a.planned, (r) => r.name, (r) => r.created_at, "planned item");
    await ok(c.db.from("planned").delete().eq("id", p.id));
    return { summary: `Removed ${p.name}.`, undo: [{ op: "insert", table: "planned", row: p }] };
  },
  "debt.add_personal": async (c, a) => {
    const made = (await ok(c.db.from("accounts").insert({ name: a.name, type: "loan", subtype: "other", current_balance: a.owed, manual: true }).select("id").single())) as { id: string };
    const undo: Step[] = [{ op: "delete", table: "accounts", id: made.id }];
    try {
      await ok(c.db.from("accounts").update({ pay_match: (a.match ?? a.name).slice(0, 40), pay_amount: a.payment, pay_day: a.day, debt_payment: a.payment, original_amount: a.owed, cal_review: "yes",
        // A new debt's first payment is the next due day from today, so a day already past this month never shows as paid.
        pay_next: a.first ?? nextDueOn(a.day, c.today) }).eq("id", made.id));
      // "Still owed" as of today: only payments from here on count toward it.
      await ok(c.db.rpc("set_manual_owed", { account: made.id, owed: a.owed }));
      await c.db.rpc("match_loan_payments");
    } catch (e) {
      await c.db.from("accounts").delete().eq("id", made.id);
      throw e;
    }
    return { summary: `Added ${a.name}: ${money(a.owed)} owed, ${money(a.payment)} a month on day ${a.day}${a.first ? `, starting ${a.first}` : ""}.`, undo };
  },
  "loan.edit": async (c, a) => {
    const l = await account(c, a.loan, (x) => x.manual && x.type === "loan", "loan");
    // A new next date brings its day of the month with it, unless you gave the day too.
    const set: Record<string, unknown> = Object.fromEntries(Object.entries({ pay_amount: a.payment, debt_payment: a.payment, pay_day: a.day ?? (a.next ? Number(a.next.slice(8, 10)) : undefined), pay_next: a.next, pay_match: a.match, apr: a.apr }).filter(([, v]) => v !== undefined));
    if (!Object.keys(set).length) throw new Refused("Say what to change.");
    // Your payment, day or next date wins over Affirm's mail from now on; undo puts the flag back as it was.
    if (["pay_amount", "pay_day", "pay_next"].some((k) => k in set)) set.pay_by_hand = true;
    // every account: one row by id, for its undo
    const before = (await ok(c.db.from("accounts").select(Object.keys(set).join(", ")).eq("id", l.id).single())) as unknown as Record<string, unknown>;
    const undo = [await upd(c, "accounts", l.id, set, before)];
    await c.db.rpc("match_loan_payments");
    return { summary: `Changed ${l.custom_name || l.name}.`, undo };
  },
  "account.include": async (c, a) => {
    const x = await account(c, a.account);
    const undo = [await upd(c, "accounts", x.id, { included: a.included }, prior(x, ["included"]))];
    return { summary: a.included ? `Counting ${x.custom_name || x.name}.` : `Leaving ${x.custom_name || x.name} out of your totals.`, undo };
  },
  "account.rename": async (c, a) => {
    const x = await account(c, a.account);
    const undo = [await upd(c, "accounts", x.id, { custom_name: a.name }, prior(x, ["custom_name"]))];
    return { summary: `Renamed ${x.custom_name || x.name} to ${a.name}.`, undo };
  },
  "account.delete": async (c, a) => {
    const x = await account(c, a.account, (y) => y.manual, "hand-added account");
    await ok(c.db.from("accounts").delete().eq("id", x.id));
    return { summary: `Deleted ${x.custom_name || x.name}.`, undo: null };
  },
  "transaction.edit": async (c, a) => {
    // every account: the one row you pressed, by id (the Transactions list shows every account's)
    const t = (await ok(c.db.from("transactions").select("id, name, category_id, custom_name, note, ignored").eq("id", a.transaction).maybeSingle())) as Record<string, unknown> | null;
    if (!t) throw new Refused("I couldn't find that transaction.");
    const set: Record<string, unknown> = {};
    if (a.category) set.category_id = (await category(c, a.category)).id;
    if (a.name) set.custom_name = a.name;
    if (a.note !== undefined) set.note = a.note;
    if (a.ignored !== undefined) set.ignored = a.ignored;
    if (!Object.keys(set).length) throw new Refused("Say what to change.");
    const undo = [await upd(c, "transactions", a.transaction, set, prior(t, Object.keys(set)))];
    return { summary: `Changed ${t.custom_name || t.name}.`, undo };
  },
  "transaction.delete": async (c, a) => {
    // every account: the one row you pressed, by id
    const t = (await ok(c.db.from("transactions").select("id, name, manual").eq("id", a.transaction).maybeSingle())) as { id: string; name: string; manual: boolean } | null;
    if (!t) throw new Refused("I couldn't find that transaction.");
    if (!t.manual) throw new Refused("That one came from your bank, so the next sync would bring it back. Leave it out of your totals instead.");
    await ok(c.db.from("transactions").delete().eq("id", t.id));
    return { summary: `Deleted ${t.name}.`, undo: null };
  },
  "rules.remove": async (c, a) => {
    const rows = (await ok(c.db.from("rules").select("*").eq("user_id", c.uid))) as ({ id: string; match: string; created_at: string } & Record<string, unknown>)[];
    const r = await pick(rows, a.match, (x) => x.match, (x) => x.created_at, "rule");
    await ok(c.db.from("rules").delete().eq("id", r.id));
    return { summary: `Removed the rule for "${r.match}".`, undo: [{ op: "insert", table: "rules", row: r }] };
  },
  "fund.add": async (c, a) => {
    const rows = await funds(c);
    if (rows.some((f) => norm(f.name) === norm(a.name))) throw new Refused(`You already have a fund called ${a.name}.`);
    const acct = a.account ? await fundAccount(c, a.account) : null;
    const sort = rows.reduce((m, f) => Math.max(m, Number(f.sort) + 1), 0);
    const made = (await ok(c.db.from("funds").insert({ name: a.name, target: a.target, saved: a.saved ?? 0, account_id: acct?.id ?? null, sort: Math.min(sort, 10000) }).select("id").single())) as { id: string };
    return { summary: `Added the fund ${a.name}, ${money(a.target)} target.`, undo: [{ op: "delete", table: "funds", id: made.id }] };
  },
  "fund.edit": async (c, a) => {
    const rows = await funds(c);
    const f = await pick(rows, a.fund, (r) => r.name, (r) => r.created_at, "fund");
    if (a.name && norm(a.name) !== norm(f.name) && rows.some((r) => r.id !== f.id && norm(r.name) === norm(a.name))) throw new Refused(`You already have a fund called ${a.name}.`);
    const set: Record<string, unknown> = Object.fromEntries(Object.entries({ name: a.name, target: a.target, saved: a.saved, sort: a.sort }).filter(([, v]) => v !== undefined));
    if (a.account === null) set.account_id = null;
    else if (a.account) set.account_id = (await fundAccount(c, a.account)).id;
    if (!Object.keys(set).length) throw new Refused("Say what to change.");
    const undo = [await upd(c, "funds", f.id, set, prior(f, Object.keys(set)))];
    return { summary: `Changed ${f.name}.`, undo };
  },
  "fund.add_money": async (c, a) => {
    const f = await pick(await funds(c), a.fund, (r) => r.name, (r) => r.created_at, "fund");
    const saved = Number(f.saved);
    if (a.month && a.month !== c.today.slice(0, 7)) throw new Refused("That's another month's saved so far. Only this month's can go toward a fund.");
    if (a.take && a.amount > saved + 0.005) throw new Refused(`${f.name} has ${money(saved)} put aside, so ${money(a.amount)} can't come out of it.`);
    const set: Record<string, unknown> = { saved: Math.round((a.take ? saved - a.amount : saved + a.amount) * 100) / 100 };
    // From "saved so far": remember how much of this month's went here, so the taper card never offers it twice.
    if (a.month) {
      set.saved_month = a.month;
      set.saved_month_amount = Math.round(((f.saved_month === a.month ? Number(f.saved_month_amount) : 0) + a.amount) * 100) / 100;
    }
    const undo = [await upd(c, "funds", f.id, set, prior(f, Object.keys(set)))];
    return { summary: a.take ? `Took ${money(a.amount)} out of ${f.name}. No real money moved.` : `Put ${money(a.amount)} toward ${f.name}. No real money moved.`, undo };
  },
  "fund.remove": async (c, a) => {
    const f = await pick(await funds(c), a.fund, (r) => r.name, (r) => r.created_at, "fund");
    await ok(c.db.from("funds").delete().eq("id", f.id));
    return { summary: `Removed the fund ${f.name}.`, undo: [{ op: "insert", table: "funds", row: f }] };
  },
};
async function dropOnce(c: Ctx, id: string): Promise<Step[]> {
  const row = (await ok(c.db.from("cal_changes").select("*").eq("id", id).single())) as Change;
  await ok(c.db.from("cal_changes").delete().eq("id", id));
  return [{ op: "insert", table: "cal_changes", row }];
}

export type Result = { ok: true; summary: string; log: string | null; undoable: boolean } | { ok: false; error: string; status: number };

/** Runs one action as the person. A "typed" one needs its word in confirm. Logged with who asked for it. */
export async function runAction(db: SupabaseClient, uid: string, today: string, body: { action?: unknown; args?: unknown; by?: unknown; confirm?: unknown }): Promise<Result> {
  const chk = check({ action: body.action, args: body.args ?? {} });
  if (!chk.ok) return { ok: false, error: chk.why, status: 400 };
  const { def, args } = chk;
  const fn = RUN[def.id];
  if (def.ai !== "run" || !fn) return { ok: false, error: `${def.title} is done on its own screen.`, status: 400 };
  if (def.tier === "typed" && body.confirm !== def.word) return { ok: false, error: `Type ${def.word} to confirm.`, status: 400 };
  const by = body.by === "ai" ? "ai" : "you";
  try {
    const done = await fn({ db, uid, today }, args);
    const { data } = await db.from("action_log").insert({ action: def.id, by, summary: done.summary.slice(0, 300), undo: done.undo }).select("id").single();
    return { ok: true, summary: done.summary, log: (data as { id: string } | null)?.id ?? null, undoable: !!done.undo?.length };
  } catch (e) {
    if (e instanceof Refused) return { ok: false, error: e.message, status: 400 };
    throw e;
  }
}

/** Puts back what one logged action changed, newest step first. Only tables actions write; row security keeps it to the
 *  person's own rows. */
export async function undoAction(db: SupabaseClient, id: string): Promise<Result> {
  const { data: row } = await db.from("action_log").select("id, summary, undo, undone_at").eq("id", id).maybeSingle();
  const log = row as { id: string; summary: string; undo: Step[] | null; undone_at: string | null } | null;
  if (!log) return { ok: false, error: "I couldn't find that change.", status: 404 };
  if (log.undone_at) return { ok: false, error: "That's already undone.", status: 400 };
  if (!log.undo?.length) return { ok: false, error: "That one can't be undone.", status: 400 };
  for (const s of [...log.undo].reverse()) {
    if (!TABLES.includes(s.table)) return { ok: false, error: "That one can't be undone.", status: 400 };
    const q = s.op === "update" ? db.from(s.table).update(s.set).eq("id", s.id)
      : s.op === "delete" ? db.from(s.table).delete().eq("id", s.id)
      : db.from(s.table).insert(s.row);
    const { error } = await q;
    if (error) return { ok: false, error: "Something changed since, so I couldn't put it all back.", status: 409 };
  }
  await db.from("action_log").update({ undone_at: new Date().toISOString() }).eq("id", log.id);
  return { ok: true, summary: `Undid: ${log.summary}`, log: log.id, undoable: false };
}

export { ACTION };
