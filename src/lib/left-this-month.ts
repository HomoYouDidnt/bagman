// "Left this month", the one number Home, the desktop tray and the weekly check-in all show: the money in checking,
// less the bills, loan and card payments still due before the month ends, less what you've put on your cards this
// month, plus pay still coming. It falls as you spend (checking drops, or a new charge lands on a card) and as bills
// come out. A balance carried on a card from earlier months isn't taken off all at once: its payment due this month is. Spread over
// the days left, today included, it gives "safe to spend" a day. Pure, so `node src/lib/left-this-month.test.ts`
// runs it. Dates are "YYYY-MM-DD" in the user's own calendar.
import { stillOwed, type CalEvent } from "./bills-calendar.ts";
import { isChecking } from "./insights.ts";

export type Left = {
  cash: number; // in checking now (everyday accounts, not savings)
  cards: number; cardCount: number; // put on credit cards this month (new charges less refunds), not the carried balance
  bills: number; billCount: number; // bills, loan and card payments still to pay this month (after today, or due and not seen yet)
  income: number; incomeCount: number; // pay and hand-added money still to come this month
  left: number; // cash - cards - bills + income
  daysLeft: number; // today included
  perDay: number; // safe to spend a day: left over the days left, 0 when nothing is left
  next: CalEvent | null; // the next bill still to pay
};

export type LeftAccount = {
  type: string; subtype: string | null; included: boolean | null; balance: number | string | null;
  available?: number | null; // the bank's available balance, home currency: pending charges already out
  spent?: number; // a card's new charges less refunds this month (payments left out)
  // Pending money out on the account, home currency, positive. Checking: taken off the balance when the bank gives no
  // available balance, because the current balance usually leaves pending charges out (Plaid: available is current
  // less pending) while the calendar already counts a pending bill as paid. A card: what's pending this month, so the
  // cap on spent (what the card owes now) doesn't cut charges a bank's current balance doesn't hold yet.
  pending?: number;
};

// Which accounts count, the same everywhere: included checking-type accounts (not savings) for cash, and for each
// included credit card what went on it this month, never more than it owes now with its pending charges. A card in
// credit (negative) owes nothing. null cash: no checking account to count from.
// Pending, when the bank doesn't say whether its balance holds it, is counted as not in it: the lower number. A bank
// whose current balance already holds pending reads low by the pending amount until it posts, never high.
export function leftBalances(accounts: LeftAccount[]): { cash: number | null; cards: number; cardCount: number } {
  const on = accounts.filter((a) => a.included);
  const checking = on.filter(isChecking);
  const owes = (a: LeftAccount) => Math.max(0, Number(a.balance ?? 0) + Math.max(0, a.pending ?? 0));
  const spent = on.filter((a) => a.type === "credit").map((a) => Math.max(0, Math.min(owes(a), a.spent ?? 0))).filter((n) => n > 0);
  const cashOf = (a: LeftAccount) => (a.available != null ? Number(a.available) : Number(a.balance ?? 0) - Math.max(0, a.pending ?? 0));
  return {
    cash: checking.length ? round(checking.reduce((s, a) => s + cashOf(a), 0)) : null,
    cards: round(spent.reduce((s, n) => s + n, 0)),
    cardCount: spent.length,
  };
}

const lastDay = (month: string) => {
  const [y, m] = month.split("-").map(Number);
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
};

// A bill due today or in the last week counts as paid once the bank has it (posted or pending, so it's in the
// balance); until then it's still owed and counted (stillOwed). A card payment due this month counts like any bill: it pays last month's statement, while cards counts this month's
// charges, so the two don't overlap.
export function leftThisMonth(o: { cash: number; cards?: number; cardCount?: number; events: CalEvent[]; today: string }): Left {
  const { today } = o;
  const month = today.slice(0, 7);
  // done: money already in the balance (a hand-added item paid early, or one skipped or marked paid).
  const ahead = o.events.filter((e) => e.date.slice(0, 7) === month && stillOwed(e, today));
  const out = ahead.filter((e) => e.kind !== "income");
  const inn = ahead.filter((e) => e.kind === "income");
  const bills = round(out.reduce((s, e) => s + e.amount, 0));
  const income = round(inn.reduce((s, e) => s + e.amount, 0));
  const cards = round(o.cards ?? 0);
  const left = round(o.cash - cards - bills + income);
  const daysLeft = lastDay(month) - Number(today.slice(8)) + 1;
  const next = [...out].sort((a, b) => a.date.localeCompare(b.date) || b.amount - a.amount)[0] ?? null;
  return {
    cash: round(o.cash), cards, cardCount: o.cardCount ?? (cards > 0 ? 1 : 0), bills, billCount: out.length, income, incomeCount: inn.length,
    left, daysLeft, perDay: left > 0 ? round(left / daysLeft) : 0, next,
  };
}

const round = (n: number) => Math.round(n * 100) / 100;
