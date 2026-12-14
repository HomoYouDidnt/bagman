import type { SupabaseClient } from "@supabase/supabase-js";
import { shiftMonth } from "@/lib/bills-calendar";
import { loadCalendar } from "@/lib/bills-calendar-load";
import { cashForecast, everydayPace, type Forecast } from "@/lib/cash-forecast";
import { leftBalances, type LeftAccount } from "@/lib/left-this-month";

const PACE_DAYS = 56; // eight weeks of everyday spending sets the pace

// The 60-day forecast for one user: the calendar for this month and the next two, checking as Left this month counts
// it, and everyday spending from checking over the last 8 weeks. null with no checking account to start from.
export async function loadForecast(supabase: SupabaseClient, uid: string, today: string): Promise<Forecast | null> {
  const month = today.slice(0, 7);
  const since = new Date(Date.parse(`${today}T00:00:00Z`) - PACE_DAYS * 864e5).toISOString().slice(0, 10);
  const [cals, { data: accounts, error }, { data: spent, error: e2 }] = await Promise.all([
    Promise.all([0, 1, 2].map((n) => loadCalendar(supabase, uid, shiftMonth(month, n), today))),
    supabase.from("accounts").select("type, subtype, included, balance:home_balance").eq("user_id", uid).eq("type", "depository"),
    supabase.from("transactions").select("name, merchant_name, custom_name, amount, category:categories(kind), account:accounts!inner(type, included)")
      .eq("user_id", uid).eq("ignored", false).eq("account.type", "depository").eq("account.included", true).gt("amount", 0).gte("date", since).lte("date", today).limit(5000),
  ]);
  if (error || e2) throw new Error((error ?? e2)!.message);
  const cash = leftBalances((accounts ?? []) as LeftAccount[]).cash;
  if (cash == null) return null;
  const events = cals.flatMap((c) => c.events);
  type T = { name: string; merchant_name: string | null; custom_name: string | null; amount: number; category: { kind: string } | { kind: string }[] | null };
  const rows = ((spent ?? []) as unknown as T[]).filter((t) => (Array.isArray(t.category) ? t.category[0] : t.category)?.kind === "spend");
  const names = events.map((e) => e.name);
  const perDay = everydayPace(rows.map((t) => ({ name: t.custom_name ?? t.merchant_name ?? t.name, amount: Number(t.amount) })), names, PACE_DAYS);
  return cashForecast({ cash, events, today, perDay });
}
