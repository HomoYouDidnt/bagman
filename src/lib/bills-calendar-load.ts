import type { SupabaseClient } from "@supabase/supabase-js";
import { allRows } from "@/lib/all-rows";
import { addDays, billsCalendar, calLoan, seenFrom, shiftMonth, stillOwed, type CalChange, type PlanRow, type CalLoan, type CalMonth, type CalPlanned, type CalSeen, type CalStream } from "@/lib/bills-calendar";

// Loads one month of the bills calendar for a user: the recurring charges Bagman found, hand-added loans
// (Affirm and the like) on their usual day, and planned money typed in by hand (a roommate's share of a bill). Shared by the Calendar page, Home's "left this month" and the desktop
// app's bill reminders, so all three agree. An account you switched off (migration 0048) brings nothing: not its
// repeat charges, not a hand-added loan, not the money that already moved on it.
type Row = {
  id: string; merchant_name: string; frequency: string; average_amount: number; last_date: string | null; next_date: string | null;
  is_income: boolean; active: boolean; status: string | null; category: { key: string } | null; account: { type: string } | null;
  plaid_stream_id: string; cal_review: "new" | "yes" | "no"; account_id?: string | null;
  ended_on?: string | null; vouched?: boolean; guessed?: boolean;
};
type Loan = { id: string; name: string; custom_name: string | null; subtype: string | null; manual: boolean; balance: number | null; debt_payment: number | null; pay_amount: number | null; pay_day: number | null; pay_match: string | null; cal_review: "new" | "yes" | "no"; pay_next?: string | null; pay_by_hand?: boolean };
const KIND: Record<string, string> = { student: "Student loan", auto: "Car loan", mortgage: "Mortgage" };
const REC = "id, account_id, merchant_name, frequency:home_frequency, average_amount:home_average, last_date, vouched:home_vouched, guessed:home_guessed, next_date:home_next, is_income, active, status, plaid_stream_id, cal_review, ended_on, category:home_category(key), account:accounts(type)";
const one = <T,>(x: T | T[] | null) => (Array.isArray(x) ? x[0] ?? null : x);

export async function loadCalendar(supabase: SupabaseClient, uid: string, month: string, today: string): Promise<CalMonth> {
  const thisMonth = month === today.slice(0, 7);
  const [{ data: rec, error }, { data: acc }, { data: plan, error: pe }, moved, { data: chg, error: ce }, { data: aff }] = await Promise.all([
    supabase.from("recurring").select(REC).eq("user_id", uid).eq("home_tracked", true),
    supabase.from("accounts").select("id, name, custom_name, subtype, manual, balance:home_balance, debt_payment, pay_amount, pay_day, pay_match, pay_next, pay_by_hand, cal_review").eq("user_id", uid).eq("type", "loan").eq("included", true),
    supabase.from("planned").select("id, name, amount, income, day, active").eq("user_id", uid),
    // This month's money in and out so far (pending too), on every account but loans, from a few days before the 1st
    // (seenFrom): a hand-added item that arrived early, or a bill due in the last week that has already come out (on a
    // card or from checking).
    // Every row, page by page: a busy month can pass the 1,000 PostgREST sends at once.
    thisMonth
      ? allRows<unknown>((a, b) => supabase.from("transactions").select("date, amount, account:accounts!inner(type)").eq("user_id", uid).eq("tracked", true).neq("account.type", "loan")
          .eq("ignored", false).gte("date", seenFrom(month)).lte("date", today).order("id").range(a, b))
      : Promise.resolve([]),
    supabase.from("cal_changes").select("id, item, op, on_date, to_date, name, amount, income").eq("user_id", uid),
    // Affirm's own schedule for each plan (pay in 4 is every two weeks; the last payment is often a few cents off), and
    // which plans have had a payment yet: one that hasn't can't have paid this month already.
    supabase.from("affirm_plans").select("account_id, paid, status, next_due, schedule").eq("user_id", uid),
  ]);
  if (error) throw new Error(error.message);
  // A database from before your-changes (no table yet) just has none.
  if (ce && !/cal_changes/.test(ce.message)) throw new Error(ce.message);
  // A database from before planned money (no table yet) just has none.
  if (pe && !/planned/.test(pe.message)) throw new Error(pe.message);
  const allLoans = (acc ?? []) as Loan[];
  // A bank's loan payment shows under a code name (like ICPAYMENT): name it after the linked loan whose payment it matches.
  const linkedLoans = allLoans.filter((l) => !l.manual && l.debt_payment != null);
  const loanName = (r: Row) => {
    if (r.is_income || one(r.category)?.key !== "LOAN_PAYMENTS") return r.merchant_name;
    const l = linkedLoans.find((x) => Math.abs(Number(x.debt_payment) - Number(r.average_amount)) < 1);
    return l ? l.custom_name || KIND[l.subtype ?? ""] || l.name : r.merchant_name;
  };
  // Your amount, schedule, next date and category already win over the bank's (home_* in the select).
  const streams: CalStream[] = ((rec ?? []) as unknown as Row[]).map((r) => ({
    id: r.id, name: loanName(r), frequency: r.frequency, amount: Number(r.average_amount ?? 0),
    last_date: r.last_date, next_date: r.next_date, vouched: !!r.vouched, guessed: !!r.guessed,
    is_income: r.is_income, active: r.active, status: r.status, account_type: one(r.account)?.type ?? null, account_id: r.account_id ?? null,
    category: one(r.category)?.key ?? null,
    review: r.cal_review, source: r.plaid_stream_id.startsWith("bagman:") ? "bagman" : "bank", ended_on: r.ended_on ?? null,
  }));
  type Plan = PlanRow & { account_id: string | null };
  const plans = ((aff ?? []) as Plan[]).filter((p) => p.account_id);
  const loans: CalLoan[] = allLoans.filter((l) => l.manual).map((l) => calLoan({ ...l, owed: Math.abs(Number(l.balance ?? 0)), review: l.cal_review,
    payment: l.pay_amount != null ? Number(l.pay_amount) : l.debt_payment != null ? Number(l.debt_payment) : null }, plans.filter((p) => p.account_id === l.id)));
  const planned: CalPlanned[] = ((plan ?? []) as CalPlanned[]).map((p) => ({ ...p, amount: Number(p.amount), day: Number(p.day) }));
  const seen: CalSeen[] = (moved as { date: string; amount: number; account: { type: string } | { type: string }[] | null }[])
    .map((t) => ({ date: t.date, amount: Number(t.amount), type: one(t.account)?.type ?? null }));
  const changes: CalChange[] = ((chg ?? []) as CalChange[]).map((c) => ({ ...c, amount: c.amount == null ? null : Number(c.amount) }));
  return billsCalendar(streams, loans, month, today, planned, seen, changes);
}

/** What's still to pay (or come in) from today through `days` ahead: everything on the calendar that's still owed,
 *  with your changes, Affirm's schedule and planned money, in date order. Home's "Coming up", the check-in, and
 *  Ask Bagman's safe-to-spend all read this, so they agree with the Calendar page. */
export async function loadUpcoming(supabase: SupabaseClient, uid: string, today: string, days: number) {
  const end = addDays(today, days);
  const months: string[] = [];
  for (let m = today.slice(0, 7); m <= end.slice(0, 7); m = shiftMonth(m, 1)) months.push(m);
  const cals = await Promise.all(months.map((m) => loadCalendar(supabase, uid, m, today)));
  return cals.flatMap((c) => c.events).filter((e) => e.date <= end && stillOwed(e, today) && !e.skipped)
    .sort((a, b) => a.date.localeCompare(b.date));
}
