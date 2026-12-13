// Run: node src/lib/bills-calendar.test.ts
import assert from "node:assert/strict";
import { billsCalendar, shiftMonth, stale, type CalLoan, type CalPlanned, type CalStream } from "./bills-calendar.ts";

const s = (o: Partial<CalStream>): CalStream => ({ id: o.name ?? "x", name: "X", frequency: "MONTHLY", amount: 10, last_date: "2026-11-20", next_date: "2026-12-20",
  is_income: false, active: true, status: "MATURE", category: "ENTERTAINMENT", account_type: "depository", ...o });
const today = "2026-12-07";

assert.equal(shiftMonth("2026-12", 1), "2027-01");
assert.equal(shiftMonth("2026-01", -1), "2025-12");
// Not seen since April: stopped. Seen last month: live.
assert.equal(stale(s({ last_date: "2026-04-10" }), today), true);
assert.equal(stale(s({}), today), false);
assert.equal(stale(s({ frequency: "UNKNOWN" }), today), true);

const streams: CalStream[] = [
  s({ name: "Netflix", last_date: "2026-04-10", next_date: "2026-12-10" }), // stale
  s({ name: "Discord", last_date: "2026-11-25", next_date: "2026-12-25", amount: 9.99 }),
  s({ name: "Phone", last_date: "2026-11-05", next_date: null, amount: 31.5, category: "RENT_AND_UTILITIES" }), // no next date
  s({ name: "Affirm", last_date: "2026-11-27", next_date: "2026-12-27", amount: 128.4, category: "LOAN_PAYMENTS" }), // carried by a loan
  s({ name: "Transfer DB", frequency: "WEEKLY", last_date: "2026-12-04", next_date: "2026-12-11", amount: 76.5, category: "TRANSFER_OUT" }),
  s({ name: "Transfer CR", frequency: "WEEKLY", last_date: "2026-12-04", next_date: "2026-12-11", amount: 76.5, is_income: true, category: "TRANSFER_IN" }),
  s({ name: "Interest on Purchases", last_date: "2026-11-26", next_date: "2026-12-26", category: "BANK_FEES", account_type: "credit" }),
  s({ name: "Social Security", last_date: "2026-12-01", next_date: "2027-01-01", amount: 1450, is_income: true, category: "GOVERNMENT_AND_NON_PROFIT" }),
  s({ name: "Card payment in", last_date: "2026-11-20", next_date: "2026-12-20", amount: 295, is_income: true, category: "CREDIT_CARD_PAYMENT", account_type: "credit" }),
  s({ name: "Nintendo", frequency: "ANNUALLY", last_date: "2026-11-16", next_date: "2027-11-16" }),
  s({ name: "Gym", frequency: "WEEKLY", last_date: "2026-12-02", next_date: "2026-12-09", amount: 5 }),
  s({ name: "Off", active: false }),
];
const loans: CalLoan[] = [
  { id: "a41", name: "Affirm", payment: 42.15, pay_day: 17, pay_match: "affirm", owed: 84.3 }, // 2 left: Dec 17, Jan 17
  { id: "a5", name: "Affirm", payment: 50, pay_day: 5, pay_match: "affirm", owed: 100 }, // Dec 5 past: Jan 5, Feb 5
  { id: "a24", name: "Affirm", payment: 24.6, pay_day: null, pay_match: "affirm", owed: 73.8 },
];
const dec = billsCalendar(streams, loans, "2026-12", today);
const names = (m: typeof dec) => m.events.map((e) => `${e.date} ${e.name} ${e.amount}${e.note ? " " + e.note : ""}`);
assert.deepEqual(names(dec), [
  "2026-12-01 Social Security 1450",
  "2026-12-02 Gym 5",
  "2026-12-05 Affirm 50",
  "2026-12-05 Phone 31.5",
  "2026-12-09 Gym 5",
  "2026-12-16 Gym 5",
  "2026-12-17 Affirm 42.15",
  "2026-12-23 Gym 5",
  "2026-12-25 Discord 9.99",
  "2026-12-30 Gym 5",
]);
assert.deepEqual(dec.noDay.map((l) => l.id), ["a24"]);
const jan = billsCalendar(streams, loans, "2027-01", today);
assert.ok(names(jan).includes("2027-01-17 Affirm 42.15 last payment"));
assert.ok(names(jan).includes("2027-01-05 Affirm 50"));
assert.ok(!names(billsCalendar(streams, loans, "2027-02", today)).some((x) => x.includes("42.15")));
assert.ok(names(billsCalendar(streams, loans, "2027-02", today)).includes("2027-02-05 Affirm 50 last payment"));
assert.ok(names(billsCalendar(streams, loans, "2027-11", today)).includes("2027-11-16 Nintendo 10"));
// Day 31 lands on the last day of a short month.
const feb = billsCalendar([s({ name: "Rent", last_date: "2026-12-31", next_date: "2027-01-31" })], [], "2027-02", "2027-01-05");
assert.deepEqual(names(feb), ["2027-02-28 Rent 10"]);
// A card payment out of checking is still on the calendar, marked as a card payment (it counts as a bill).
const pay = billsCalendar([s({ name: "Visa payment", amount: 120, category: "CREDIT_CARD_PAYMENT" }), s({ name: "Rent" })], [], "2026-12", today).events;
assert.deepEqual(pay.map((e) => [e.name, e.card ?? false]), [["Visa payment", true], ["Rent", false]]);

