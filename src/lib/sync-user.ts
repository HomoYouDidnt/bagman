import "server-only";
import { saveFoundRecurring } from "@/lib/recurring-save";
import { plaidError } from "@/lib/plaid";
import { ITEM_COLS, syncItem } from "@/lib/sync";
import { createAdminClient } from "@/utils/supabase/admin";

export type SyncResult = { id: string; added: number; modified: number; removed: number; error?: string };

// Syncs every bank connection of one user. Used by "Sync now" and by the desktop app's background sync.
// One broken connection never fails the rest: its error code goes in plaid_items.status for the Accounts page.
// today: the user's own date (their time zone), for the recurring finder.
// skip: connections Sync now's asking already synced this time (refresh-job.ts).
export async function syncAllForUser(userId: string, today: string, { skip }: { skip?: Set<string> } = {}): Promise<SyncResult[]> {
  const db = createAdminClient();
  const { data: items } = await db.from("plaid_items").select(ITEM_COLS).eq("user_id", userId);

  // On real banks, nothing from Plaid's test banks stays: a test connection can't sync here anyway. It goes, with its
  // accounts and transactions (cascade), and so do the plan and reviews worked out while it was there.
  const live = process.env.PLAID_ENV === "production";
  const test = live ? (items ?? []).filter((i) => i.provider === "plaid" && i.access_token?.startsWith("access-sandbox-")) : [];
  if (test.length) {
    await db.from("plaid_items").delete().in("id", test.map((i) => i.id));
    await Promise.all([db.from("plans").delete().eq("user_id", userId), db.from("checkins").delete().eq("user_id", userId)]);
  }

  const results: SyncResult[] = [];
  for (const item of (items ?? []).filter((i) => !test.includes(i) && !skip?.has(i.id))) results.push(await syncOne(item));
  // Bagman's own recurring finder, over every account (Plaid's misses, feeds, imported statements).
  await saveFoundRecurring(userId, today).catch((e) => console.error("[bagman] recurring:", e instanceof Error ? e.message : e));
  return results;
}

/** One connection. Never throws: a failure's error code goes in plaid_items.status, for the Accounts page. */
export async function syncOne(item: Parameters<typeof syncItem>[0]): Promise<SyncResult> {
  try {
    return { id: item.id, ...(await syncItem(item)) };
  } catch (e) {
    const err = plaidError(e);
    console.error("[bagman] sync item:", item.id, err);
    await createAdminClient().from("plaid_items").update({ status: err.code, error: err.message }).eq("id", item.id);
    return { id: item.id, added: 0, modified: 0, removed: 0, error: err.code };
  }
}
