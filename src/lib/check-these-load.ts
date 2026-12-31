import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { allRows } from "@/lib/all-rows";
import { copyLists, HIDDEN_DAYS, uniqueHandovers, type AcctIn, type CheckLists, type CopyRowIn, type ItemIn, type TxnIn } from "@/lib/check-these";
import { handoverSuggestions } from "@/lib/handover";

// The rows for the Accounts page's "Check these" card (check-these.ts says what goes in it). Takes the signed-in
// person's own client, and every read also names them, so only their rows can come back. A read that fails leaves
// its part out: the card is a question, never a blocker.
export async function loadCheckThese(db: SupabaseClient, userId: string, now = Date.now()): Promise<CheckLists> {
  const since = new Date(now - HIDDEN_DAYS * 864e5).toISOString();
  const [handovers, review, hiddenRows] = await Promise.all([
    handoverSuggestions(db, userId).catch((e) => (console.error("[bagman] check these, accounts:", e?.message ?? e), [])),
    allRows<CopyRowIn>((a, b) => db.from("transaction_copies").select("id, copy_id, of_id, how, created_at").eq("user_id", userId).eq("how", "review").order("id").range(a, b))
      .catch((e) => (console.error("[bagman] check these, charges:", e?.message ?? e), [] as CopyRowIn[])),
    allRows<CopyRowIn>((a, b) => db.from("transaction_copies").select("id, copy_id, of_id, how, created_at").eq("user_id", userId).in("how", ["sure", "pending"]).gte("created_at", since).order("id").range(a, b))
      .catch((e) => (console.error("[bagman] check these, hidden:", e?.message ?? e), [] as CopyRowIn[])),
  ]);
  const copies = [...review, ...hiddenRows];
  if (!copies.length) return { handovers: uniqueHandovers(handovers), review: [], hidden: [] };

  const ids = [...new Set(copies.flatMap((c) => [c.copy_id, c.of_id]))];
  const txns: TxnIn[] = [];
  try {
    for (let i = 0; i < ids.length; i += 150) {
      // Only rows on switched-on accounts: a pair on a switched-off account can't count twice.
      const { data, error } = await db.from("transactions")
        .select("id, account_id, date, amount, currency, name, merchant_name, custom_name, manual, import_key, pending, ignored")
        .eq("user_id", userId).eq("tracked", true).in("id", ids.slice(i, i + 150));
      if (error) throw error;
      txns.push(...((data ?? []) as TxnIn[]));
    }
  } catch (e) {
    console.error("[bagman] check these, rows:", (e as Error)?.message ?? e);
    return { handovers: uniqueHandovers(handovers), review: [], hidden: [] };
  }
  const [{ data: accts }, { data: items }] = await Promise.all([
    db.from("accounts").select("id, item_id, official_name, included").eq("user_id", userId).eq("included", true),
    db.from("plaid_items").select("id, provider, institution_name").eq("user_id", userId),
  ]);
  const lists = copyLists(copies, txns, (accts ?? []) as AcctIn[], (items ?? []) as ItemIn[], now);
  return { handovers: uniqueHandovers(handovers), ...lists };
}
