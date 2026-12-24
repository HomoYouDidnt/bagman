import type { SupabaseClient } from "@supabase/supabase-js";
import { fundProgress, type Fund, type FundView } from "@/lib/funds";

export type FundAccount = { id: string; name: string; subtype: string | null; balance: number | null };

// Your funds and the bank accounts a fund can count (cash accounts only: savings, checking, money market), with their
// balances in your home currency. missing: the funds table isn't there yet (an update that hasn't restarted).
export async function loadFunds(supabase: SupabaseClient, uid: string): Promise<{ funds: Fund[]; views: FundView[]; accounts: FundAccount[]; missing: boolean }> {
  const [f, a] = await Promise.all([
    supabase.from("funds").select("id, name, target, saved, account_id, sort, saved_month, saved_month_amount, created_at").eq("user_id", uid),
    supabase.from("accounts").select("id, name, custom_name, type, subtype, balance:home_balance").eq("user_id", uid).eq("type", "depository"),
  ]);
  const funds = ((f.data ?? []) as Fund[]).map((x) => ({ ...x, target: Number(x.target), saved: Number(x.saved), saved_month_amount: Number(x.saved_month_amount ?? 0) }));
  const accounts = ((a.data ?? []) as { id: string; name: string; custom_name: string | null; subtype: string | null; balance: number | null }[])
    .map((x) => ({ id: x.id, name: x.custom_name || x.name, subtype: x.subtype, balance: x.balance == null ? null : Number(x.balance) }))
    // savings first: that's where a fund's money usually sits
    .sort((x, y) => Number(y.subtype === "savings") - Number(x.subtype === "savings") || x.name.localeCompare(y.name));
  return { funds, views: fundProgress(funds, new Map(accounts.map((x) => [x.id, x.balance]))), accounts, missing: !!f.error };
}
