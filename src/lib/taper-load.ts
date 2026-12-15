import type { SupabaseClient } from "@supabase/supabase-js";
import { allRows, expandSplits, TXN_SELECT, type Txn } from "@/lib/data";
import { RULE_COLS } from "@/lib/rules";
import { taper, type Piece, type TaperSetting, type TaperView, type TAffirm, type TCat, type TRule, type TStream } from "@/lib/taper";

// The spending taper for one user, from the database: own transactions (split charges as their parts), categories with
// their essential flag, rules newest first, repeat charges, Affirm buys on their buy date, and the setting.
// Reads back 13 weeks before the earliest of the taper's start and today, so the baseline and every month since the
// start are covered.
export async function loadTaper(supabase: SupabaseClient, uid: string, setting: TaperSetting | null | undefined, today: string): Promise<TaperView> {
  const begin = setting?.start && setting.start < today ? setting.start : today;
  const since = new Date(Date.parse(`${begin}T00:00:00Z`) - 100 * 864e5).toISOString().slice(0, 10);
  const [txns, cats, rules, streams, plans, events, paid, first] = await Promise.all([
    allRows<Txn>((a, b) => supabase.from("transactions").select(TXN_SELECT).eq("user_id", uid).eq("tracked", true).gte("date", since).lte("date", today).order("id").range(a, b)),
    supabase.from("categories").select("id, key, kind, essential, user_id"),
    supabase.from("rules").select(`${RULE_COLS}, essential`).eq("user_id", uid).order("created_at", { ascending: false }),
    supabase.from("recurring").select("merchant_name, amount:home_average, frequency:home_frequency, category_id:home_category, active:home_active, is_income").eq("user_id", uid).eq("home_tracked", true),
    supabase.from("affirm_plans").select("loan_id, merchant, amount").eq("user_id", uid),
    supabase.from("affirm_events").select("loan_id, event_date").eq("user_id", uid).eq("kind", "plan").not("event_date", "is", null),
    allRows<{ transaction_id: string }>((a, b) => supabase.from("loan_payments").select("transaction_id").eq("user_id", uid).order("transaction_id").range(a, b)),
    // every account: only the date your history starts
    supabase.from("transactions").select("date").eq("user_id", uid).order("date").limit(1),
  ]);
  for (const r of [cats, rules, streams, plans, events, first]) if (r.error) throw new Error(r.error.message);
  const loanPaid = new Set(paid.map((p) => p.transaction_id));
  const pieces: Piece[] = expandSplits(txns).map((t) => ({
    date: t.date, amount: Number(t.amount), name: t.custom_name || t.name, merchant_name: t.merchant_name, account_id: t.account?.id ?? null,
    account_type: t.account?.type ?? null, category_id: t.category_id, plaid_category: t.plaid_category, ignored: t.ignored, pending: t.pending,
    tags: t.tags, loan_paid: loanPaid.has(t.id),
  }));
  // A plan's buy date: the earliest "plan" mail for that loan (affirm-sync.ts files one per purchase).
  const bought = new Map<string, string>();
  for (const e of (events.data ?? []) as { loan_id: string | null; event_date: string }[])
    if (e.loan_id && (!bought.has(e.loan_id) || e.event_date < bought.get(e.loan_id)!)) bought.set(e.loan_id, e.event_date.slice(0, 10));
  const affirm: TAffirm[] = ((plans.data ?? []) as { loan_id: string; merchant: string | null; amount: number | null }[])
    .map((p) => ({ ...p, amount: p.amount == null ? null : Number(p.amount), bought: bought.get(p.loan_id) ?? null }));
  return taper({
    setting, today, firstDate: (first.data?.[0]?.date as string | undefined) ?? null, pieces, affirm,
    cats: (cats.data ?? []) as TCat[], rules: (rules.data ?? []) as unknown as TRule[],
    streams: ((streams.data ?? []) as unknown as TStream[]).map((s) => ({ ...s, amount: Number(s.amount), active: !!s.active, is_income: !!s.is_income })),
  });
}
