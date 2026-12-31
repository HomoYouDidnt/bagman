import type { SupabaseClient } from "@supabase/supabase-js";
import { allRows } from "@/lib/all-rows";
import { addDays, shiftMonth } from "@/lib/bills-calendar";
import { loadCalendar } from "@/lib/bills-calendar-load";
import { cashForecast, everydayPace, type Forecast } from "@/lib/cash-forecast";
import { leftBalances, type LeftAccount } from "@/lib/left-this-month";

const PACE_DAYS = 56; // eight weeks of everyday spending sets the pace
const SPAN = 60; // days forecast

// The 60-day forecast for one user: the calendar for every month the 60 days touch (three, or four from a month's
// last day: Dec 31 runs to Mar 1), checking as Left this month counts
// it, and everyday spending from checking over the last 8 weeks. null with no checking account to start from.
export async function loadForecast(supabase: SupabaseClient, uid: string, today: string): Promise<(Forecast & { undated: string[] }) | null> {
  const month = today.slice(0, 7);
  const months: string[] = [];
  for (let m = month; m <= addDays(today, SPAN).slice(0, 7); m = shiftMonth(m, 1)) months.push(m);
  const since = new Date(Date.parse(`${today}T00:00:00Z`) - PACE_DAYS * 864e5).toISOString().slice(0, 10);
  const [cals, { data: accounts, error }, spent] = await Promise.all([
    Promise.all(months.map((m) => loadCalendar(supabase, uid, m, today))),
    supabase.from("accounts").select("type, subtype, included, balance:home_balance").eq("user_id", uid).eq("type", "depository").eq("included", true),
    // Every charge in the 8 weeks, page by page (0.5.1 asked for 5,000 and PostgREST sent 1,000).
    allRows<unknown>((a, b) => supabase.from("transactions").select("name, merchant_name, custom_name, amount, category:categories(kind), account:accounts!inner(type)")
      .eq("user_id", uid).eq("tracked", true).eq("ignored", false).eq("account.type", "depository").gt("amount", 0).gte("date", since).lte("date", today).order("id").range(a, b)),
  ]);
  if (error) throw new Error(error.message);
  const cash = leftBalances((accounts ?? []) as LeftAccount[]).cash;
  if (cash == null) return null;
  const events = cals.flatMap((c) => c.events);
  type T = { name: string; merchant_name: string | null; custom_name: string | null; amount: number; category: { kind: string } | { kind: string }[] | null };
  const rows = (spent as T[]).filter((t) => (Array.isArray(t.category) ? t.category[0] : t.category)?.kind === "spend");
  // Every bill the calendar counts, in these months or not (a yearly one charged last month), and everything on it.
  const bills = [...events.filter((e) => e.kind !== "income"), ...cals[0].bills];
  const perDay = everydayPace(rows.map((t) => ({ name: t.custom_name ?? t.merchant_name ?? t.name, names: [t.merchant_name, t.name], amount: Number(t.amount) })), bills, PACE_DAYS);
  // A bill nobody could put a day on stays in everyday spending; the card says which.
  const undated = [...new Map(cals.flatMap((c) => c.noSchedule).filter((n) => n.amount >= 25).map((n) => [n.name, n])).values()].map((n) => n.name);
  return { ...cashForecast({ cash, events, today, perDay, days: SPAN }), undated };
}
