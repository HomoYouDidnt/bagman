// 0.5.4: a big bill the bank couldn't put a schedule on (Plaid's "UNKNOWN") vanished from the calendar, and the 60-day
// forecast counted every one of its charges in the last 8 weeks as everyday spending: three insurance payments in 56
// days became about $29 a day, three payments' worth over 60 days instead of two. Made-up data throughout.
// Run: node src/lib/irregular-bills.test.ts
import assert from "node:assert/strict";
import { readRhythm } from "./recurring-find.ts";
import { billsCalendar, dedupeOnce, type CalChange, type CalEvent, type CalPlanned, type CalStream } from "./bills-calendar.ts";
import { cashForecast, everydayPace, perMonth } from "./cash-forecast.ts";
import { leftThisMonth } from "./left-this-month.ts";

const today = "2026-12-30";
const c = (date: string, amount: number) => ({ date, amount });
const s = (o: Partial<CalStream>): CalStream => ({ id: o.name ?? "x", name: "X", frequency: "MONTHLY", amount: 10, last_date: "2026-12-20", next_date: null,
  is_income: false, active: true, status: "MATURE", category: "GENERAL_SERVICES", account_type: "depository", review: "yes", ...o });

// 1. Monthly in fact, wandering in day, once late and paid twice in a month: monthly, the recent amount, next from the latest.
const wander = [c("2026-01-26", 301.1), c("2026-03-02", 288.4), c("2026-07-30", 310), c("2026-08-17", 296.2), c("2026-09-25", 95.5),
  c("2026-10-29", 15), c("2026-11-06", 471.35), c("2026-11-21", 466.35), c("2026-12-26", 471.35)];
assert.deepEqual(readRhythm(wander, today), { frequency: "MONTHLY", next: "2027-01-26", amount: 471.35 });
// The bank's average of the same charges is far lower (part payments): the middle of the last three is what's due now.
const avg = wander.reduce((t, x) => t + x.amount, 0) / wander.length;
assert.ok(avg < 320, "the bank's average drags in the $15 and $95.50 part payments");
// Order doesn't matter; two charges on one day count once.
assert.deepEqual(readRhythm([...wander].reverse(), today), readRhythm(wander, today));
// 2. Counter-example: a truly irregular small charge (a parking app) settles no rhythm and stays everyday spending.
assert.equal(readRhythm([c("2026-06-02", 6), c("2026-06-05", 4), c("2026-08-19", 7), c("2026-09-01", 6), c("2026-11-28", 5)], today), null);
// ... and a gap of a month missing in the last four (Oct) isn't monthly either.
assert.equal(readRhythm([c("2026-08-03", 50), c("2026-09-04", 50), c("2026-11-02", 50), c("2026-12-03", 50)], today), null);
// ... nor three in one month (a store visited, not a bill).
assert.equal(readRhythm([c("2026-09-03", 50), c("2026-10-04", 50), c("2026-11-02", 50), c("2026-11-12", 50), c("2026-11-20", 50), c("2026-12-03", 50)], today), null);
// Too few to say.
assert.equal(readRhythm([c("2026-11-04", 80), c("2026-12-04", 80)], today), null);
// Every two weeks by its gaps, when the months don't settle it (no month has one: they have two or three).
assert.equal(readRhythm([c("2026-10-02", 40), c("2026-10-16", 40), c("2026-10-30", 40), c("2026-11-13", 40), c("2026-11-27", 40), c("2026-12-11", 40), c("2026-12-25", 40)], today)?.frequency, "BIWEEKLY");
// A next date already reached rolls on: the latest charge Nov 27, read on Dec 30, is next due Jan 27.
assert.equal(readRhythm([c("2026-09-27", 90), c("2026-10-27", 90), c("2026-11-27", 90)], today)?.next, "2027-01-27");

// 3. On the calendar: the same stream as the database hands it over (home_frequency from Bagman's reading, home_guessed).
const ins = s({ id: "ins", name: "SAMPLE INSURANCE PAYMENT", frequency: "MONTHLY", next_date: "2027-01-27", last_date: "2026-12-27", amount: 471.35, guessed: true });
const jan = billsCalendar([ins], [], "2027-01", today);
assert.deepEqual(jan.events.map((e) => [e.date, e.amount, e.about]), [["2027-01-27", 471.35, true]], "on its estimated day, marked as an estimate");
assert.deepEqual(jan.bills, [{ name: "SAMPLE INSURANCE PAYMENT", amount: 471.35 }]);
assert.deepEqual(jan.noSchedule, []);
// Before 0.5.4 (no reading): UNKNOWN, no next date. Dropped from the calendar, so its charges went to everyday spending.
const before = s({ id: "ins", name: "SAMPLE INSURANCE PAYMENT", frequency: "UNKNOWN", last_date: "2026-12-27", amount: 288.6 });
const old = billsCalendar([before], [], "2027-01", today);
assert.equal(old.events.length, 0);
assert.deepEqual(old.noSchedule, [{ id: "ins", name: "SAMPLE INSURANCE PAYMENT", amount: 288.6, last: "2026-12-27" }], "listed for you to set its schedule");
assert.deepEqual(old.bills, [], "and not a bill, so its charges stay in everyday spending rather than vanishing from both");
// A stream with no schedule that last charged long ago isn't nagged about.
assert.deepEqual(billsCalendar([s({ frequency: "UNKNOWN", last_date: "2026-03-01" })], [], "2027-01", today).noSchedule, []);

