import { SlidersHorizontal } from "lucide-react";
import { AskButton } from "@/components/Assistant";
import { BudgetEditor, type BudgetCat } from "@/components/BudgetEditor";
import { EmptyBank } from "@/components/EmptyBank";
import { TaperCard } from "@/components/TaperCard";
import { BigAlertCard } from "@/components/BigAlertCard";
import { ToneCard } from "@/components/ToneCard";
import { movedThisMonth } from "@/lib/funds";
import { loadFunds } from "@/lib/funds-load";
import { toneOf } from "@/lib/tone";
import { budgetContext, median, monthList, suggest, type MonthSpend } from "@/lib/budget";
import { categories, getUser, moneyByMonth, sumOf, today, typicalMonthly } from "@/lib/data";
import { monthStart, ymd } from "@/lib/format";
import { categoryEssential, type TaperSetting } from "@/lib/taper";
import { loadTaper } from "@/lib/taper-load";

// Budgets: tracked against this month with a pace marker. Suggestions come from the full months of data (up to 3, the
// ones the typical month uses), the middle value per category, never below this month's spending so far. Income is the typical month every page shows (typicalMonthly).
const DAY = /^\d{4}-\d{2}-\d{2}$/;

export default async function Budgets({ searchParams }: { searchParams: Promise<{ from?: string; to?: string }> }) {
  const sp = await searchParams;
  const from = DAY.test(sp.from ?? "") ? sp.from! : "", to = DAY.test(sp.to ?? "") ? sp.to! : "";
  const { supabase, user } = await getUser();
  const now = await today();
  const thisMonth = ymd(monthStart(now)).slice(0, 7);
  const lastMonth = ymd(monthStart(now, -1)).slice(0, 7);
  const taperSetting = (user!.user_metadata?.taper ?? null) as TaperSetting | null;
  const [txns, cats, saved, typical, taperView, taperCats, funds] = await Promise.all([
    moneyByMonth(supabase, ymd(monthStart(now, -Math.max(3, now.getUTCMonth())))), // own rows, totalled in SQL: 3 months, or back to January
    categories(),
    supabase.from("budgets").select("category_id, amount"),
    typicalMonthly(supabase, user!.id, ymd(now)),
    loadTaper(supabase, user!.id, taperSetting, ymd(now)),
    supabase.from("categories").select("id, key, kind, label, essential").eq("kind", "spend").order("label"),
    loadFunds(supabase, user!.id), // so "saved so far" can go toward one
  ]);
  const taper = (<>
    <TaperCard view={taperView} setting={taperSetting} today={ymd(now)} tone={toneOf(user!.user_metadata?.tone)}
      funds={funds.views} moved={movedThisMonth(funds.funds, ymd(now).slice(0, 7))}
      cats={((taperCats.data ?? []) as { id: string; key: string; kind: string; label: string; essential: boolean | null }[])
        .map((c) => ({ id: c.id, label: c.label, essential: categoryEssential(c, taperSetting?.essential ?? {}) }))} />
    <BigAlertCard />
    <ToneCard />
  </>);

  const threeMonthsAgo = ymd(monthStart(now, -3)).slice(0, 7);
  const past = txns.filter((r) => !r.month.startsWith(thisMonth) && r.month.slice(0, 7) >= threeMonthsAgo);
  const monthsOfData = Math.max(1, new Set(past.map((r) => r.month.slice(0, 7))).size);
  const sum = (catId: string, month?: string) =>
    sumOf((month ? txns : past).filter((r) => r.category_id === catId && (!month || r.month.startsWith(month))), (r) => r.spend);
  const income = typical?.income ?? 0;
  const clean = typical?.list ?? [];
  const basis = clean.length ? `Built from ${monthList(clean)}, your full months of data: what you usually spend in each category, rounded up.` : "Built from the spending Bagman has so far, rounded up. It gets sharper after your first full month.";

  const rows: BudgetCat[] = cats
    .filter((c) => c.kind === "spend")
    .map((c) => {
      // The full months Bagman has (the ones the typical month uses), middle value per category. Without one full month yet,
      // the average of what there is.
      const avg = clean.length ? median(clean.map((m) => sum(c.id, m))) : sum(c.id) / monthsOfData;
      const spent = sum(c.id, thisMonth);
      return { id: c.id, label: c.label, icon: c.icon, color: c.color, spent, last: sum(c.id, lastMonth), avg, suggested: suggest(avg, spent), main: c.key !== "BANK_FEES" && Math.max(avg, spent) >= 10 };
    });
  // Each month of this year, spend by category, for the year view.
  const year = String(now.getUTCFullYear());
  const yearMonths: MonthSpend[] = Array.from({ length: now.getUTCMonth() + 1 }, (_, i) => {
    const month = `${year}-${String(i + 1).padStart(2, "0")}`;
    const cats: Record<string, number> = {};
    for (const r of txns) if (r.month.startsWith(month) && r.spend > 0) cats[r.category_id] = (cats[r.category_id] ?? 0) + r.spend;
    return { month, cats };
  });
  // Custom dates: spend per category in the range, added up from the transactions. An open start begins at the first one.
  const end = to || ymd(now);
  // The same SQL totals as a month (home currency, split parts in their own categories).
  const rangeRows = from || to ? await moneyByMonth(supabase, from || "2000-01-01", end) : [];
  const range = from || to ? {
    from, to, start: from || rangeRows.filter((r) => r.spend || r.income).map((r) => r.month).sort()[0]?.slice(0, 10) || end, end,
    spent: rangeRows.reduce<Record<string, number>>((m, r) => (r.spend ? { ...m, [r.category_id]: (m[r.category_id] ?? 0) + r.spend } : m), {}),
  } : null;
  const budgets = Object.fromEntries((saved.data ?? []).map((b) => [b.category_id, Number(b.amount)]));

  if (!txns.length && !Object.keys(budgets).length)
    return <EmptyBank title="A budget built from your real spending" body="Link a bank and Bagman suggests a monthly amount for each category from your last 3 months." />;

  return (
    // The key takes in saved changes from elsewhere (the AI's Apply) on refresh.
    <BudgetEditor key={JSON.stringify(budgets) + (range ? `${from}|${to}` : "")} basis={basis} cats={rows} initial={budgets} year={yearMonths} range={range} today={ymd(now)} income={Math.round(income)} now={now.toISOString()} tableMissing={!!saved.error} aside={
      <AskButton
        q={`Look at my budget, my income and my last 3 months of spending. Which categories should I lower, by how much, and what would that free up each month?${budgetContext(rows.filter((c) => c.id in budgets).map((c) => [c.label, budgets[c.id]]))}`}
        className="card-link w-full p-5 text-left flex items-center gap-4"
      >
        <span className="size-10 rounded-2xl border border-line text-muted grid place-items-center shrink-0"><SlidersHorizontal size={18} strokeWidth={1.6} /></span>
        <span>
          <span className="block font-medium">Ask AI to tune my budget</span>
          <span className="block text-sm text-muted">It compares your budget with what you really spend and suggests where to cut.</span>
        </span>
      </AskButton>
    } taper={taper} />
  );
}
