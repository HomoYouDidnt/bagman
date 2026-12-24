// What counts as spending, as one rule for every page that adds up rows in JS. Pure, no "@/" imports, so
// `node src/lib/spend-rule.test.ts` runs it. money_rows and money_by_month (migration 0050) are the same rule in SQL;
// change them together.
//
// A spend category, not ignored, from an included account. No category: money out is spend ("Other"), money in is
// income. Transfers, card payments and loan payments (kind "transfer", migration 0022) are neither. A loan account's
// own rows (the payment arriving, its principal and interest split) are the loan's record, not money in or out
// (migration 0038). An account you switched off counts nowhere (migration 0048).
// Money back on a spend category (a refund, a return) takes spending in that category down, never below 0 in a
// month: a return of something bought last month doesn't make this month's spending negative, and it's never income.

type Row = {
  date: string; amount: number; ignored: boolean; category_id: string | null;
  category: { kind: string } | null; account: { included: boolean; type?: string | null } | null;
};

const kindOf = (t: Pick<Row, "amount" | "category">) => t.category?.kind ?? (t.amount > 0 ? "spend" : "income");
const counts = (t: Pick<Row, "ignored" | "account">) => !t.ignored && t.account?.included !== false && t.account?.type !== "loan";

/** A purchase: money out on a spend category. Lists of charges ("largest", "purchases", the big-purchase alert) read this. */
export const isSpend = (t: Pick<Row, "amount" | "ignored" | "category" | "account">) => counts(t) && kindOf(t) === "spend" && t.amount > 0;
/** Money back on a spend category: a refund or a return. It takes spending down (netSpend), it is not income. */
export const isRefund = (t: Pick<Row, "amount" | "ignored" | "category" | "account">) => counts(t) && kindOf(t) === "spend" && t.amount < 0;
/** Counts toward spending totals, either way: a purchase or a refund. */
export const isSpendRow = (t: Pick<Row, "amount" | "ignored" | "category" | "account">) => isSpend(t) || isRefund(t);
export const isIncome = (t: Pick<Row, "amount" | "ignored" | "category" | "account">) => counts(t) && kindOf(t) === "income";

const round = (n: number) => Math.round(n * 100) / 100;

/** Spending by key (a category, or anything else), refunds taken off: each month and key adds up its signed amounts
 *  and never goes below 0. rows: spend rows only (isSpendRow), positive = money out. key: what to total by; the
 *  floor is always per month and the row's own category, so it matches money_by_month. */
export function netSpendBy<T extends { date: string; amount: number; category_id?: string | null }>(rows: T[], key: (t: T) => string): Map<string, number> {
  const cell = new Map<string, { k: string; v: number }>();
  for (const t of rows) {
    const k = key(t);
    const c = `${t.date.slice(0, 7)}|${t.category_id ?? ""}|${k}`;
    const x = cell.get(c) ?? { k, v: 0 };
    x.v += Number(t.amount);
    cell.set(c, x);
  }
  const out = new Map<string, number>();
  for (const { k, v } of cell.values()) if (v > 0) out.set(k, round((out.get(k) ?? 0) + v));
  return out;
}

/** Total spending, refunds taken off, never below 0 in any month and category (money_by_month's rule). */
export const netSpend = <T extends { date: string; amount: number; category_id?: string | null }>(rows: T[]) =>
  round([...netSpendBy(rows, () => "").values()].reduce((s, v) => s + v, 0));
