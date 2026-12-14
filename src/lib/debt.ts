// The Debt page's maths. Pure, so `node src/lib/debt.test.ts` runs it.
// Card interest as banks name it: "INTEREST CHARGE ON PURCHASES", "Interest on Cash Advances", "Purchase interest charge".
const INTEREST_NAME = /\binterest (charge|charged|on)\b|\b(purchase|cash advance|balance transfer) interest\b/i;
export const isInterest = (t: { plaid_category?: string | null; name: string }) => t.plaid_category === "BANK_FEES_INTEREST_CHARGE" || INTEREST_NAME.test(t.name);
/** A loan's payment split, as some banks post it on the loan after the payment itself: "PRINCIPAL", "INTEREST" (money in). */
export const isSplit = (t: { amount: number; name: string }) => t.amount < 0 && /\b(principal|interest)\b/i.test(t.name) && !INTEREST_NAME.test(t.name);
/** Interest paid out of a loan payment's split. Positive. */
const splitInterest = (rows: { amount: number; name: string }[]) => rows.filter((r) => isSplit(r) && /\binterest\b/i.test(r.name)).reduce((s, r) => s - r.amount, 0);
/** A loan's first row when it dwarfs every later one: the amount borrowed, posted as PRINCIPAL when the loan opened. Not a payment. */
export function withoutOpening<T extends { date: string; amount: number; account_id: string }>(rows: T[]): T[] {
  const drop = new Set<T>();
  for (const id of new Set(rows.map((r) => r.account_id))) {
    const own = rows.filter((r) => r.account_id === id && r.amount < 0).sort((a, b) => a.date.localeCompare(b.date));
    const rest = own.slice(1).map((r) => -r.amount).sort((a, b) => a - b);
    if (rest.length >= 2 && -own[0].amount > 10 * rest[Math.floor(rest.length / 2)]) drop.add(own[0]);
  }
  return rows.filter((r) => !drop.has(r));
}
/** What was paid on one loan in these rows: the payment rows, or the split when the bank posts only that. Never both. */
const loanPaid = (rows: DebtRow[]) => {
  const pay = rows.filter((r) => isPayment(r) && !isSplit(r)).reduce((s, r) => s - r.amount, 0);
  return pay > 0 ? pay : rows.filter(isSplit).reduce((s, r) => s - r.amount, 0);
};

/** Month by month until a balance is gone. Null with no rate. never: the payment doesn't cover the interest. */
export function payoff(balance: number, apr: number | null, payment: number | null) {
  if (apr == null || !payment || payment <= 0) return null;
  const rate = apr / 1200;
  if (balance > 0 && payment <= balance * rate) return { never: true as const, months: 0, interest: 0 };
  let left = balance, months = 0, interest = 0;
  while (left > 0.005 && months < 1200) {
    const i = left * rate;
    interest += i;
    left = Math.max(0, left + i - payment);
    months++;
  }
  return { never: false as const, months, interest };
}

/** "YYYY-MM" n months after "YYYY-MM-DD" or "YYYY-MM". */
export function monthsAfter(from: string, n: number) {
  const d = new Date(Date.UTC(Number(from.slice(0, 4)), Number(from.slice(5, 7)) - 1 + n, 1));
  return d.toISOString().slice(0, 7);
}

export type DebtRow = { date: string; amount: number; name: string; plaid_category: string | null; account_id: string; key: string | null };
const PAYMENT = new Set(["CREDIT_CARD_PAYMENT", "LOAN_PAYMENTS", "TRANSFER_IN"]);
/** Money arriving on a debt account. A refund on a card is money in too, but it isn't a payment. */
export const isPayment = (r: Pick<DebtRow, "amount" | "key">) => r.amount < 0 && PAYMENT.has(r.key ?? "");

/** Each month's payments and interest. Loans paid from a bank whose loan account isn't linked only show on the bank side
 * (bankLoans); when both sides are linked they're the same money, so the bigger one counts, never both. */
export function debtMonths(rows: DebtRow[], accounts: { id: string; type: string }[], bankLoans: Map<string, number>, months: string[]) {
  const type = new Map(accounts.map((a) => [a.id, a.type]));
  const loans = withoutOpening(rows.filter((r) => type.get(r.account_id) === "loan"));
  return months.map((month) => {
    const inMonth = rows.filter((r) => r.date.startsWith(month));
    const onCards = inMonth.filter((r) => type.get(r.account_id) === "credit" && isPayment(r)).reduce((s, r) => s - r.amount, 0);
    const loanRows = loans.filter((r) => r.date.startsWith(month));
    const onLoans = [...new Set(loanRows.map((r) => r.account_id))].reduce((s, id) => s + loanPaid(loanRows.filter((r) => r.account_id === id)), 0);
    const interest = inMonth.filter((r) => r.amount > 0 && isInterest(r)).reduce((s, r) => s + r.amount, 0) + splitInterest(loanRows);
    return { month, paid: onCards + Math.max(onLoans, bankLoans.get(month) ?? 0), interest };
  });
}

/** One debt's numbers from its own rows: interest charged (or paid, on a loan's split), and its usual payment over the full months given. */
export function debtFacts(rows: DebtRow[], accountId: string, fullMonths: string[], loan = false) {
  const mine = rows.filter((r) => r.account_id === accountId && (loan || !isSplit(r))); // a split is a loan's alone
  const own = loan ? withoutOpening(mine) : mine;
  const charged = (rs: DebtRow[]) => rs.filter((r) => r.amount > 0 && isInterest(r)).reduce((s, r) => s + r.amount, 0);
  const inFull = (r: DebtRow) => fullMonths.some((m) => r.date.startsWith(m));
  const interest = charged(own) + splitInterest(own);
  // A payment and its split are the same money: the split only counts when the bank posted no payment row that month.
  const recent = fullMonths.reduce((s, m) => s + loanPaid(own.filter((r) => r.date.startsWith(m))), 0);
  const interestRecent = charged(own.filter(inFull));
  return { interest, usualPayment: fullMonths.length ? recent / fullMonths.length : 0, carrying: interestRecent >= 1 };
}
