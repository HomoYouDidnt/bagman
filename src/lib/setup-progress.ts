import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { CalPending } from "@/lib/bills-calendar";
import { loadCalendar } from "@/lib/bills-calendar-load";
import { ymd } from "@/lib/format";
import { payGuess, type PayGuess } from "@/lib/pay";
import { createAdminClient } from "@/utils/supabase/admin";
import { setupSteps, type SetupFacts } from "@/lib/setup-steps";

// What the setup assistant and Home's "Finish setting up" card need from the database. plaid_items is server-only,
// so practice money (the made-up bank and Plaid's Sandbox banks, both access-sandbox- tokens) is read with the admin
// client, always for this one user.

export async function practiceItems(userId: string): Promise<{ id: string; name: string }[]> {
  const { data } = await createAdminClient().from("plaid_items").select("id, institution_name").eq("user_id", userId).like("access_token", "access-sandbox-%");
  return (data ?? []).map((i) => ({ id: i.id as string, name: (i.institution_name as string | null) ?? "Test bank" }));
}

export type PayFoundProps = { pay: PayGuess; filedAs: string; incomeId: string; notPay: string[] };

// Pay the bank filed as something else (lib/pay.ts): what Home's "Is this your pay?" and the assistant's money step show.
export async function payFound(supabase: SupabaseClient, uid: string, today: string, notPay: string[]): Promise<PayFoundProps | null> {
  const since = ymd(new Date(Date.parse(today) - 90 * 864e5));
  const { data } = await supabase.from("transactions").select("date, amount, name, merchant_name, custom_name, category:categories(id, key, label, kind), account:accounts!inner(type)")
    .eq("user_id", uid).eq("tracked", true).eq("ignored", false).neq("account.type", "loan").lt("amount", -200).gte("date", since).limit(500); // a loan's own credits aren't pay
  type R = { date: string; amount: number; name: string; merchant_name: string | null; custom_name: string | null; category: { key: string; label: string; kind: string } | null };
  const rows = (data ?? []) as unknown as R[];
  const name = (r: R) => r.merchant_name ?? r.name;
  const pay = payGuess(rows.map((r) => ({ name: name(r), date: r.date, amount: Number(r.amount), kind: r.category?.kind ?? null })), notPay);
  if (!pay) return null;
  const { data: income } = await supabase.from("categories").select("id").eq("key", "INCOME").is("user_id", null).maybeSingle();
  if (!income) return null;
  const filedAs = rows.find((r) => name(r) === pay.name)?.category?.label ?? "something else";
  return { pay, filedAs, incomeId: income.id as string, notPay };
}

export async function billsToCheck(supabase: SupabaseClient, uid: string, today: string): Promise<CalPending[]> {
  return (await loadCalendar(supabase, uid, today.slice(0, 7), today)).pending;
}

export async function setupFacts(supabase: SupabaseClient, uid: string, today: string, profile: Record<string, unknown>, notPay: string[]): Promise<SetupFacts> {
  const db = createAdminClient();
  const since = ymd(new Date(Date.parse(today) - 45 * 864e5));
  const [{ data: items }, { count: manual }, { count: payRules }, { count: paid }, pay, pending] = await Promise.all([
    db.from("plaid_items").select("access_token").eq("user_id", uid),
    // every account: the setup steps count what is typed in
    supabase.from("accounts").select("id", { count: "exact", head: true }).eq("user_id", uid).is("item_id", null),
    supabase.from("recurring").select("id", { count: "exact", head: true }).eq("user_id", uid).eq("home_active", true).eq("is_income", true),
    supabase.from("transactions").select("id, category:categories!inner(kind)", { count: "exact", head: true }).eq("user_id", uid).eq("tracked", true).eq("category.kind", "income").gte("date", since),
    payFound(supabase, uid, today, notPay),
    billsToCheck(supabase, uid, today),
  ]);
  const tokens = (items ?? []).map((i) => String(i.access_token ?? ""));
  return {
    realBank: tokens.some((t) => !t.startsWith("access-sandbox-")) || (manual ?? 0) > 0,
    practice: tokens.filter((t) => t.startsWith("access-sandbox-")).length,
    payKnown: !!profile.pay || (payRules ?? 0) > 0 || ((paid ?? 0) > 0 && !pay),
    billsLeft: pending.length,
    goals: Array.isArray(profile.goals) ? profile.goals.length : 0,
  };
}

export { setupSteps };