// Planned money (Dec 13): A roommate's $250 toward the internet bill, typed in for the 26th of every month.
const gd: CalPlanned = { id: "g", name: "Roommate, internet share", amount: 250, income: true, day: 26, active: true };
const p1 = billsCalendar([], [], "2026-12", "2026-12-13", [gd]).events;
assert.deepEqual(p1.map((e) => [e.date, e.name, e.amount, e.kind, e.planned, e.done]), [["2026-12-26", "Roommate, internet share", 250, "income", true, undefined]]);
// Every month, on its day (the 26th always exists; a 31 falls back to the month's last day).
assert.equal(billsCalendar([], [], "2027-02", "2026-12-13", [gd]).events[0].date, "2027-02-26");
assert.equal(billsCalendar([], [], "2027-02", "2026-12-13", [{ ...gd, day: 31 }]).events[0].date, "2027-02-28");
// Switched off, or a hand-added bill.
assert.equal(billsCalendar([], [], "2026-12", "2026-12-13", [{ ...gd, active: false }]).events.length, 0);
assert.equal(billsCalendar([], [], "2026-12", "2026-12-13", [{ ...gd, income: false, name: "Gym" }]).events[0].kind, "bill");
// It arrived early (a $250 deposit on the 20th): shown as already in, so left this month doesn't count it twice.
const early = billsCalendar([], [], "2026-12", "2026-12-21", [gd], [{ date: "2026-12-20", amount: -250 }]).events[0];
assert.deepEqual([early.done, early.note], [true, "already in"]);
// A $250 payment out, a deposit of another size, or one from weeks before isn't it.
for (const seen of [[{ date: "2026-12-20", amount: 250 }], [{ date: "2026-12-20", amount: -40 }], [{ date: "2026-12-02", amount: -250 }]])
  assert.equal(billsCalendar([], [], "2026-12", "2026-12-21", [gd], seen).events[0].done, undefined);
// One deposit marks one item, not two.
const two = billsCalendar([], [], "2026-12", "2026-12-21", [gd, { ...gd, id: "h", name: "Mom" }], [{ date: "2026-12-20", amount: -250 }]).events;
assert.deepEqual(two.map((e) => e.done ?? false).sort(), [false, true]);
// Once the bank finds the same $250 every month, its copy is left out and the hand-typed day stays.
const both = billsCalendar([s({ name: "ZELLE FROM J DOE", amount: 250, is_income: true, category: "TRANSFER_IN_DEPOSIT", last_date: "2026-11-24", next_date: "2026-12-24" })], [], "2026-12", "2026-12-13", [gd]);
assert.deepEqual(names(both), ["2026-12-26 Roommate, internet share 250"]);
// Found but not yet reviewed: off the calendar, listed to add or skip, with its next date and where it came from.
{
  const found = [
    s({ name: "Hulu", review: "new", active: false, source: "bagman", amount: 18.99, next_date: "2026-12-22" }),
    s({ name: "Car loan", review: "new", active: false, source: "bank", amount: 412, category: "LOAN_PAYMENTS", next_date: "2027-01-03", last_date: "2026-12-03" }),
    s({ name: "Old gym", review: "new", active: false, last_date: "2026-03-01", next_date: "2026-04-01" }), // stopped: not worth asking
    s({ name: "Move DB", review: "new", active: false, frequency: "WEEKLY", amount: 50, category: "TRANSFER_OUT", last_date: "2026-12-04", next_date: "2026-12-11" }),
    s({ name: "Move CR", review: "new", active: false, frequency: "WEEKLY", amount: 50, is_income: true, category: "TRANSFER_IN", last_date: "2026-12-04", next_date: "2026-12-11" }),
    s({ name: "Skipped", review: "no", active: false }),
    s({ name: "Kept", review: "yes", amount: 7, next_date: "2026-12-15" }),
  ];
  const plans: CalLoan[] = [
    { id: "p1", name: "Affirm: Lamp", payment: 20, pay_day: 16, pay_match: "affirm", owed: 60, review: "new" },
    { id: "p2", name: "Affirm: Desk", payment: 30, pay_day: 9, pay_match: "affirm", owed: 30, review: "no" },
    { id: "p3", name: "Affirm: Chair", payment: 25, pay_day: 20, pay_match: "affirm", owed: 50, review: "yes" },
  ];
  const m = billsCalendar(found, plans, "2026-12", today);
  assert.deepEqual(names(m), ["2026-12-15 Kept 7", "2026-12-20 Affirm: Chair 25"]);
  assert.deepEqual(m.pending.map((p) => [p.kind, p.name, p.next, p.from, p.payments_left ?? null]), [
    ["loan", "Affirm: Lamp", "2026-12-16", "affirm", 3],
    ["stream", "Hulu", "2026-12-22", "bagman", null],
    ["stream", "Car loan", "2027-01-03", "bank", null],
  ]);
  // Once added it counts like any other bill.
  const added = billsCalendar(found.map((x) => (x.name === "Hulu" ? { ...x, review: "yes" as const, active: true } : x)), [{ ...plans[0], review: "yes" }], "2026-12", today);
  assert.deepEqual(names(added), ["2026-12-15 Kept 7", "2026-12-16 Affirm: Lamp 20", "2026-12-22 Hulu 18.99"]);
  assert.deepEqual(added.pending.map((p) => p.name), ["Car loan"]);
  assert.equal(added.noDay.length, 0);
}
console.log("bills-calendar ok");
