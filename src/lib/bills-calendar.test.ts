// Run: node src/lib/bills-calendar.test.ts
import assert from "node:assert/strict";
import { billsCalendar, calLoan, nextDueOn, seenFrom, shiftMonth, stale, type CalChange, type CalLoan, type CalPlanned, type CalStream } from "./bills-calendar.ts";
import { cashForecast, everydayPace } from "./cash-forecast.ts";
import { leftThisMonth } from "./left-this-month.ts";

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
  "2026-12-05 Phone 31.5 not paid yet", // due two days ago, not in the bank yet: still owed (0.4.5)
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
// Your changes. A cancelled subscription: nothing from its end day on, in this month or later ones, and a fresh bank
// stream for the same name is covered too. History before the end day stays.
{
  const sub = s({ id: "11111111-1111-1111-1111-111111111111", name: "Quillstream Plus", last_date: "2026-11-20", next_date: "2026-12-20", amount: 15 });
  const before = billsCalendar([sub], [], "2026-12", today);
  assert.equal(before.events.length, 1);
  const cancelled = { ...sub, ended_on: "2026-12-07" };
  const fresh = s({ id: "22222222-2222-2222-2222-222222222222", name: "quillstream  plus", last_date: "2026-11-10", next_date: "2026-12-10", amount: 15 });
  for (const m of ["2026-12", "2027-01", "2027-02"]) assert.equal(billsCalendar([cancelled, fresh], [], m, today).events.length, 0, `cancelled: none in ${m}`);
  // A re-found stream for it isn't offered for the calendar again either.
  assert.equal(billsCalendar([cancelled, { ...fresh, review: "new", active: false }], [], "2026-12", today).pending.length, 0);
  // Ended at the end of January: December and January still there, February not.
  const late = { ...sub, ended_on: "2027-01-31" };
  assert.equal(billsCalendar([late], [], "2027-01", today).events.length, 1);
  assert.equal(billsCalendar([late], [], "2027-02", today).events.length, 0);
}
// Single payments: skipped and paid stay in view but aren't counted (forecast and left this month skip them), hidden
// goes, moved goes to its new day even across months, and a one-time item joins.
{
  const id = "33333333-3333-3333-3333-333333333333", pid = "44444444-4444-4444-4444-444444444444";
  const gym = s({ id, name: "Ironhaus Gym", last_date: "2026-11-20", next_date: "2026-12-20", amount: 40, category: "PERSONAL_CARE" });
  const rent: CalPlanned = { id: pid, name: "Room share", amount: 300, income: false, day: 28, active: true };
  const c = (o: Partial<CalChange>): CalChange => ({ id: "c" + (o.op ?? ""), item: `s:${id}`, op: "skip", on_date: "2026-12-20", to_date: null, name: "Ironhaus Gym", amount: 40, income: false, ...o });
  const base = billsCalendar([gym], [], "2026-12", today, [rent]);
  assert.deepEqual(base.events.map((e) => e.item), [`s:${id}`, `p:${pid}`]);
  const skip = billsCalendar([gym], [], "2026-12", today, [rent], [], [c({ op: "skip" })]);
  assert.equal(skip.events.find((e) => e.name === "Ironhaus Gym")?.skipped, true);
  assert.equal(cashForecast({ cash: 1000, events: skip.events, today }).bills, 300, "a skipped one isn't in the forecast");
  assert.equal(leftThisMonth({ cash: 1000, events: skip.events, today }).left, leftThisMonth({ cash: 1000, events: base.events, today }).left + 40, "nor in left this month");
  const paid = billsCalendar([gym], [], "2026-12", today, [rent], [], [c({ op: "paid" })]);
  assert.equal(paid.events.find((e) => e.name === "Ironhaus Gym")?.paid, true);
  assert.equal(cashForecast({ cash: 1000, events: paid.events, today }).bills, 300);
  const hide = billsCalendar([gym], [], "2026-12", today, [rent], [], [c({ op: "hide" })]);
  assert.deepEqual([hide.events.length, hide.hidden], [1, 1]);
  // Moved into January: gone from December, on January 3 (alongside January's own payment).
  const move = [c({ op: "move", to_date: "2027-01-03" })];
  assert.equal(billsCalendar([gym], [], "2026-12", today, [], [], move).events.length, 0);
  const jan = billsCalendar([gym], [], "2027-01", today, [], [], move).events;
  assert.deepEqual(jan.map((e) => `${e.date} ${e.name}${e.movedFrom ? " from " + e.movedFrom : ""}`), ["2027-01-03 Ironhaus Gym from 2026-12-20", "2027-01-20 Ironhaus Gym"]);
  // A planned item's one payment can be skipped the same way.
  const pskip = billsCalendar([], [], "2026-12", today, [rent], [], [c({ item: `p:${pid}`, on_date: "2026-12-28" })]);
  assert.equal(pskip.events[0].skipped, true);
  // A one-time item: on its day, counted.
  const once = billsCalendar([], [], "2026-12", today, [], [], [c({ id: "o1", item: "once", op: "add", on_date: null, to_date: "2026-12-18", name: "Car registration", amount: 95 })]);
  assert.deepEqual(once.events.map((e) => [e.date, e.name, e.amount, e.once]), [["2026-12-18", "Car registration", 95, true]]);
  assert.equal(cashForecast({ cash: 1000, events: once.events, today }).bills, 95);
  // A change to a payment that isn't on the calendar (a date weeks from any payment) changes nothing.
  assert.equal(billsCalendar([gym], [], "2026-12", today, [], [], [c({ on_date: "2026-12-05" })]).events[0].skipped, undefined);
}
// Plans that start later (Affirm says when the next payment is due) put nothing on the calendar before then, and
// count in no total before then either. Names and amounts are made up.
{
  const today = "2026-12-14";
  const L = (o: Partial<CalLoan>): CalLoan => ({ id: "x", name: "Affirm", payment: 50, pay_day: 1, pay_match: "affirm", owed: 150, review: "yes", ...o });
  const loans: CalLoan[] = [
    L({ id: "coat", name: "Affirm: Coat Shop", payment: 47.2, pay_day: 7, owed: 283.2, next: "2027-01-07", started: false }), // 6 from Jan 7
    L({ id: "inn", name: "Affirm: Lakeside Inn", payment: 48.25, pay_day: 3, owed: 144.75, next: "2027-02-03", started: true }), // 3 from Feb 3 (paid ahead)
    L({ id: "spa", name: "Affirm: Spa Day", payment: 49.78, pay_day: 1, owed: 398.24, next: "2027-02-01", started: true }), // 8 from Feb 1
    L({ id: "lamp", name: "Affirm: Lamp", payment: 20, pay_day: 10, owed: 40, next: "2027-01-10", started: true }), // paid Dec 10, 2 left
    L({ id: "desk", name: "Affirm: Desk", payment: 30, pay_day: 20, owed: 60, next: "2027-01-20", started: true }), // Dec 20 paid early
    L({ id: "old", name: "Affirm: Old Mail", payment: 10, pay_day: 16, owed: 20, next: "2026-12-01", started: true }), // next date passed: day rules
  ];
  const on = (month: string) => billsCalendar([], loans, month, today).events.map((e) => `${e.date} ${e.name}${e.note ? " " + e.note : ""}`);
  assert.deepEqual(on("2026-12"), ["2026-12-10 Affirm: Lamp", "2026-12-16 Affirm: Old Mail"], "December: only what's really due or paid");
  assert.deepEqual(on("2027-01"), ["2027-01-07 Affirm: Coat Shop", "2027-01-10 Affirm: Lamp", "2027-01-16 Affirm: Old Mail last payment", "2027-01-20 Affirm: Desk"]);
  assert.deepEqual(on("2027-02"), ["2027-02-01 Affirm: Spa Day", "2027-02-03 Affirm: Lakeside Inn", "2027-02-07 Affirm: Coat Shop", "2027-02-10 Affirm: Lamp last payment", "2027-02-20 Affirm: Desk last payment"]);
  assert.ok(on("2027-04").includes("2027-04-03 Affirm: Lakeside Inn last payment"));
  assert.ok(on("2027-06").includes("2027-06-07 Affirm: Coat Shop last payment"));
  assert.ok(on("2027-09").includes("2027-09-01 Affirm: Spa Day last payment"));
  assert.ok(!on("2027-07").some((x) => x.includes("Coat Shop")));
  // The 60-day forecast from Dec 14 counts the Coat Shop's Jan 7 and Feb 7, the Inn's and the Spa's Feb payments,
  // and nothing of theirs before.
  const events = ["2026-12", "2027-01", "2027-02"].flatMap((m) => billsCalendar([], loans, m, today).events);
  const plans = (n: string) => events.filter((e) => e.date > today && e.name === n).map((e) => e.date);
  assert.deepEqual(plans("Affirm: Lakeside Inn"), ["2027-02-03"]);
  assert.deepEqual(plans("Affirm: Spa Day"), ["2027-02-01"]);
  assert.deepEqual(plans("Affirm: Coat Shop"), ["2027-01-07", "2027-02-07"]);
  assert.equal(leftThisMonth({ cash: 1000, events: billsCalendar([], loans, "2026-12", today).events, today }).left,
    1000 - 10, "left this month: only Old Mail's Dec 16 is still to pay");
  // Waiting for review, it says when it starts.
  const pend = billsCalendar([], [L({ id: "new", name: "Affirm: New", pay_day: 5, owed: 100, next: "2027-03-05", review: "new" })], "2026-12", today).pending;
  assert.equal(pend[0].next, "2027-03-05");
  // A repeating charge whose next date is months off (yours, or the bank's) shows nothing until then.
  const later = s({ name: "Storage Unit", last_date: null, next_date: "2027-02-05", amount: 60 });
  assert.equal(billsCalendar([later], [], "2026-12", today).events.length, 0);
  assert.equal(billsCalendar([later], [], "2027-01", today).events.length, 0);
  assert.deepEqual(billsCalendar([later], [], "2027-02", today).events.map((e) => e.date), ["2027-02-05"]);
  // Last charged in October, next in February (a pause you set): nothing in December or January.
  const paused = s({ name: "Gym Pause", last_date: "2026-10-05", next_date: "2027-02-05", vouched: true });
  assert.equal(billsCalendar([paused], [], "2026-12", today).events.length, 0);
  assert.equal(billsCalendar([paused], [], "2027-01", today).events.length, 0);
  assert.equal(billsCalendar([paused], [], "2027-02", today).events.length, 1);
}
// 0.4.5: an outside review's findings, each as the counter-example it was found with. Names and amounts are made up.
{
  const today = "2026-12-14";
  const L = (o: Partial<CalLoan>): CalLoan => ({ id: "x", name: "Affirm", payment: 100, pay_day: 20, pay_match: "affirm", owed: 300, review: "yes", ...o });
  const on = (loans: CalLoan[], month: string, t = today) => billsCalendar([], loans, month, t).events.map((e) => `${e.date} ${e.amount}${e.note ? " " + e.note : ""}`);
  // Pay in 4 every two weeks: the lender's schedule, not one a month on the next payment's day.
  const sofa = L({ id: "sofa", name: "Affirm: Sofa Barn", owed: 300, next: "2026-12-20", started: true,
    schedule: [{ date: "2026-12-06", amount: 100 }, { date: "2026-12-20", amount: 100 }, { date: "2027-01-03", amount: 100 }, { date: "2027-01-17", amount: 100 }] });
  assert.deepEqual(on([sofa], "2026-12"), ["2026-12-06 100 paid", "2026-12-20 100"]);
  assert.deepEqual(on([sofa], "2027-01"), ["2027-01-03 100", "2027-01-17 100 last payment"]);
  assert.deepEqual(on([sofa], "2027-02"), []);
  // On Jan 1 (Dec 20 paid, $200 left): both January payments are still to pay.
  const jan1 = billsCalendar([], [{ ...sofa, owed: 200, next: "2027-01-03" }], "2027-01", "2027-01-01").events;
  assert.equal(leftThisMonth({ cash: 1000, events: jan1, today: "2027-01-01" }).bills, 200);
  // A refund that leaves less owed than the schedule shortens its end; a last payment a few cents off is used as given.
  assert.deepEqual(on([{ ...sofa, owed: 250 }], "2027-01"), ["2027-01-03 100", "2027-01-17 50 last payment"]);
  const cents = L({ id: "c", owed: 100.02, next: "2027-01-05", schedule: [{ date: "2027-01-05", amount: 33.34 }, { date: "2027-02-05", amount: 33.34 }, { date: "2027-03-05", amount: 33.34 }] });
  assert.deepEqual(on([cents], "2027-03"), ["2027-03-05 33.34 last payment"]);
  // A schedule payment whose day passed unpaid is past due and still counted, this week; months-old, it's shown only.
  const lateOne = billsCalendar([], [{ ...sofa, next: "2026-12-11" , schedule: [{ date: "2026-12-11", amount: 100 }, { date: "2026-12-25", amount: 100 }, { date: "2027-01-08", amount: 100 }] }], "2026-12", today).events;
  assert.deepEqual(lateOne.map((e) => `${e.date} ${e.note ?? ""} ${e.owing ?? ""}`), ["2026-12-11 past due true", "2026-12-25  "]);
  assert.equal(leftThisMonth({ cash: 1000, events: lateOne, today }).bills, 200);
  // No schedule: the last payment is what's left ($250 at $100: 100, 100, 50), not a full one.
  const plain = L({ id: "p", owed: 250, next: null });
  assert.deepEqual(["2026-12", "2027-01", "2027-02"].flatMap((m) => on([plain], m)), ["2026-12-20 100", "2027-01-20 100", "2027-02-20 50 last payment"]);
  assert.equal(["2026-12", "2027-01", "2027-02", "2027-03"].flatMap((m) => billsCalendar([], [plain], m, today).events).reduce((t, e) => t + e.amount, 0), 250);
}
{
  const today = "2026-12-14";
  const id = "55555555-5555-5555-5555-555555555555";
  const power = s({ id, name: "Power Co", amount: 120, last_date: "2026-11-18", next_date: "2026-12-18", category: "RENT_AND_UTILITIES" });
  const ch = (o: Partial<CalChange>): CalChange => ({ id: "m1", item: `s:${id}`, op: "move", on_date: "2026-12-18", to_date: "2026-12-28", name: "Power Co", amount: 120, income: false, ...o });
  // Moved to the 28th, then the bank predicts the 17th: still one payment, on the 28th.
  const drift = billsCalendar([{ ...power, next_date: "2026-12-17" }], [], "2026-12", today, [], [], [ch({})]).events;
  assert.deepEqual(drift.map((e) => e.date), ["2026-12-28"]);
  assert.equal(leftThisMonth({ cash: 1000, events: drift, today }).bills, 120);
  // Skipped, then the bank shifts it a day: still skipped.
  const sk = billsCalendar([{ ...power, next_date: "2026-12-17" }], [], "2026-12", today, [], [], [ch({ op: "skip", to_date: null })]).events;
  assert.equal(sk[0].skipped, true);
  assert.equal(leftThisMonth({ cash: 1000, events: sk, today }).bills, 0);
  // A weekly charge: a skip lands on the nearest week only.
  const wk = s({ id, name: "Lunch Club", frequency: "WEEKLY", amount: 12, last_date: "2026-12-10", next_date: "2026-12-17" });
  const wks = billsCalendar([wk], [], "2026-12", today, [], [], [ch({ op: "skip", on_date: "2026-12-18", to_date: null, name: "Lunch Club", amount: 12 })]).events;
  assert.deepEqual(wks.filter((e) => e.skipped).map((e) => e.date), ["2026-12-17"]);
  // Quarterly bills are on the calendar, every third month on their day.
  const water = s({ name: "County Water", frequency: "QUARTERLY", amount: 180, last_date: "2026-12-05", next_date: "2027-03-05" });
  assert.deepEqual(["2027-01", "2027-02", "2027-03", "2027-06"].map((m) => billsCalendar([water], [], m, today).events.map((e) => e.date).join()), ["", "", "2027-03-05", "2027-06-05"]);
  assert.equal(stale(water, "2027-03-01"), false);
  // A bill on the 31st, seen on Jan 31 and now due Feb 28: back on the 31st in March.
  const rent = s({ name: "Rent", amount: 1500, last_date: "2027-01-31", next_date: "2027-02-28" });
  assert.deepEqual(["2027-02", "2027-03", "2027-04"].map((m) => billsCalendar([rent], [], m, "2027-02-01").events[0].date), ["2027-02-28", "2027-03-31", "2027-04-30"]);
  // One really due on the 28th stays on the 28th.
  assert.equal(billsCalendar([s({ name: "Gym28", last_date: "2027-01-28", next_date: "2027-02-28" })], [], "2027-03", "2027-02-01").events[0].date, "2027-03-28");
  // Due yesterday, not in the bank yet: still owed (left and Still to come agree). In the bank (pending or posted): paid.
  const phone = s({ name: "Phone", amount: 50, last_date: "2026-11-13", next_date: "2026-12-13" });
  const owed = billsCalendar([phone], [], "2026-12", today).events;
  assert.equal(owed[0].owing, true);
  assert.equal(leftThisMonth({ cash: 1000, events: owed, today }).bills, 50);
  assert.equal(cashForecast({ cash: 1000, events: owed, today }).bills, 50, "the forecast takes it out tomorrow");
  const seenIt = billsCalendar([phone], [], "2026-12", today, [], [{ date: "2026-12-14", amount: 50, type: "depository" }]).events;
  assert.equal(seenIt[0].owing, undefined);
  assert.equal(leftThisMonth({ cash: 1000, events: seenIt, today }).bills, 0);
  assert.equal(billsCalendar([{ ...phone, last_date: "2026-12-13", next_date: "2027-01-13" }], [], "2026-12", today).events[0].owing, undefined);
  // Same size, same schedule, out and in: a transfer between two of your accounts drops out; rent out and a roommate's
  // share in on one checking account are both real.
  const toSavings = s({ name: "To savings", amount: 400, account_id: "chk", category: "TRANSFER_OUT" });
  const intoSavings = s({ name: "From checking", amount: 400, is_income: true, account_id: "sav", category: "TRANSFER_IN" });
  assert.equal(billsCalendar([toSavings, intoSavings], [], "2026-12", today).events.length, 0, "a real pair");
  const rentOut = s({ name: "Rent", amount: 1200, account_id: "chk", category: "RENT_AND_UTILITIES" });
  const shareIn = s({ name: "Roommate", amount: 1200, is_income: true, account_id: "chk", category: "INCOME" });
  assert.deepEqual(billsCalendar([rentOut, shareIn], [], "2026-12", today).events.map((e) => e.name).sort(), ["Rent", "Roommate"], "one account: not a transfer");
  assert.equal(billsCalendar([{ ...toSavings, account_id: null }, { ...intoSavings, account_id: null }], [], "2026-12", today).events.length, 0, "accounts unknown, both transfers: a pair");
  assert.equal(billsCalendar([{ ...rentOut, account_id: null }, { ...shareIn, account_id: null }], [], "2026-12", today).events.length, 2, "accounts unknown, not transfers: both stay");
  // Due on the 1st, paid on its day but dated Nov 30 (the day it was authorized; sync keeps that day): seen, not owed.
  // The calendar's bank rows start 3 days before the 1st so it's in reach; a planned item still reads this month only.
  assert.equal(seenFrom("2026-12"), "2026-11-28");
  const first = s({ name: "Insurance", amount: 80, last_date: "2026-11-01", next_date: "2026-12-01" });
  assert.equal(billsCalendar([first], [], "2026-12", "2026-12-02", [], [{ date: "2026-11-30", amount: 80, type: "credit" }]).events[0].owing, undefined);
  assert.equal(billsCalendar([first], [], "2026-12", "2026-12-02").events[0].owing, true, "not in the bank at all: still owed");
  const firstPlan: CalPlanned = { id: "fp", name: "Room share", amount: 80, income: false, day: 2, active: true };
  assert.equal(billsCalendar([], [], "2026-12", "2026-12-02", [firstPlan], [{ date: "2026-11-30", amount: 80, type: "depository" }]).events[0].done, undefined, "planned: this month's money only");
  // Due today and not in yet: counted (it used to be assumed paid). Due three weeks ago: shown, not counted.
  assert.equal(leftThisMonth({ cash: 1000, events: billsCalendar([{ ...phone, next_date: "2026-12-14" }], [], "2026-12", today).events, today }).bills, 50);
  assert.equal(leftThisMonth({ cash: 1000, events: billsCalendar([s({ name: "Old", amount: 9, last_date: "2026-11-07", next_date: "2026-12-07", vouched: true })], [], "2026-12", "2026-12-28").events, today: "2026-12-28" }).bills, 0);
  // A planned item hides only the bank's copy of itself: a $60 gym on the 18th isn't "Mom's phone" on the 22nd... 
  const gym = s({ name: "Ironhaus Gym", amount: 60, last_date: "2026-12-08", next_date: "2027-01-08" });
  const phonePlan: CalPlanned = { id: "pp", name: "Mom's phone", amount: 60, income: false, day: 22, active: true };
  assert.equal(leftThisMonth({ cash: 1000, events: billsCalendar([gym], [], "2027-01", "2027-01-01", [phonePlan]).events, today: "2027-01-01" }).bills, 120);
  // ...but a $300 Zelle on the 1st is your "Room share" planned for the 2nd, and one with the plan's name is it too.
  const zelle = s({ name: "Zelle To J Smith", amount: 300, last_date: "2026-12-01", next_date: "2027-01-01" });
  const share: CalPlanned = { id: "rs", name: "Room share", amount: 300, income: false, day: 2, active: true };
  assert.equal(billsCalendar([zelle], [], "2027-01", "2027-01-01", [share]).events.length, 1);
  assert.equal(billsCalendar([s({ name: "Verizon Phone", amount: 60, last_date: "2026-12-08", next_date: "2027-01-08" })], [], "2027-01", "2027-01-01", [{ ...phonePlan, name: "Phone bill" }]).events.length, 1);
}
{
  // Everyday pace: a bill whose transactions a rule renamed still counts as the bill, by the bank's own text.
  const spent = [...Array(8)].map((_, i) => ({ name: "Groceries", amount: 15 * 7, date: i }))
    .map((x) => ({ name: x.name, amount: x.amount }))
    .concat([{ name: "Rent", names: ["Zelle To J Smith"], amount: 1500 } as never, { name: "Rent", names: [null, "Zelle To J Smith"], amount: 1500 } as never]);
  assert.equal(everydayPace(spent, [{ name: "Zelle To J Smith", amount: 1500 }], 56), 15);
}
{
  // A loan whose next date never got copied over (a backup from before 0.4.4 restored into a newer Bagman) still starts
  // where Affirm says: the first payment was made early, so January's isn't owed and February's is.
  const row = { id: "pl", name: "Affirm", custom_name: "Affirm: Spa", payment: 50, pay_day: 1, pay_match: null, owed: 400, review: "yes" as const };
  const plan = { paid: 200, status: "open", next_due: "2027-02-01", schedule: [...Array(12)].map((_, i) => ({ date: `${shiftMonth("2027-01", i)}-01`, amount: 50 })) };
  const l = calLoan(row, [plan]);
  assert.equal(l.next, "2027-02-01");
  assert.equal(billsCalendar([], [l], "2027-01", "2026-12-14").events.length, 0, "January's payment was made early");
  assert.deepEqual(billsCalendar([], [l], "2027-02", "2026-12-14").events.map((e) => `${e.date} ${e.amount}`), ["2027-02-01 50"]);
  // Without the fallback (what 0.4.4 read from a restored backup) January shows: the counter-example this guards.
  assert.equal(billsCalendar([], [{ ...l, next: null }], "2027-01", "2026-12-14").events.length, 1);
  // A date you set wins; a payment you set by hand drops Affirm's schedule; a closed plan's schedule is ignored.
  assert.equal(calLoan({ ...row, pay_next: "2027-03-01" }, [plan]).next, "2027-03-01");
  assert.equal(calLoan({ ...row, pay_by_hand: true }, [plan]).schedule, undefined);
  assert.equal(calLoan(row, [{ ...plan, status: "paid_off" }]).schedule, undefined);
  assert.equal(calLoan(row, [{ ...plan, status: "paid_off" }]).next, null);
}
console.log("bills-calendar ok");

