import assert from "node:assert/strict";
import { cashForecast, everydayPace } from "./cash-forecast.ts";
import type { CalEvent } from "./bills-calendar.ts";

const ev = (date: string, amount: number, kind: CalEvent["kind"] = "bill", extra: Partial<CalEvent> = {}): CalEvent => ({ key: `${date}-${amount}`, date, name: "x", amount, kind, ...extra });
const today = "2026-03-10";
const events = [
  ev("2026-03-10", 999), // today: already in the balance
  ev("2026-03-15", 1200), // rent
  ev("2026-03-20", 1500, "income"),
  ev("2026-03-25", 50, "bill", { done: true }), // moved early, already in the balance
  ev("2026-04-15", 1200),
  ev("2026-05-20", 80), // past the 60 days
];
const f = cashForecast({ cash: 1000, events, today, perDay: 10 });
assert.equal(f.days.length, 60);
assert.equal(f.days[0].date, "2026-03-11");
assert.equal(f.days[4].balance, 1000 - 50 - 1200); // Mar 15: five days of $10 and rent
assert.deepEqual(f.short, { date: "2026-03-15", balance: -250 });
assert.equal(f.bills, 2400);
assert.equal(f.income, 1500);
assert.equal(f.everyday, 600);
assert.equal(f.end, round(1000 - 2400 + 1500 - 600));
assert.deepEqual(f.low, { date: "2026-05-09", balance: f.end }, "the lowest point is the last day here, after April's rent and two months of spending");

const calm = cashForecast({ cash: 5000, events: [ev("2026-03-12", 100)], today });
assert.equal(calm.short, null);
assert.deepEqual(calm.low, { date: "2026-03-12", balance: 4900 });
assert.equal(calm.perDay, 0);

assert.equal(everydayPace([{ name: "Grocer", amount: 300 }, { name: "Netflix", amount: 15 }, { name: "Refund", amount: -20 }], [{ name: "netflix", amount: 15 }], 30), 10);
assert.equal(everydayPace([], [], 0), 0);
console.log("cash-forecast ok");
function round(n: number) { return Math.round(n * 100) / 100; }
