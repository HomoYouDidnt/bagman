// Named funds: savings goals with a target and progress. Pure, no "@/" imports, so `node src/lib/funds.test.ts` runs it.
// No real money moves anywhere here. "Saved" is what you mark as put aside; a fund can also count the balance of one of
// your savings accounts.
//
// The rules, each from a way a simpler version misled:
// - Several funds often share one savings account. Each counting the whole balance would show $3,000 three times, so
//   the balance is shared out in your order: the first fund takes what it still needs, then the next.
// - What you marked as saved comes first and the account tops it up, so a fund never counts past its target from the
//   account, and an overdrawn or unknown balance counts as nothing.
// - Progress is capped at 100% for the bar, but what you marked as saved is shown as is, even past the target.
// - An account you switched off (Include in totals) isn't your money: a fund pointing at one counts $0 from it and
//   says why (accountOff), until you switch it back on or pick another. 0.5.1 counted its balance.

export type Fund = {
  id: string; name: string; target: number; saved: number; account_id?: string | null; sort?: number | null; created_at?: string | null;
  saved_month?: string | null; saved_month_amount?: number | null;
};
export type FundView = Fund & { fromAccount: number; total: number; share: number; left: number; done: boolean; accountOff: boolean };

const r2 = (n: number) => Math.round(n * 100) / 100;
const num = (n: unknown) => (Number.isFinite(Number(n)) ? Number(n) : 0);

/** Your order: sort, then oldest first. */
export const inOrder = <T extends Fund>(funds: T[]) =>
  [...funds].sort((a, b) => num(a.sort) - num(b.sort) || String(a.created_at ?? "").localeCompare(String(b.created_at ?? "")) || a.name.localeCompare(b.name));

/** Each fund's progress. balances: account id to its balance (home currency); a missing account counts nothing.
 *  off: accounts you switched off, which count nothing even if a balance for one is passed. */
export function fundProgress(funds: Fund[], balances: Map<string, number | null | undefined>, off: ReadonlySet<string> = new Set()): FundView[] {
  const pool = new Map<string, number>();
  for (const [id, b] of balances) if (!off.has(id)) pool.set(id, Math.max(0, num(b)));
  return inOrder(funds).map((f) => {
    const target = Math.max(0, num(f.target)), saved = Math.max(0, num(f.saved));
    let fromAccount = 0;
    if (f.account_id && pool.has(f.account_id)) {
      const have = pool.get(f.account_id)!;
      fromAccount = r2(Math.min(have, Math.max(0, target - saved)));
      pool.set(f.account_id, r2(have - fromAccount));
    }
    const total = r2(saved + fromAccount);
    return { ...f, target, saved, fromAccount, total, accountOff: !!f.account_id && off.has(f.account_id), share: target > 0 ? Math.min(1, total / target) : 0, left: r2(Math.max(0, target - total)), done: target > 0 && total >= target };
  });
}

/** How much of this month's "saved so far" already went into funds. A fund that marked an earlier month counts 0. */
export const movedThisMonth = (funds: Fund[], month: string) =>
  r2(funds.filter((f) => f.saved_month === month).reduce((s, f) => s + Math.max(0, num(f.saved_month_amount)), 0));

/** The fund to suggest for "saved so far": the first in your order that isn't full yet, else none. */
export const suggestFund = (views: FundView[]) => views.find((f) => !f.done) ?? null;