// A new debt's first payment (0.4.9): the next due day on or after today; the 31st falls on a short month's last day.
assert.equal(nextDueOn(15, "2026-12-17"), "2027-01-15");
assert.equal(nextDueOn(17, "2026-12-17"), "2026-12-17");
assert.equal(nextDueOn(20, "2026-12-17"), "2026-12-20");
assert.equal(nextDueOn(31, "2027-01-31"), "2027-01-31");
assert.equal(nextDueOn(31, "2027-02-10"), "2027-02-28");
assert.equal(nextDueOn(30, "2027-02-28"), "2027-02-28");
assert.equal(nextDueOn(5, "2027-12-20"), "2028-01-05");
// Added on the 17th with day 15: nothing on the 15th this month, six payments from January.
{
  const l: CalLoan = { id: "d1", name: "Sample friend", payment: 50, pay_day: 15, pay_match: "Sample friend", owed: 300, next: nextDueOn(15, "2026-12-17"), started: false };
  const months = Array.from({ length: 9 }, (_, i) => shiftMonth("2026-12", i));
  const shown = months.filter((m) => billsCalendar([], [l], m, "2026-12-17").events.some((e) => e.name.includes("Sample friend")));
  assert.deepEqual(shown, ["2027-01", "2027-02", "2027-03", "2027-04", "2027-05", "2027-06"]);
}
