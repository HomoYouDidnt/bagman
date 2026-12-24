import assert from "node:assert/strict";
import { leftBalances, leftThisMonth } from "./left-this-month.ts";
import type { CalEvent } from "./bills-calendar.ts";

const ev = (date: string, amount: number, kind: CalEvent["kind"] = "bill", name = "x", card = false): CalEvent =>
  ({ key: `${name}${date}${amount}`, date, name, amount, kind, ...(card ? { card: true as const } : {}) });

// Bills after today count, today's and earlier ones don't, next month's don't.
const events = [ev("2026-12-01", 1450, "income", "SS"), ev("2026-12-09", 50), ev("2026-12-10", 575, "loan", "Car"), ev("2026-12-20", 57.25, "loan"), ev("2026-12-28", 15.99), ev("2027-01-02", 575, "loan")];
const l = leftThisMonth({ cash: 1000, events, today: "2026-12-09" });
assert.equal(l.bills, 648.24);
assert.equal(l.billCount, 3);
assert.equal(l.income, 0);
assert.equal(l.cards, 0);
assert.equal(l.left, 351.76);
assert.equal(l.daysLeft, 23);
assert.equal(l.perDay, 15.29);
assert.equal(l.next?.name, "Car");

// This month's card spending comes off, and the card's payment due this month (last month's statement) is a bill too.
const c = leftThisMonth({ cash: 1000, cards: 250.5, cardCount: 2, events: [...events, ev("2026-12-15", 120, "bill", "Visa payment", true)], today: "2026-12-09" });
assert.equal(c.cards, 250.5);
assert.equal(c.cardCount, 2);
assert.equal(c.bills, 768.24, "card payment counted");
assert.equal(c.billCount, 4);
assert.equal(c.left, -18.74);
assert.equal(c.perDay, 0);

// Pay still coming adds; nothing left gives 0 a day, not a negative.
const p = leftThisMonth({ cash: 100, events: [ev("2026-12-15", 500), ev("2026-12-20", 300, "income")], today: "2026-12-09" });
assert.equal(p.left, -100);
assert.equal(p.perDay, 0);
assert.equal(p.incomeCount, 1);

// Last day of the month: one day left, no bills ahead, all of it is today's.
const last = leftThisMonth({ cash: 250, events, today: "2026-12-31" });
assert.equal(last.daysLeft, 1);
assert.equal(last.bills, 0);
assert.equal(last.perDay, 250);
assert.equal(last.next, null);

// Which accounts count: included checking (not savings) for cash; for cards, what went on them this month, capped at
// what they owe now. A carried balance doesn't come off all at once: a large carried card balance with no charges
// this month used to make Home read thousands below zero.
const b = leftBalances([
  { type: "depository", subtype: "checking", included: true, balance: "812.40" },
  { type: "depository", subtype: "savings", included: true, balance: 5000 },
  { type: "depository", subtype: "checking", included: false, balance: 900 },
  { type: "credit", subtype: "credit card", included: true, balance: 310.25, spent: 45.5 },
  { type: "credit", subtype: "credit card", included: true, balance: 9800, spent: 0 }, // carried debt, nothing new
  { type: "credit", subtype: "credit card", included: true, balance: 30, spent: 80 }, // paid down mid-month: only what's owed
  { type: "credit", subtype: "credit card", included: true, balance: -20, spent: 15 }, // paid past zero: owes nothing
  { type: "credit", subtype: "credit card", included: false, balance: 999, spent: 999 },
]);
assert.deepEqual(b, { cash: 812.4, cards: 75.5, cardCount: 2 });
assert.equal(leftBalances([{ type: "credit", subtype: "credit card", included: true, balance: 500, spent: -40 }]).cards, 0, "refunds past charges: nothing");
assert.equal(leftBalances([{ type: "depository", subtype: "savings", included: true, balance: 10 }]).cash, null, "no checking: no number");

// Pending money out. No available balance from the bank: a $120 pending debit isn't in the current balance yet, while
// the calendar already counts a pending bill as paid, so it comes off cash. With an available balance it's already out.
const chk = { type: "depository", subtype: "checking", included: true, balance: 500 };
assert.equal(leftBalances([{ ...chk, available: null, pending: 120 }]).cash, 380);
assert.equal(leftBalances([{ ...chk, available: 380, pending: 120 }]).cash, 380, "available already has it: not twice");
// A card whose balance leaves pending out: $200 posted and paid off, $60 pending. Spent this month is $260; it owes $60
// with the pending charge, so $60 counts (the cap used to cut it to $0).
const card = { type: "credit", subtype: "credit card", included: true };
assert.equal(leftBalances([{ ...card, balance: 0, spent: 260, pending: 60 }]).cards, 60);
assert.equal(leftBalances([{ ...card, balance: -100, spent: 60, pending: 60 }]).cards, 0, "in credit past the pending charge: owes nothing");
assert.equal(leftBalances([{ ...card, balance: 9800, spent: 45, pending: 45 }]).cards, 45, "a carried balance still never comes off");

// A worked example: $880 in checking, $940 due, and a roommate's $250 on the 26th counted.
const gd = { key: "p:g:2026-12-26", date: "2026-12-26", name: "Roommate, internet share", amount: 250, kind: "income" as const, planned: true as const };
const bill = { key: "b", date: "2026-12-28", name: "Bills", amount: 940, kind: "bill" as const };
const ex = leftThisMonth({ cash: 880, events: [bill, gd], today: "2026-12-13" });
assert.deepEqual([ex.left, ex.income, ex.incomeCount], [190, 250, 1]);
// Already in early: the deposit is in checking now, so it isn't added again.
assert.equal(leftThisMonth({ cash: 1130, events: [bill, { ...gd, done: true as const }], today: "2026-12-21" }).left, 190);
console.log("left-this-month ok");