// 4. The forecast over 60 days: the bill twice (Jan 27, Feb 27), its three past charges out of the everyday pace.
const spent = [
  ...[c("2026-11-06", 471.35), c("2026-11-21", 466.35), c("2026-12-26", 471.35)].map((x) => ({ name: "SAMPLE INSURANCE PAYMENT", amount: x.amount })),
  { name: "Grocer", amount: 560 }, { name: "Shop", names: ["Shop"], amount: 11.99 }, { name: "Shop", amount: 42 }, { name: "Shop", amount: 64.99 },
];
const shopSub = { name: "Shop", amount: 11.99 };
const events = (m: string) => billsCalendar([ins, s({ id: "sub", name: "Shop", amount: 11.99, next_date: "2027-01-11", last_date: "2026-12-11" })], [], m, today);
const all = ["2026-12", "2027-01", "2027-02", "2027-03"].flatMap((m) => events(m).events);
const pace = everydayPace(spent, [...all.filter((e) => e.kind !== "income"), ...events("2026-12").bills], 56);
assert.equal(pace, Math.round(((560 + 42 + 64.99) / 56) * 100) / 100, "the insurance and the $11.99 subscription leave the pace; the $42 and $64.99 one-offs at the same shop stay");
const f = cashForecast({ cash: 3000, events: all, today, perDay: pace, days: 60 });
assert.equal(f.bills, Math.round((471.35 * 2 + 11.99 * 2) * 100) / 100);
// Before: the pace carried all three insurance charges (about three payments over 60 days) and none were on the calendar.
const oldPace = everydayPace(spent, [shopSub], 56);
assert.ok(oldPace * 60 - pace * 60 > 471.35 * 2.5, "the old pace held about three payments' worth of insurance");

// 5. Paid from a card: it reaches checking through the card's payment, already on the calendar, so the checking
// forecast doesn't count it again. Left this month still counts it (a card charge this month is money spent).
const onCard = s({ id: "ic", name: "Card Insurance", frequency: "MONTHLY", next_date: "2027-01-15", last_date: "2026-12-15", amount: 200, account_type: "credit", guessed: true });
const cardMonth = billsCalendar([onCard], [], "2027-01", today);
assert.equal(cardMonth.events[0].onCard, true);
assert.equal(cashForecast({ cash: 1000, events: cardMonth.events, today, days: 60 }).bills, 0);
assert.equal(leftThisMonth({ cash: 1000, events: cardMonth.events, today: "2027-01-02" }).bills, 200);

// 6. Your one-time item for the same payment, under your own name: yours stays, the bank's copy of that payment goes.
const mine: CalChange = { id: "o1", item: "once", op: "add", on_date: null, to_date: "2027-01-26", name: "Car insurance", amount: 471.35, income: false };
const withMine = billsCalendar([ins], [], "2027-01", today, [], [], [mine]);
assert.deepEqual(withMine.events.map((e) => [e.name, e.date]), [["Car insurance", "2027-01-26"]], "counted once, on your day");
// A one-time item for something else from the same bank (a word in common, another size) takes neither its bills.
const card = s({ id: "cc", name: "SAMPLE CARD PAYMENT", amount: 250, next_date: "2027-01-24", last_date: "2026-12-24", category: "CREDIT_CARD_PAYMENT" });
const sameBank: CalChange = { ...mine, name: "SAMPLE roadside fee", amount: 30, to_date: "2027-01-25" };
assert.equal(billsCalendar([ins, card], [], "2027-01", today, [], [], [sameBank]).events.length, 3);
// Each of yours stands for one payment: two one-time items take two, not more.
const list: CalEvent[] = [
  { key: "a", item: "s:x", date: "2027-01-10", name: "Bill", amount: 100, kind: "bill" },
  { key: "b", item: "s:x", date: "2027-01-12", name: "Bill", amount: 100, kind: "bill" },
  { key: "c", item: "once", date: "2027-01-11", name: "My bill", amount: 100, kind: "bill", once: true },
];
dedupeOnce(list);
assert.equal(list.length, 2);
// Money you planned to come in toward it (family chipping in) is income: never taken for the bill.
const chip: CalPlanned = { id: "p1", name: "Family, car insurance", amount: 200, income: true, day: 26, active: true };
const withChip = billsCalendar([ins], [], "2027-01", today, [chip]);
assert.deepEqual(withChip.events.map((e) => e.kind).sort(), ["bill", "income"]);
// A skip you made on its old predicted day holds on the nearest payment, as before.
const skip: CalChange = { id: "k1", item: "s:ins", op: "skip", on_date: "2027-01-22", to_date: null, name: null, amount: null, income: false };
assert.equal(billsCalendar([ins], [], "2027-01", today, [], [], [skip]).events[0].skipped, true);

// 7. The totals say what they cover: 60 days, with a month's worth beside each.
assert.equal(perMonth(6000, 60), 3044);
assert.equal(perMonth(0, 60), 0);
assert.equal(f.span, 60);

console.log("irregular-bills ok");
