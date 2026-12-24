import type { SupabaseClient } from "@supabase/supabase-js";
import type { CalMonth } from "@/lib/bills-calendar";
import { allRows } from "@/lib/all-rows";
import { loadCalendar } from "@/lib/bills-calendar-load";
import { leftBalances, leftThisMonth, type Left, type LeftAccount } from "@/lib/left-this-month";

// "Left this month" for one user, read the same way for Home, the desktop tray and the weekly check-in, so the three
// never disagree. Own accounts only, home-currency balances. left is null with no checking account to count from.
// A card's "spent" is this month's charges (cash advances and interest too) less refunds, up to today. Payments in don't count.
export async function loadLeft(supabase: SupabaseClient, uid: string, today: string): Promise<{ left: Left | null; cal: CalMonth }> {
  // Every charge this month and every pending one, page by page: past 1,000 PostgREST drops the rest with no error.
  const [cal, { data: accounts, error }, charges, waiting] = await Promise.all([
    loadCalendar(supabase, uid, today.slice(0, 7), today),
    supabase.from("accounts").select("id, type, subtype, included, balance:home_balance, bank:balance, available_balance").eq("user_id", uid).in("type", ["depository", "credit"]).eq("included", true),
    allRows<unknown>((a, b) => supabase.from("transactions").select("account_id, amount, pending, category:categories(kind), account:accounts!inner(type)")
      .eq("user_id", uid).eq("tracked", true).eq("account.type", "credit").eq("ignored", false).gte("date", `${today.slice(0, 7)}-01`).lte("date", today).order("id").range(a, b)),
    // Pending money out of checking, whatever its date: taken off the balance when the bank gives no available balance.
    allRows<unknown>((a, b) => supabase.from("transactions").select("account_id, amount, account:accounts!inner(type)")
      .eq("user_id", uid).eq("tracked", true).eq("account.type", "depository").eq("ignored", false).eq("pending", true).gt("amount", 0).order("id").range(a, b)),
  ]);
  if (error) throw new Error(error.message);
  const spent = new Map<string, number>(), pending = new Map<string, number>();
  const add = (m: Map<string, number>, id: string, n: number) => m.set(id, (m.get(id) ?? 0) + n);
  for (const t of charges as { account_id: string; amount: number; pending: boolean; category: { kind: string } | { kind: string }[] | null }[]) {
    const kind = (Array.isArray(t.category) ? t.category[0] : t.category)?.kind;
    if (Number(t.amount) < 0 && (kind == null || kind === "transfer")) continue; // a payment in; refunds still count down
    add(spent, t.account_id, Number(t.amount));
    if (t.pending && Number(t.amount) > 0) add(pending, t.account_id, Number(t.amount));
  }
  for (const t of waiting as { account_id: string; amount: number }[]) add(pending, t.account_id, Number(t.amount));
  // Available and pending in the home currency: the same rate as the account's balance (toHome in cash.ts).
  type Row = LeftAccount & { id: string; bank: number | null; available_balance: number | null };
  const rate = (a: Row) => (a.balance != null && a.bank ? Number(a.balance) / Number(a.bank) : 1);
  const b = leftBalances(((accounts ?? []) as Row[]).map((a) => ({
    ...a, spent: spent.get(a.id) ?? 0, pending: (pending.get(a.id) ?? 0) * rate(a),
    available: a.available_balance != null && a.balance != null && a.bank ? (Number(a.available_balance) * Number(a.balance)) / Number(a.bank) : null,
  })));
  return { cal, left: b.cash == null ? null : leftThisMonth({ cash: b.cash, cards: b.cards, cardCount: b.cardCount, events: cal.events, today }) };
}
