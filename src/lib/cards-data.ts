import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { CARDS, currentEarn, earnsRewards, ownedCards, rank, yearlySpend } from "@/lib/cards";
import type { Band } from "@/lib/credit";
import { expandSplits, isSpend, isSpendRow, TXN_SELECT, type Txn } from "@/lib/data";
import { ymd } from "@/lib/format";

// Supabase caps a response at 1,000 rows, so a year of transactions is read in pages.
async function yearOfTxns(supabase: SupabaseClient, userId: string, since: string) {
  const rows: Txn[] = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await supabase.from("transactions").select(TXN_SELECT).eq("user_id", userId).eq("tracked", true).gte("date", since).order("id").range(from, from + 999);
    if (error) throw error;
    rows.push(...((data ?? []) as unknown as Txn[]));
    if (!data || data.length < 1000) return rows;
  }
}

// The user's own last 12 months of spending against every card (not a partner's shared accounts).
// For the money plan's card move. band: the user's credit range (creditOf), cards that fit it first.
export async function cardMatches(supabase: SupabaseClient, userId: string, band?: Band | null) {
  const since = ymd(new Date(Date.now() - 365 * 864e5));
  const [txns, { data: accts }] = await Promise.all([
    yearOfTxns(supabase, userId, since),
    supabase.from("accounts").select("name, official_name").eq("type", "credit").eq("user_id", userId).eq("included", true), // a switched-off card isn't one you hold
  ]);
  // Purchases less refunds in the same bucket (yearlySpend floors each at 0), as the Spending page counts them.
  const spendTx = expandSplits(txns).filter((t) => isSpendRow(t) && earnsRewards({ key: t.category?.key, plaid: t.plaid_category, name: t.name }));
  const spend = yearlySpend(spendTx.map((t) => ({ date: t.date, amount: t.amount, key: t.category?.key })));
  const owned = ownedCards(accts ?? [], CARDS);
  const fits = rank(CARDS.filter((c) => !owned.includes(c)), spend, band);
  return { total: Object.values(spend).reduce((a, b) => a + b, 0), hasHistory: spendTx.some(isSpend), owned, ownedEarn: currentEarn(owned, spend), creditAccounts: (accts ?? []).length, fits };
}
