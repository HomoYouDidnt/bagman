import "server-only";
import { clientTag } from "@/lib/link-tag";
import { plaid, plaidError } from "@/lib/plaid";
import { jobs, runRefresh, type RefreshItem, type Report } from "@/lib/refresh";
import { ITEM_COLS } from "@/lib/sync";
import { syncAllForUser, syncOne, type SyncResult } from "@/lib/sync-user";
import { createAdminClient } from "@/utils/supabase/admin";

// Sync now with asking (src/lib/refresh.ts): Plaid and the database wired in, and one run at a time per person.
const COLS = `${ITEM_COLS}, institution_name, institution_id, status, error, created_at, last_synced_at, consent_expires_at, refresh_asked_at, refresh_blocked, refresh_blocked_at, refresh_blocked_keys`;
const g = globalThis as unknown as { __bagmanRefresh?: ReturnType<typeof jobs> };
const registry = (g.__bagmanRefresh ??= jobs());
type Row = RefreshItem & { id: string; user_id: string; access_token: string | null; cursor: string | null; provider?: string | null };

/** Settings > Banks: "Ask banks for new charges when I press Sync now". On unless turned off. */
export const askOn = (meta: Record<string, unknown> | null | undefined) => meta?.askBanks !== false;
// The keys a "not on your plan" answer was for, one-way: other keys (or the other mode) get asked again.
const keysTag = () => clientTag(`${process.env.PLAID_ENV ?? "sandbox"}:${process.env.PLAID_CLIENT_ID ?? ""}`);
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const total = (results: SyncResult[]): Report => ({ added: results.reduce((s, r) => s + r.added, 0), results, banks: [], lines: [], asked: 0 });

async function run(user: { id: string; user_metadata?: Record<string, unknown> | null }, today: string, progress: (p: "asking" | "syncing") => void): Promise<Report> {
  const db = createAdminClient();
  const { data: items, error } = await db.from("plaid_items").select(COLS).eq("user_id", user.id);
  if (error) {
    // Before migration 0055 (or the database is having a moment): the normal sync, as before.
    console.error("[bagman] refresh: couldn't read connections:", error.message);
    progress("syncing");
    return total(await syncAllForUser(user.id, today));
  }
  return runRefresh((items ?? []) as unknown as Row[], { now: Date.now(), on: askOn(user.user_metadata), keys: keysTag() }, {
    now: Date.now,
    sleep,
    stamp: async (i) => {
      const { data } = await plaid.itemGet({ access_token: i.access_token! });
      const t = data.status?.transactions;
      return t ? { ok: t.last_successful_update ?? null, failed: t.last_failed_update ?? null } : null;
    },
    // One row from the saved cursor, nothing saved: is there anything for the normal sync to bring in?
    peek: async (i) => {
      const cursor = (i as Row).cursor;
      if (!cursor) return false;
      const { data } = await plaid.transactionsSync({ access_token: i.access_token!, cursor, count: 1 });
      return data.added.length + data.modified.length + data.removed.length > 0;
    },
    refresh: async (i) => {
      try {
        await plaid.transactionsRefresh({ access_token: i.access_token! });
      } catch (e) {
        throw { code: plaidError(e).code };
      }
    },
    sync: (i) => syncOne(i as Row),
    syncRest: (skip) => syncAllForUser(user.id, today, { skip }),
    save: async (id, patch) => {
      const { error: e } = await db.from("plaid_items").update(patch).eq("id", id);
      if (e) throw e;
    },
    // Plaid keeps asking a slow bank after Bagman stops waiting: one more sync in five minutes picks up its answer.
    later: (i) => {
      const t = setTimeout(async () => {
        const { data: fresh } = await createAdminClient().from("plaid_items").select(ITEM_COLS).eq("id", i.id).maybeSingle();
        if (fresh) await syncOne(fresh);
      }, 5 * 60_000);
      t.unref?.();
    },
    progress,
    log: (...a) => console.error(...a),
  });
}

/** Starts Sync now for this person, or joins the one already running (a second press, another tab, the tray). */
export function startSync(user: { id: string; user_metadata?: Record<string, unknown> | null }, today: string) {
  return registry.start(user.id, async (progress) => {
    try {
      return await run(user, today, progress);
    } catch (e) {
      // Anything unexpected in the asking: the normal sync still runs.
      console.error("[bagman] refresh failed, syncing as usual:", e);
      progress("syncing");
      return total(await syncAllForUser(user.id, today));
    }
  });
}
export const runningSync = (userId: string) => registry.running(userId);
export const syncJob = (userId: string, id?: string | null) => registry.get(userId, id);
