// "Saved so far": what you've kept back this month against your usual month of optional spending (the taper's
// baseline), and what that comes to over a year at this month's pace. Pure, no "@/" imports, so
// `node src/lib/saved-so-far.test.ts` runs it.
//
// Each rule below is a counter-example a simpler version got wrong:
// - The baseline is a whole month, so on day 3 it is compared with 3 days' worth of it, not all of it. Spending $40 by
//   day 3 of a $900 month is not $860 saved; it's over the pace.
// - Only money under the pace counts as saved. Over the pace is "over by", never negative savings.
// - A month that starts part way through (the taper switched on mid-month, or your bank history starting this month)
//   paces from that day, because the spending before it isn't counted.
// - Refunds can make the month's optional spending negative. Saved can't be more than the pace itself.
// - A year from a few days is noise (one quiet weekend is not a year), so it waits for a week of the month.
// - With no baseline yet (under 4 weeks of history) there's nothing to compare with: no number at all.

export type SavedSoFar =
  | { state: "learning" }
  | {
      state: "under" | "even" | "over";
      baseline: number; // your usual month of optional spending
      pace: number; // the share of it you'd usually have spent by today
      spent: number; // optional spending counted this month
      saved: number; // pace minus spent, when under; else 0
      over: number; // spent minus pace, when over; else 0
      days: number; // days counted so far, today included
      ofDays: number; // days the month's count covers
      year: number | null; // saved at this pace over 12 months; null until 7 days are counted, and when not under
    };

/** Spending within this much of the pace reads as on pace. */
export const EVEN = 1;
/** Days counted before a year is projected. */
export const YEAR_AFTER = 7;

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const r2 = (n: number) => Math.round(n * 100) / 100;
const daysIn = (month: string) => new Date(Date.UTC(+month.slice(0, 4), +month.slice(5, 7), 0)).getUTCDate();

/** baseline: the taper's usual month. spent: optional spending this month (the taper's, from its start day when that's
 * this month). start: the taper's start day. firstDate: your oldest transaction. */
export function savedSoFar(i: { baseline: number | null | undefined; spent: number; today: string; start?: string | null; firstDate?: string | null }): SavedSoFar {
  if (i.baseline == null || !(i.baseline > 0) || !DAY.test(i.today)) return { state: "learning" };
  const month = i.today.slice(0, 7), dim = daysIn(month), dayNo = Number(i.today.slice(8, 10));
  // The first day counted: the 1st, or a later start this month.
  const from = Math.max(1, ...[i.start, i.firstDate].filter((d): d is string => !!d && DAY.test(d) && d.startsWith(month) && d <= i.today).map((d) => Number(d.slice(8, 10))));
  const days = dayNo - from + 1, ofDays = dim - from + 1;
  const pace = r2(i.baseline * (days / dim));
  const spent = r2(i.spent);
  const gap = r2(pace - Math.max(0, spent));
  const state = Math.abs(gap) < EVEN ? "even" : gap > 0 ? "under" : "over";
  const saved = state === "under" ? Math.min(pace, gap) : 0;
  const over = state === "over" ? -gap : 0;
  const year = state === "under" && days >= YEAR_AFTER ? r2(Math.min(i.baseline * 12, (saved / days) * 365.25)) : null;
  return { state, baseline: r2(i.baseline), pace, spent, saved: r2(saved), over: r2(over), days, ofDays, year };
}

/** Whole dollars you can still put toward a fund from this month's saved so far: what's saved, less what you already
 * put toward funds from it this month, so pressing twice never counts the same money twice. */
export function toPutAside(s: SavedSoFar, already: number): number {
  if (s.state !== "under") return 0;
  return Math.max(0, Math.floor(s.saved - Math.max(0, already || 0) + 1e-9));
}
