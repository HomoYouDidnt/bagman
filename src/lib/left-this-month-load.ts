import type { SupabaseClient } from "@supabase/supabase-js";
import type { CalMonth } from "@/lib/bills-calendar";
import { loadCalendar } from "@/lib/bills-calendar-load";
import { leftBalances, leftThisMonth, type Left, type LeftAccount } from "@/lib/left-this-month";

// "Left this month" for one user, read the same way for Home, the desktop tray and the weekly check-in, so the three
// never disagree. Own accounts only, home-currency balances. left is null with no checking account to count from.
// A card's "spent" is this month's charges (cash advances and interest too) less refunds, up to today. Payments in don't count.
export async function loadLeft(supabase: SupabaseClient, uid: string, today: string): Promise<{ left: Left | null; cal: CalMonth }> {
  const [cal, { data: accounts, error }, { data: charges, error: e2 }] = await Promise.all([
    loadCalendar(supabase, uid, today.slice(0, 7), today),
    supabase.from("accounts").select("id, type, subtype, included, balance:home_balance, bank:balance, available_balance").eq("user_id", uid).in("type", ["depository", "credit"]),
    supabase.from("transactions").select("account_id, amount, category:categories(kind), account:accounts!inner(type)")
      .eq("user_id", uid).eq("tracked", true).eq("account.type", "credit").eq("ignored", false).gte("date", `${today.slice(0, 7)}-01`).lte("date", today),
  ]);
  if (error || e2) throw new Error((error ?? e2)!.message);
  const spent = new Map<string, number>();
  for (const t of (charges ?? []) as unknown as { account_id: string; amount: number; category: { kind: string } | { kind: string }[] | null }[]) {
    const kind = (Array.isArray(t.category) ? t.category[0] : t.category)?.kind;
    if (Number(t.amount) < 0 && (kind == null || kind === "transfer")) continue; // a payment in; refunds still count down
    spent.set(t.account_id, (spent.get(t.account_id) ?? 0) + Number(t.amount));
  }
  // Available in the home currency: the same rate as the account's balance (toHome in cash.ts).
  type Row = LeftAccount & { id: string; bank: number | null; available_balance: number | null };
  const b = leftBalances(((accounts ?? []) as Row[]).map((a) => ({
    ...a, spent: spent.get(a.id) ?? 0,
    available: a.available_balance != null && a.balance != null && a.bank ? (Number(a.available_balance) * Number(a.balance)) / Number(a.bank) : null,
  })));
  return { cal, left: b.cash == null ? null : leftThisMonth({ cash: b.cash, cards: b.cards, cardCount: b.cardCount, events: cal.events, today }) };
}
