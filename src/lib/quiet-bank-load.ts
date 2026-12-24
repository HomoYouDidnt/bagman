import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { allRows } from "@/lib/all-rows";
import { countryOf } from "@/lib/countries";
import { quietBanks, RULE, type QuietAccountIn, type QuietBank, type QuietItemIn } from "@/lib/quiet-bank";
import { createAdminClient } from "@/utils/supabase/admin";

// Which banks went quiet (quiet-bank.ts), for the desktop tick and the Accounts page. Reads your switched-on accounts,
// your connections, and only the dates of the bank's own rows for the last 180 days (no amounts, no names).
// settled: true right after a sync finished (the tick), so the connection check needn't wait for one to end.
export async function loadQuiet(supabase: SupabaseClient, userId: string, meta: Record<string, unknown> | null | undefined,
  tz: string | null | undefined, { settled = false, now = Date.now() }: { settled?: boolean; now?: number } = {}): Promise<QuietBank[]> {
  const [{ data: items }, { data: accounts }, demo] = await Promise.all([
    supabase.from("plaid_items").select("id, institution_name, provider, status, error, created_at, last_synced_at, consent_expires_at").eq("user_id", userId),
    supabase.from("accounts").select("id, item_id, name, custom_name, mask, type, current_balance, included, manual").eq("user_id", userId).eq("included", true),
    // The made-up bank never syncs, so it would always look behind. Its marker is server-only, read with the secret key
    // for this user's own connections and nothing else.
    createAdminClient().from("plaid_items").select("id").eq("user_id", userId).like("plaid_item_id", "demo:%")
      .then(({ data }) => new Set((data ?? []).map((d) => d.id as string)), () => new Set<string>()),
  ]);
  const watched = (accounts ?? []).filter((a) => a.item_id && !a.manual && (a.type === "depository" || a.type === "credit"));
  const from = new Date(now - (RULE.windowDays + 10) * 864e5).toISOString().slice(0, 10);
  const rows = watched.length
    ? await allRows<{ account_id: string; date: string }>((a, b) => supabase.from("transactions").select("account_id, date")
      .eq("tracked", true).eq("manual", false).in("account_id", watched.map((x) => x.id)).gte("date", from).order("id").range(a, b))
    : [];
  const dates = new Map<string, string[]>();
  for (const r of rows) {
    const list = dates.get(r.account_id);
    if (list) list.push(r.date);
    else dates.set(r.account_id, [r.date]);
  }
  return quietBanks({
    items: (items ?? []).map((i) => ({ ...i, demo: demo.has(i.id) })) as QuietItemIn[],
    accounts: watched.map((a) => ({ ...a, dates: dates.get(a.id) ?? [] })) as QuietAccountIn[],
    now, tz, settled,
    country: countryOf((meta?.profile as { country?: string } | undefined)?.country).code,
  });
}
