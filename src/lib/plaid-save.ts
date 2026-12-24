// Writing one Plaid /transactions/sync result: new, changed and removed rows, then the cursor. Pure of "@/" imports,
// so `node src/lib/plaid-save.test.ts` runs it against a fake database. sync.ts fetches from Plaid and calls this.
import type { SupabaseClient } from "@supabase/supabase-js";
import type { RemovedTransaction, Transaction } from "plaid";
import { applyRules, type Rule } from "./rules.ts";

type Item = { id: string; user_id: string };
export type PlaidSync = { added: Transaction[]; modified: Transaction[]; removed: RemovedTransaction[]; cursor: string | undefined };

/** The day a Plaid row belongs to: when you made it. A posted row's `date` is the day it posted, which can be days
 *  later and in the next month (bought Nov 30, posted Dec 2); its pending row already sat on the day it was made. */
export const plaidDate = (t: Pick<Transaction, "date"> & { authorized_date?: string | null }) => t.authorized_date ?? t.date;

/** The row Bagman stores for a Plaid transaction: what Plaid owns, never the user's edits. */
export const plaidRow = (item: Item, accountId: Map<string, string>, t: Transaction) => ({
  user_id: item.user_id,
  account_id: accountId.get(t.account_id)!,
  plaid_transaction_id: t.transaction_id,
  date: plaidDate(t),
  amount: t.amount,
  name: t.name,
  merchant_name: t.merchant_name ?? null,
  logo_url: t.logo_url ?? null,
  pending: t.pending,
  plaid_category: t.personal_finance_category?.detailed ?? null,
  plaid_confidence: t.personal_finance_category?.confidence_level ?? null, // migration 0023
});

const chunks = <T,>(xs: T[], size = 500) => Array.from({ length: Math.ceil(xs.length / size) }, (_, i) => xs.slice(i * size, i * size + size));
// Removed ids go in an `in (...)` list in the request's address: a few hundred at a time keeps it short.
export const REMOVE_CHUNK = 200;

/** Saves one sync's rows, runs `after` (repeat charges, transfer pairs, loan matches), and only then saves the cursor.
 *  Any write that fails throws before the cursor moves, so the next sync asks Plaid for the same changes again
 *  instead of leaving a row Plaid removed (a pending charge that posted) to count twice for good. */
export async function savePlaidSync(db: SupabaseClient, item: Item, accountId: Map<string, string>, sync: PlaidSync,
  o: { rules: Rule[]; toCat: (pfc: Transaction["personal_finance_category"]) => string | null; after?: () => Promise<void> }) {
  const { added, modified, removed } = sync;
  const row = (t: Transaction) => plaidRow(item, accountId, t);
  // A posted row replaces its pending one: keep the user's edits from the pending row.
  type Edits = { category_id: string | null; custom_name: string | null; note: string | null; ignored: boolean; tax_deductible: boolean; tags: string[]; checked_at: string | null };
  const pendingIds = added.map((t) => t.pending_transaction_id).filter((id): id is string => !!id);
  const fromPending = new Map<string, Edits>();
  for (const c of chunks(pendingIds)) {
    // every account: the user's edits on the pending row, carried to its posted row
    const { data, error } = await db.from("transactions").select("plaid_transaction_id, category_id, custom_name, note, ignored, tax_deductible, tags, checked_at").eq("user_id", item.user_id).in("plaid_transaction_id", c);
    if (error) throw error;
    for (const { plaid_transaction_id, ...p } of (data ?? []) as (Edits & { plaid_transaction_id: string })[]) fromPending.set(plaid_transaction_id, { ...p, tags: p.tags ?? [] });
  }
  const carried = added.filter((t) => t.pending_transaction_id && fromPending.has(t.pending_transaction_id));
  const fresh = added.filter((t) => !carried.includes(t));
  for (const c of chunks(carried)) {
    const { error } = await db.from("transactions").upsert(c.map((t) => ({ ...row(t), ...fromPending.get(t.pending_transaction_id!)! })), { onConflict: "plaid_transaction_id" });
    if (error) throw error;
    // Splits, receipts and hand-marked loan payments move to the posted row before the pending one is deleted (0046).
    const moved = await db.rpc("carry_pending", { u: item.user_id, pairs: c.map((t) => ({ pending: t.pending_transaction_id, posted: t.transaction_id })) });
    if (moved.error) throw moved.error;
  }
  for (const c of chunks(fresh)) {
    const { error } = await db
      .from("transactions")
      .upsert(c.map((t) => {
        // Every row sets the same columns: a batch with mixed keys would null out "ignored" (NOT NULL).
        // row(t): Bagman's account id and the date, for account and day rules.
        const r = applyRules(o.rules, row(t));
        return { ...row(t), category_id: r.category_id ?? o.toCat(t.personal_finance_category), custom_name: r.custom_name ?? null, ignored: r.ignored ?? false, tags: r.tags ?? [] };
      }), { onConflict: "plaid_transaction_id" });
    if (error) throw error;
  }
  for (const c of chunks(modified)) {
    const { error } = await db.from("transactions").upsert(c.map(row), { onConflict: "plaid_transaction_id" });
    if (error) throw error;
  }
  for (const c of chunks(removed.map((r) => r.transaction_id), REMOVE_CHUNK)) {
    const { error } = await db.from("transactions").delete().eq("user_id", item.user_id).in("plaid_transaction_id", c);
    if (error) throw error;
  }
  await o.after?.();
  await db.from("plaid_items").update({ cursor: sync.cursor, last_synced_at: new Date().toISOString(), status: "ok", error: null }).eq("id", item.id);
}
