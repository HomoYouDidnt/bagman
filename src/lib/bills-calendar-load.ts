import type { SupabaseClient } from "@supabase/supabase-js";
import { billsCalendar, type CalChange, type CalLoan, type CalMonth, type CalPlanned, type CalSeen, type CalStream } from "@/lib/bills-calendar";

// Loads one month of the bills calendar for a user: the recurring charges Bagman found, hand-added loans
// (Affirm and the like) on their usual day, and planned money typed in by hand (a roommate's share of a bill). Shared by the Calendar page, Home's "left this month" and the desktop
// app's bill reminders, so all three agree.
type Row = {
  id: string; merchant_name: string; frequency: string; average_amount: number; last_date: string | null; next_date: string | null;
  is_income: boolean; active: boolean; status: string | null; category: { key: string } | null; account: { type: string } | null;
  plaid_stream_id: string; cal_review: "new" | "yes" | "no";
  ended_on?: string | null; vouched?: boolean;
};
type Loan = { id: string; name: string; custom_name: string | null; subtype: string | null; manual: boolean; balance: number | null; debt_payment: number | null; pay_amount: number | null; pay_day: number | null; pay_match: string | null; cal_review: "new" | "yes" | "no"; pay_next?: string | null };
const KIND: Record<string, string> = { student: "Student loan", auto: "Car loan", mortgage: "Mortgage" };
const REC = "id, merchant_name, frequency:home_frequency, average_amount:home_average, last_date, vouched:home_vouched, next_date:home_next, is_income, active, status, plaid_stream_id, cal_review, ended_on, category:home_category(key), account:accounts(type)";
const one = <T,>(x: T | T[] | null) => (Array.isArray(x) ? x[0] ?? null : x);

export async function loadCalendar(supabase: SupabaseClient, uid: string, month: string, today: string): Promise<CalMonth> {
  const thisMonth = month === today.slice(0, 7);
  const [{ data: rec, error }, { data: acc }, { data: plan, error: pe }, { data: moved }, { data: chg, error: ce }, { data: aff }] = await Promise.all([
    supabase.from("recurring").select(REC).eq("user_id", uid),
    supabase.from("accounts").select("id, name, custom_name, subtype, manual, balance:home_balance, debt_payment, pay_amount, pay_day, pay_match, pay_next, cal_review").eq("user_id", uid).eq("type", "loan"),
    supabase.from("planned").select("id, name, amount, income, day, active").eq("user_id", uid),
    // This month's money in and out of checking and savings, to see a hand-added item that already arrived early.
    thisMonth
      ? supabase.from("transactions").select("date, amount, account:accounts!inner(type)").eq("user_id", uid).eq("account.type", "depository")
          .eq("ignored", false).gte("date", `${month}-01`).lte("date", today)
      : Promise.resolve({ data: [] }),
    supabase.from("cal_changes").select("id, item, op, on_date, to_date, name, amount, income").eq("user_id", uid),
    // Which Affirm plans have had a payment yet: one that hasn't can't have paid this month already.
    supabase.from("affirm_plans").select("account_id, paid").eq("user_id", uid),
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
    last_date: r.last_date, next_date: r.next_date, vouched: !!r.vouched,
    is_income: r.is_income, active: r.active, status: r.status, account_type: one(r.account)?.type ?? null,
    category: one(r.category)?.key ?? null,
    review: r.cal_review, source: r.plaid_stream_id.startsWith("bagman:") ? "bagman" : "bank", ended_on: r.ended_on ?? null,
  }));
  const paidOn = new Map(((aff ?? []) as { account_id: string | null; paid: number }[]).filter((p) => p.account_id).map((p) => [p.account_id!, Number(p.paid) > 0]));
  const loans: CalLoan[] = allLoans.filter((l) => l.manual).map((l) => {
    const payment = l.pay_amount != null ? Number(l.pay_amount) : l.debt_payment != null ? Number(l.debt_payment) : null;
    return { id: l.id, name: l.custom_name || l.name, payment, pay_day: l.pay_day, pay_match: l.pay_match, owed: Math.abs(Number(l.balance ?? 0)), review: l.cal_review,
      next: l.pay_next ?? null, started: paidOn.get(l.id) ?? false };
  });
  const planned: CalPlanned[] = ((plan ?? []) as CalPlanned[]).map((p) => ({ ...p, amount: Number(p.amount), day: Number(p.day) }));
  const seen: CalSeen[] = ((moved ?? []) as { date: string; amount: number }[]).map((t) => ({ date: t.date, amount: Number(t.amount) }));
  const changes: CalChange[] = ((chg ?? []) as CalChange[]).map((c) => ({ ...c, amount: c.amount == null ? null : Number(c.amount) }));
  return billsCalendar(streams, loans, month, today, planned, seen, changes);
}
