import type { SupabaseClient } from "@supabase/supabase-js";
import { bigPurchases, budgetLine, hitText, type BigSetting } from "@/lib/big-alert";
import { fixedStores, storeOf, type TaperSetting } from "@/lib/taper";
import { loadTaperInputs, taperFrom, taperSince } from "@/lib/taper-load";
import { toneOf } from "@/lib/tone";

// The big-purchase alert for the desktop tick: one read (the taper's, tracked accounts only, so a switched-off account
// never fires) gives the charges to flag and, when the taper is on, its allowance for the budget line.
export async function loadBigAlert(supabase: SupabaseClient, uid: string, meta: Record<string, unknown> | undefined, today: string,
  left: { left: number; perDay?: number | null; daysLeft?: number | null } | null) {
  const setting = (meta?.bigAlert ?? null) as BigSetting | null;
  if (!setting?.on) return null;
  const taperSetting = (meta?.taper ?? null) as TaperSetting | null;
  const usualFrom = new Date(Date.parse(`${today}T00:00:00Z`) - 100 * 864e5).toISOString().slice(0, 10);
  const since = taperSetting?.level && taperSetting.level !== "off" ? [taperSince(taperSetting, today), usualFrom].sort()[0] : usualFrom;
  const inputs = await loadTaperInputs(supabase, uid, since, today);
  const hits = bigPurchases({
    setting, today, cats: inputs.cats, affirm: inputs.affirm,
    fixed: fixedStores(inputs.streams).map((s) => ({ store: storeOf({ name: s.merchant_name }), amount: s.amount })),
    txns: inputs.txns.map((t) => ({
      id: t.id, date: t.date, amount: Number(t.amount), name: t.name, custom_name: t.custom_name, merchant_name: t.merchant_name,
      account_id: t.account?.id ?? null, account_type: t.account?.type ?? null, category_id: t.category_id, plaid_category: t.plaid_category,
      ignored: t.ignored, pending: t.pending, loan_paid: inputs.loanPaid.has(t.id),
    })),
  });
  if (!hits.length) return { hits: [], budget: null };
  const allowance = taperSetting?.level && taperSetting.level !== "off" ? taperFrom(inputs, taperSetting, today) : null;
  const tone = toneOf(meta?.tone); // Settings, Alerts: the same facts in the words you picked
  const budget = budgetLine(left, allowance && allowance.allowance != null ? { left: allowance.left ?? null } : null, tone) || null;
  // Names, amounts and words only; the desktop app keeps which ones it showed.
  return { hits: hits.map((h) => ({ key: h.id, account: h.account, store: h.store, amount: h.amount, date: h.date, pending: !!h.pending, ...hitText(h, setting, tone) })), budget };
}
