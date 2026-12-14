// The next 60 days of checking, day by day: what's there now, less bills, loan and card payments on the calendar,
// plus pay and planned money coming in, less everyday spending at its recent pace. Finds the lowest day and the first
// day it would run short. Card spending reaches checking through the card payments on the calendar, so only spending
// straight from checking goes into the everyday pace. Pure: `node src/lib/cash-forecast.test.ts` runs it.
// Dates are "YYYY-MM-DD" in the user's own calendar.
import type { CalEvent } from "./bills-calendar.ts";

export type ForecastDay = { date: string; balance: number; out: number; in: number; events: CalEvent[] };
export type Forecast = {
  start: number; days: ForecastDay[]; end: number;
  low: { date: string; balance: number }; // the lowest balance and the first day it's reached
  short: { date: string; balance: number } | null; // the first day below zero
  bills: number; income: number; everyday: number; // totals over the whole window
  perDay: number; // the everyday pace used
};

const round = (n: number) => Math.round(n * 100) / 100;
const addDays = (s: string, n: number) => new Date(Date.parse(`${s}T00:00:00Z`) + n * 864e5).toISOString().slice(0, 10);

/** Everyday spending a day from checking: recent spending less anything that's on the calendar, over the days looked at.
 *  A transaction is a bill's when any of its names is the bill's: the name you or a rule gave it, the merchant, or the
 *  bank's own text (a rule that renames "Zelle To J Smith" to "Rent" still leaves the bank's text to match on). */
export function everydayPace(spent: { name: string; names?: (string | null | undefined)[]; amount: number }[], billNames: string[], days: number): number {
  const bills = new Set(billNames.map((n) => n.toLowerCase().trim()));
  const isBill = (s: { name: string; names?: (string | null | undefined)[] }) => [s.name, ...(s.names ?? [])].some((n) => !!n && bills.has(n.toLowerCase().trim()));
  const total = spent.filter((s) => s.amount > 0 && !isBill(s)).reduce((t, s) => t + s.amount, 0);
  return days > 0 ? round(total / days) : 0;
}

// As in Left this month: a payment counts until the bank has it (stillOwed). done: already moved, skipped or marked paid.
export function cashForecast(o: { cash: number; events: CalEvent[]; today: string; perDay?: number; days?: number }): Forecast {
  const span = o.days ?? 60;
  const perDay = Math.max(0, o.perDay ?? 0);
  const last = addDays(o.today, span);
  const byDay = new Map<string, CalEvent[]>();
  // A payment already due and not seen in the bank yet (owing) is still to come out: it lands tomorrow.
  for (const e of o.events) {
    if (e.done || e.date > last || (e.date <= o.today && !e.owing)) continue;
    const date = e.date > o.today ? e.date : addDays(o.today, 1);
    byDay.set(date, [...(byDay.get(date) ?? []), e]);
  }
  let bal = o.cash, bills = 0, income = 0;
  const days: ForecastDay[] = [];
  for (let i = 1; i <= span; i++) {
    const date = addDays(o.today, i);
    const ev = byDay.get(date) ?? [];
    const out = ev.filter((e) => e.kind !== "income").reduce((t, e) => t + e.amount, 0);
    const inn = ev.filter((e) => e.kind === "income").reduce((t, e) => t + e.amount, 0);
    bills += out;
    income += inn;
    bal = bal - out + inn - perDay;
    days.push({ date, balance: round(bal), out: round(out), in: round(inn), events: ev });
  }
  const low = days.reduce((m, d) => (d.balance < m.balance ? { date: d.date, balance: d.balance } : m), { date: o.today, balance: round(o.cash) });
  const neg = days.find((d) => d.balance < 0);
  return {
    start: round(o.cash), days, end: days.length ? days[days.length - 1].balance : round(o.cash), low,
    short: neg ? { date: neg.date, balance: neg.balance } : null,
    bills: round(bills), income: round(income), everyday: round(perDay * span), perDay,
  };
}
