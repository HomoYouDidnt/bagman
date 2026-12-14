// Run: node src/lib/debt.test.ts
import assert from "node:assert/strict";
import { debtFacts, debtMonths, isInterest, isSplit, monthsAfter, payoff, type DebtRow } from "./debt.ts";

// A $1,000 debt at 12% (1% a month), $100 a month: the textbook answer is 11 months, about $59 of interest.
const p = payoff(1000, 12, 100)!;
assert.equal(p.never, false);
assert.equal(p.months, 11);
assert.ok(p.interest > 58 && p.interest < 60, String(p.interest));
assert.deepEqual(payoff(1000, 0, 100), { never: false, months: 10, interest: 0 });
assert.equal(payoff(1000, null, 100), null);
assert.equal(payoff(1000, 12, null), null);
assert.equal(payoff(1000, 24, 20)!.never, true); // $20 interest a month, $20 paid: never gone
assert.ok(payoff(1000, 24, 200)!.months < payoff(1000, 24, 150)!.months);

assert.equal(monthsAfter("2026-11-01", 3), "2027-02");
assert.equal(monthsAfter("2026-01", -1), "2025-12");

const row = (date: string, amount: number, account_id: string, key: string | null, name = "x", plaid_category: string | null = null): DebtRow => ({ date, amount, account_id, key, name, plaid_category });
const accounts = [{ id: "c", type: "credit" }, { id: "l", type: "loan" }];
const rows = [
  row("2026-10-03", -500, "c", "CREDIT_CARD_PAYMENT"),
  row("2026-10-04", -40, "c", "SHOPPING"), // a refund, not a payment
  row("2026-10-05", 90, "c", "SHOPPING"), // a purchase
  row("2026-10-06", 20, "c", "BANK_FEES", "Interest charged", "BANK_FEES_INTEREST_CHARGE"),
  row("2026-10-07", -350, "l", "LOAN_PAYMENTS"),
];
// Loan linked on both sides: the same $350 counts once. Not linked: the bank side still counts.
assert.deepEqual(debtMonths(rows, accounts, new Map([["2026-10", 350]]), ["2026-10"]), [{ month: "2026-10", paid: 850, interest: 20 }]);
assert.deepEqual(debtMonths([], accounts, new Map([["2026-10", 350]]), ["2026-10"]), [{ month: "2026-10", paid: 350, interest: 0 }]);

assert.deepEqual(debtFacts(rows, "c", ["2026-10"]), { interest: 20, usualPayment: 500, carrying: true });
assert.deepEqual(debtFacts(rows, "l", ["2026-10"]), { interest: 0, usualPayment: 350, carrying: false });
assert.equal(debtFacts(rows, "c", ["2026-09"]).carrying, false); // interest long ago: not carrying now
assert.ok(isInterest({ plaid_category: null, name: "INTEREST CHARGE ON PURCHASES" }));

// A car loan whose bank posts the payment and then its split, all as money in: paid once, interest from the split.
const car = [
  row("2026-11-26", -400, "l", "LOAN_PAYMENTS", "PAYMENT"),
  row("2026-11-26", -310, "l", "TRANSFER_IN", "PRINCIPAL"),
  row("2026-11-26", -90, "l", null, "INTEREST"),
  row("2026-12-26", -305, "l", "INCOME", "PRINCIPAL"), // a month the bank posted only the split
  row("2026-12-26", -95, "l", "INCOME", "INTEREST"),
];
assert.deepEqual(debtMonths(car, accounts, new Map([["2026-11", 400]]), ["2026-11", "2026-12"]),
  [{ month: "2026-11", paid: 400, interest: 90 }, { month: "2026-12", paid: 400, interest: 95 }]);
assert.deepEqual(debtFacts(car, "l", ["2026-11", "2026-12"], true), { interest: 185, usualPayment: 400, carrying: false });
assert.ok(isSplit({ amount: -90, name: "Loan Interest" }) && !isSplit({ amount: 20, name: "INTEREST" }) && !isSplit({ amount: -20, name: "Interest charge reversal" }));
// The loan's opening balance, posted as PRINCIPAL, isn't a payment (one bank does this on a car loan).
const opened = [row("2026-01-31", -40427.45, "l", "LOAN_PAYMENTS", "PRINCIPAL"), ...car];
assert.deepEqual(debtMonths(opened, accounts, new Map(), ["2026-01", "2026-11"]), [{ month: "2026-01", paid: 0, interest: 0 }, { month: "2026-11", paid: 400, interest: 90 }]);
assert.equal(debtFacts(opened, "l", ["2026-01"], true).usualPayment, 0);
// A payoff at the end is still a payment: only the first row can be the opening.
assert.equal(debtFacts([...car, row("2027-01-26", -9000, "l", "LOAN_PAYMENTS", "PAYMENT")], "l", ["2027-01"], true).usualPayment, 9000);
// A card's interest refund isn't a loan split: not interest paid, not a payment.
assert.deepEqual(debtFacts([...rows, row("2026-10-09", -5, "c", null, "PURCHASE INTEREST REFUND")], "c", ["2026-10"]), { interest: 20, usualPayment: 500, carrying: true });

console.log("debt: ok");
// Card interest as different banks name it, with or without Plaid's category.
for (const name of ["Interest on Purchases", "Interest on Cash Advances", "INTEREST CHARGE ON PURCHASES", "Purchase interest charge", "Cash advance interest"]) assert.ok(isInterest({ plaid_category: null, name }), name);
for (const name of ["Interest paid", "INTEREST", "Principal"]) assert.ok(!isInterest({ plaid_category: null, name }), name);
