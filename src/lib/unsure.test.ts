// node src/lib/unsure.test.ts
import assert from "node:assert/strict";
import { CHECK_COLS, toCheck, unsureReason, type CheckRow } from "./unsure.ts";

const cat = (key: string, label: string, kind: "spend" | "income" | "transfer") => ({ id: key, key, label, kind });
const row = (x: Partial<CheckRow>): CheckRow => ({
  id: "t", date: "2026-10-01", amount: 20, name: "Starbucks", merchant_name: "Starbucks", custom_name: null, logo_url: null, currency: null,
  category_id: "FOOD", plaid_confidence: "HIGH", manual: false, category: cat("FOOD_AND_DRINK", "Dining & drinks", "spend"), ...x,
});

assert.equal(unsureReason(row({})), null, "a named, confident spend row is fine");
assert.equal(unsureReason(row({ category: null })), "none");
assert.equal(unsureReason(row({ category: cat("OTHER", "Other", "spend") })), "none", "Other counts as no category");
assert.equal(unsureReason(row({ plaid_confidence: "LOW" })), "low");
assert.equal(unsureReason(row({ amount: -522 })), "money-in", "money in on a spend category");
assert.equal(unsureReason(row({ amount: -522, category: cat("INCOME", "Income", "income") })), null, "pay on Income is fine");
assert.equal(unsureReason(row({ amount: 2500, category: cat("TRANSFER_OUT", "Transfers out", "transfer") })), "transfer");
assert.equal(unsureReason(row({ amount: 100, category: cat("TRANSFER_OUT", "Transfers out", "transfer") })), null, "a small transfer is fine");
assert.equal(unsureReason(row({ merchant_name: null, name: "CHECK 3341" })), "unknown");
assert.equal(unsureReason(row({ merchant_name: null, name: "Interest charged", category: cat("BANK_FEES", "Fees", "spend") })), null, "bankEvent places interest");
assert.equal(unsureReason(row({ merchant_name: null, name: "Cash", manual: true })), null, "typed by hand: the user named it");

// A loan's payment, as the bank posts it on the loan: "PRINCIPAL" and "INTEREST" as money in (the balance going down),
// with INTEREST filed under Fees. That is the loan being paid, not money coming in: never a question.
const loan = { type: "loan" }, card = { type: "credit" }, checking = { type: "depository" };
const fees = cat("BANK_FEES", "Fees", "spend");
assert.equal(unsureReason(row({ amount: -206.19, name: "INTEREST", merchant_name: null, category: fees, account: loan })), null, "a loan's interest split is not money in");
assert.equal(unsureReason(row({ amount: -10500, name: "PRINCIPAL", merchant_name: null, category: cat("LOAN_PAYMENTS", "Loan payments", "transfer"), account: loan })), null, "nor a large transfer");
assert.equal(unsureReason(row({ amount: -206.19, name: "INTEREST", merchant_name: null, category: null, account: loan })), null, "a loan's own rows are never asked about");
// Counter-examples: money in on a card or in checking on a spend category is still worth a look (a refund, or pay filed wrong).
assert.equal(unsureReason(row({ amount: -40, category: fees, name: "Interest refund", merchant_name: null, account: card })), "money-in", "a card credit on Fees is still asked");
assert.equal(unsureReason(row({ amount: -522, account: checking })), "money-in", "money in to checking on a spend category is still asked");
assert.equal(unsureReason(row({ amount: 61.61, name: "Interest on Purchases", merchant_name: null, category: fees, account: card })), null, "card interest charged is a known bank event");
// The rows only carry the account's type if the one select asks for it; without it the loan check above can't work.
assert.match(CHECK_COLS, /account:accounts\([^)]*\btype\b/, "the check select reads the account's type");

const c = toCheck([row({ id: "a", category: null, amount: 12 }), row({ id: "b" }), row({ id: "c", amount: -900 }), row({ id: "d", plaid_confidence: "LOW", amount: 300 })], 2);
assert.deepEqual(c.rows.map((r) => r.id), ["c", "d"], "biggest unsure first");
assert.equal(c.total, 3);
const g = toCheck([row({ id: "s1", amount: -810 }), row({ id: "s2", amount: -810 }), row({ id: "x", category: null, amount: 5 })]);
assert.deepEqual(g.rows.map((r) => r.same), [["s1", "s2"], ["x"]], "same name and reason is one question");
assert.equal(g.total, 2, "total counts questions, not transactions");
console.log("unsure ok");
