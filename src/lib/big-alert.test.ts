// Run: node --experimental-strip-types src/lib/big-alert.test.ts
// The big-purchase alert (0.4.9). Each case is a charge that should or should not get a desktop notification.
// Sample data only: made-up stores, amounts and ids.
import assert from "node:assert/strict";
import { bigPurchases, budgetLine, hitText, normalSetting, notAPurchase, wellOverUsual, type BigCat, type BigSetting, type BigTxn } from "./big-alert.ts";
import type { Fixed, TAffirm } from "./taper.ts";

const TODAY = "2026-11-20";
const CATS: BigCat[] = [
  { id: "shop", key: "GENERAL_MERCHANDISE", kind: "spend" }, { id: "fun", key: "ENTERTAINMENT", kind: "spend" },
  { id: "rent", key: "RENT_AND_UTILITIES", kind: "spend" }, { id: "loans", key: "LOAN_PAYMENTS", kind: "spend" },
  { id: "xfer", key: "TRANSFER_OUT", kind: "transfer" }, { id: "pay", key: "INCOME", kind: "income" },
  { id: "car", key: "TRANSPORTATION", kind: "spend" },
];
let n = 0;
const t = (o: Partial<BigTxn>): BigTxn => ({ id: `t${++n}`, date: TODAY, amount: 250, name: "Lantern Outfitters", account_id: "chk", account_type: "depository", category_id: "shop", ...o });
const on = (o: Partial<BigSetting> = {}): BigSetting => ({ on: true, amount: 200, usual: false, skipCats: [], skipStores: [], since: "2026-11-01", ...o });
const run = (txns: BigTxn[], setting: BigSetting | null = on(), fixed: Fixed[] = [], affirm: TAffirm[] = []) =>
  bigPurchases({ setting, today: TODAY, txns, cats: CATS, fixed, affirm });
const ids = (txns: BigTxn[], ...a: Parameters<typeof run> extends [unknown, ...infer R] ? R : never) => run(txns, ...a).map((h) => h.id);

// 1. The red flag: at or over the amount fires, a cent under doesn't. Off, or no setting at all, never fires.
{
  const at = t({ amount: 200 }), under = t({ amount: 199.99 }), over = t({ amount: 342.1 });
  assert.deepEqual(ids([at, under, over]).sort(), [at.id, over.id].sort());
  assert.deepEqual(run([over], on({ on: false })), []);
  assert.deepEqual(run([over], null), []);
  assert.equal(run([over])[0].why, "amount");
}

// 2. Your exemptions: a category you never want flagged, and a store word (any case, spaces squeezed).
{
  const car = t({ category_id: "car", amount: 900, name: "Valley Auto Repair" });
  const gym = t({ amount: 480, name: "IRONHAUS   GYM annual" });
  const other = t({ amount: 300 });
  assert.deepEqual(ids([car, gym, other], on({ skipCats: ["car"], skipStores: ["ironhaus gym"] })), [other.id]);
  // An exemption word matches the merchant name too, not only the bank's text.
  const m = t({ amount: 600, name: "SQ *POS 4471", merchant_name: "Ironhaus Gym" });
  assert.deepEqual(ids([m], on({ skipStores: ["ironhaus"] })), []);
}

// 3. Monthly bills don't fire every month: a charge that matches a repeat charge (same store, within 10% or $1).
// Counter-example: a big order at a store you also pay a small subscription to still fires.
{
  const fixed: Fixed[] = [{ store: "maple court apartments", amount: 1200 }, { store: "riverbox", amount: 14.99 }];
  const rent = t({ amount: 1200, name: "Maple Court Apartments", category_id: "rent" });
  const rentUp = t({ amount: 1250, name: "Maple Court Apartments", category_id: "rent" }); // within 10%: still the bill
  const order = t({ amount: 400, name: "Riverbox", merchant_name: "Riverbox" }); // not the $14.99 plan: a purchase
  assert.deepEqual(ids([rent, rentUp, order], on(), fixed), [order.id]);
  // A rent jump past 10% isn't the usual bill any more, so it does fire once: a surprise worth hearing about.
  const jump = t({ amount: 1450, name: "Maple Court Apartments", category_id: "rent" });
  assert.deepEqual(ids([jump], on(), fixed), [jump.id]);
}

// 4. Money that isn't a purchase never fires: card payments, transfers, pay, Affirm payments, loan payments, refunds.
{
  const card = t({ amount: 900, name: "Payment Thank You", category_id: "loans" });
  const cardPlaid = t({ amount: 900, name: "Online payment", category_id: null, plaid_category: "LOAN_PAYMENTS_CREDIT_CARD_PAYMENT" });
  const xfer = t({ amount: 2000, name: "Transfer to savings", category_id: "xfer" });
  const xferPlaid = t({ amount: 2000, name: "Zelle out", category_id: null, plaid_category: "TRANSFER_OUT_ACCOUNT_TRANSFER" });
  const affirmPay = t({ amount: 250, name: "AFFIRM * PAY 8812", category_id: "shop" });
  const loan = t({ amount: 450, name: "Northway Auto Finance", category_id: "car", loan_paid: true });
  const loanAcct = t({ amount: 450, name: "Principal", account_type: "loan" });
  const refund = t({ amount: -350 });
  const ignored = t({ amount: 500, ignored: true });
  const pay = t({ amount: 800, category_id: "pay", name: "Payroll" });
  const all = [card, cardPlaid, xfer, xferPlaid, affirmPay, loan, loanAcct, refund, ignored, pay];
  assert.deepEqual(run(all), []);
  const cats = new Map(CATS.map((c) => [c.id, c]));
  assert.equal(notAPurchase(card, cats, []), "loan or card payment");
  assert.equal(notAPurchase(xfer, cats, []), "transfer or income");
  assert.equal(notAPurchase(affirmPay, cats, []), "Affirm payment");
  // Uncategorized charges still count: no category is not an exemption.
  assert.equal(notAPurchase(t({ category_id: null }), cats, []), null);
}

