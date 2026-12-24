import type { SupabaseClient } from "@supabase/supabase-js";
import { allRows, expandSplits, TXN_SELECT, type Txn } from "@/lib/data";
import { RULE_COLS } from "@/lib/rules";
import { taper, type Piece, type TaperSetting, type TaperView, type TAffirm, type TCat, type TRule, type TStream } from "@/lib/taper";

// The spending taper for one user, from the database: own transactions (split charges as their parts), categories with
// their essential flag, rules newest first, repeat charges, Affirm buys on their buy date, and the setting.
// Reads back 13 weeks before the earliest of the taper's start and today, so the baseline and every month since the
// start are covered.
/** What the taper adds up, from the database, back to `since`. The big-purchase alert reads the same (big-alert-load.ts). */
export async function loadTaperInputs(supabase: SupabaseClient, uid: string, since: string, today: string) {
  const [txns, cats, rules, streams, plans, events, paid, first] = await Promise.all([
    allRows<Txn>((a, b) => supabase.from("transactions").select(TXN_SELECT).eq("user_id", uid).eq("tracked", true).gte("date", since).lte("date", today).order("id").range(a, b)),
    supabase.from("categories").select("id, key, kind, essential, user_id"),
    supabase.from("rules").select(`${RULE_COLS}, essential`).eq("user_id", uid).order("created_at", { ascending: false }),
    supabase.from("recurring").select("merchant_name, amount:home_average, frequency:home_frequency, category:home_category(id), active:home_active, is_income").eq("user_id", uid).eq("home_tracked", true),
    supabase.from("affirm_plans").select("loan_id, merchant, amount").eq("user_id", uid),
    allRows<{ loan_id: string | null; event_date: string }>((a, b) => supabase.from("affirm_events").select("loan_id, event_date").eq("user_id", uid).eq("kind", "plan").not("event_date", "is", null).order("message_id").range(a, b)),
    // every account: only ids, so loan payments are left out of spending (a switched-off account's rows aren't read)
    allRows<{ transaction_id: string }>((a, b) => supabase.from("loan_payments").select("transaction_id").eq("user_id", uid).order("transaction_id").range(a, b)),
    // The date your history starts, on accounts you count: a switched-off account's older rows would stretch the
    // baseline back to months you have nothing in.
    supabase.from("transactions").select("date").eq("user_id", uid).eq("tracked", true).order("date").limit(1),
  ]);
  for (const r of [cats, rules, streams, plans, first]) if (r.error) throw new Error(r.error.message);
  const loanPaid = new Set(paid.map((p) => p.transaction_id));
  // A plan's buy date: the earliest "plan" mail for that loan (affirm-sync.ts files one per purchase).
  const bought = new Map<string, string>();
  for (const e of events)
    if (e.loan_id && (!bought.has(e.loan_id) || e.event_date < bought.get(e.loan_id)!)) bought.set(e.loan_id, e.event_date.slice(0, 10));
  const affirm: TAffirm[] = ((plans.data ?? []) as { loan_id: string; merchant: string | null; amount: number | null }[])
    .map((p) => ({ ...p, amount: p.amount == null ? null : Number(p.amount), bought: bought.get(p.loan_id) ?? null }));
  return {
    txns, loanPaid, affirm, firstDate: (first.data?.[0]?.date as string | undefined) ?? null,
    cats: (cats.data ?? []) as TCat[], rules: (rules.data ?? []) as unknown as TRule[],
    // home_category is a computed relationship, read as category:home_category(id) so a charge with no category stays in.
    streams: ((streams.data ?? []) as unknown as (Omit<TStream, "category_id"> & { category: { id: string } | null })[])
      .map(({ category, ...s }) => ({ ...s, category_id: category?.id ?? null, amount: Number(s.amount), active: !!s.active, is_income: !!s.is_income })),
  };
}
export type TaperInputs = Awaited<ReturnType<typeof loadTaperInputs>>;

/** The taper from inputs already read (the alert reuses one read for both). */
export function taperFrom(i: TaperInputs, setting: TaperSetting | null | undefined, today: string): TaperView {
  const pieces: Piece[] = expandSplits(i.txns).map((t) => ({
    date: t.date, amount: Number(t.amount), name: t.custom_name || t.name, merchant_name: t.merchant_name, account_id: t.account?.id ?? null,
    account_type: t.account?.type ?? null, category_id: t.category_id, plaid_category: t.plaid_category, ignored: t.ignored, pending: t.pending,
    tags: t.tags, loan_paid: i.loanPaid.has(t.id),
  }));
  return taper({ setting, today, firstDate: i.firstDate, pieces, affirm: i.affirm, cats: i.cats, rules: i.rules, streams: i.streams });
}

/** Back 13 weeks before the earliest of the taper's start and today, so the baseline and every month since are covered. */
export const taperSince = (setting: TaperSetting | null | undefined, today: string) => {
  const begin = setting?.start && setting.start < today ? setting.start : today;
  return new Date(Date.parse(`${begin}T00:00:00Z`) - 100 * 864e5).toISOString().slice(0, 10);
};

export async function loadTaper(supabase: SupabaseClient, uid: string, setting: TaperSetting | null | undefined, today: string): Promise<TaperView> {
  return taperFrom(await loadTaperInputs(supabase, uid, taperSince(setting, today), today), setting, today);
}
