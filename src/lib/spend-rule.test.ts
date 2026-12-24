// Run: node --no-warnings src/lib/spend-rule.test.ts
// Refunds take spending down in their own category, never below 0 in a month. Made-up rows.
import assert from "node:assert/strict";
import { isIncome, isRefund, isSpend, isSpendRow, netSpend, netSpendBy } from "./spend-rule.ts";

const spend = { kind: "spend" }, xfer = { kind: "transfer" }, pay = { kind: "income" };
const acct = { included: true, type: "credit" };
const row = (date: string, amount: number, category_id: string | null, category: { kind: string } | null = spend, extra: object = {}) =>
  ({ date, amount, category_id, category, ignored: false, account: acct, ...extra });

const shoes = row("2026-11-03", 120, "shop"), back = row("2026-11-20", -60, "shop"), food = row("2026-11-04", 40, "food");
assert.equal(isSpend(back), false, "a refund isn't a purchase");
assert.equal(isRefund(back), true);
assert.equal(isIncome(back), false, "a refund isn't income");
assert.equal(isSpendRow(back) && isSpendRow(shoes), true);
assert.equal(isSpendRow(row("2026-11-05", -500, null, xfer)), false, "a card payment is neither");
assert.equal(isSpendRow(row("2026-11-05", -2000, "pay", pay)), false, "pay is income");
assert.equal(isRefund(row("2026-11-05", -30, null, null)), false, "money in with no category is income, as before");
assert.equal(isRefund({ ...back, ignored: true }), false, "an ignored refund counts nowhere");
assert.equal(isRefund({ ...back, account: { included: false } }), false, "a switched-off account counts nowhere");

// $120 shoes, $60 back, $40 food: $100 spent, $60 on shopping.
const nov = [shoes, back, food];
assert.equal(netSpend(nov), 100);
assert.deepEqual([...netSpendBy(nov, (t) => t.category_id!)], [["shop", 60], ["food", 40]]);

// A return bigger than the month's spending in its category: 0 there, never negative, and other categories untouched.
const dec = [row("2026-12-02", -120, "shop"), row("2026-12-03", 25, "shop"), row("2026-12-04", 30, "food")];
assert.equal(netSpend(dec), 30, "shopping floors at 0; food still counts");
assert.equal(netSpendBy(dec, (t) => t.category_id!).has("shop"), false);
// The floor is per month: November's shoes stay, December's return doesn't reach back.
assert.equal(netSpend([shoes, ...dec]), 150);
// Totals by a coarser key still floor each category first.
assert.deepEqual([...netSpendBy(dec, () => "all")], [["all", 30]]);
console.log("spend-rule ok");