// 5. Old history never fires: before the day it was turned on, or more than 5 days back. A pending row counts.
{
  const before = t({ date: "2026-11-18", amount: 700 });
  const old = t({ date: "2026-11-14", amount: 700 });
  const recent = t({ date: "2026-11-15", amount: 700 });
  const pending = t({ amount: 260, pending: true });
  assert.deepEqual(ids([before, old, recent, pending], on({ since: "2026-11-19" })), [pending.id]);
  assert.deepEqual(ids([old, recent], on({ since: "2026-11-01" })), [recent.id]);
  assert.equal(run([pending])[0].pending, true);
}

// 6. "Well over usual": only when turned on, with 3 earlier charges at that store, 2x the middle and $25 more.
{
  const hist = ["2026-10-01", "2026-10-08", "2026-10-15"].map((date) => t({ date, amount: 30, name: "Cedar Grill" }));
  const big = t({ amount: 95, name: "Cedar Grill" });
  assert.deepEqual(ids([...hist, big], on({ amount: null, usual: true })), [big.id]);
  assert.equal(run([...hist, big], on({ amount: null, usual: true }))[0].usual, 30);
  assert.deepEqual(ids([...hist, big], on({ amount: 200, usual: false })), [], "under the flag and usual is off");
  assert.deepEqual(ids([hist[0], hist[1], big], on({ amount: null, usual: true })), [], "two earlier charges isn't a usual");
  assert.equal(wellOverUsual(55, [30, 30, 30]), null, "under $25 more");
  assert.equal(wellOverUsual(59, [30, 30, 30]), null, "under twice");
  assert.equal(wellOverUsual(60, [30, 30, 30]), 30);
  // Over the flag, the amount reason wins (one hit, not two).
  const huge = t({ amount: 400, name: "Cedar Grill" });
  const h = run([...hist, huge], on({ usual: true }));
  assert.equal(h.length, 1); assert.equal(h[0].why, "amount");
}

// 7. An Affirm buy is a purchase on the day you made it, at its full price; your words exempt it too.
{
  const plans: TAffirm[] = [
    { loan_id: "L-1", merchant: "Brightline Furniture", amount: 900, bought: "2026-11-19" },
    { loan_id: "L-2", merchant: "Pebble Books", amount: 60, bought: "2026-11-19" },
    { loan_id: "L-3", merchant: "Brightline Furniture", amount: 900, bought: "2026-10-01" },
  ];
  const h = run([], on(), [], plans);
  assert.equal(h.length, 1); assert.equal(h[0].affirm, true); assert.equal(h[0].account, "affirm");
  assert.deepEqual(run([], on({ skipStores: ["brightline"] }), [], plans), []);
  assert.equal(hitText(h[0], on()).path, "/calendar");
}

// 8. Saving the setting: amounts cleaned, on only when something can fire, and "since" kept while it stays on.
{
  const a = normalSetting({ on: true, amount: 199.999, skipStores: [" Ironhaus  Gym ", "ironhaus gym", ""] }, TODAY);
  assert.deepEqual(a, { on: true, amount: 200, usual: false, skipCats: [], skipStores: ["ironhaus gym"], since: TODAY });
  const later = normalSetting({ on: true, amount: 300 }, "2026-12-05", a);
  assert.equal(later.since, TODAY, "changing the amount keeps the start day");
  const off = normalSetting({ on: false, amount: 300 }, "2026-12-05", later);
  assert.equal(off.on, false); assert.equal(off.since, null);
  assert.equal(normalSetting({ on: true, amount: 300 }, "2026-12-09", off).since, "2026-12-09", "back on starts fresh");
  assert.equal(normalSetting({ on: true, amount: -5 }, TODAY).on, false, "no amount and no usual: nothing to fire");
  assert.equal(normalSetting({ on: true, amount: null, usual: true }, TODAY).on, true);
}

// 9. The words: can the budget take it?
{
  assert.equal(budgetLine({ left: 412.4, perDay: 37.49, daysLeft: 11 }), "Left this month after it: $412, about $37 a day.");
  assert.equal(budgetLine({ left: -88 }), "That puts you $88 past what's left this month.");
  assert.equal(budgetLine({ left: 100 }, { left: -20 }), "Left this month after it: $100. Your spending allowance is $20 over.");
  assert.equal(budgetLine(null, { left: 55 }), "Spending allowance left: $55.");
  assert.equal(budgetLine(null, null), "");
  const [hit] = run([t({ amount: 342.1, name: "Lantern Outfitters", pending: true })]);
  assert.deepEqual(hitText(hit, on()), { title: "$342.10 at Lantern Outfitters (pending)", body: "Over your $200 flag.", path: "/transactions?q=Lantern%20Outfitters" });
}

console.log("big-alert ok");
