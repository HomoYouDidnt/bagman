// Charges and pay that repeat, found from your own transactions: works for imported statements, bank feeds and hand-added
// accounts, which Plaid's recurring detection never sees, and catches what Plaid misses. Pure, no "@/" imports:
// `node src/lib/recurring-find.test.ts` runs it.
import { DAYS } from "./freq.ts";

export type FindRow = { name: string; date: string; amount: number; category: string | null }; // amount > 0 = money out
export type Found = {
  key: string; // direction + cleaned name: one stream per merchant and direction
  merchant: string;
  frequency: "WEEKLY" | "BIWEEKLY" | "SEMI_MONTHLY" | "MONTHLY" | "QUARTERLY" | "ANNUALLY";
  average: number;
  last_amount: number;
  last_date: string;
  next_date: string;
  is_income: boolean;
  status: "MATURE" | "EARLY_DETECTION" | "TOMBSTONED";
  category: string | null;
};

const EVERY = [
  { frequency: "WEEKLY", days: DAYS.WEEKLY, slack: 2 },
  { frequency: "BIWEEKLY", days: DAYS.BIWEEKLY, slack: 3 },
  { frequency: "MONTHLY", days: DAYS.MONTHLY, slack: 4 },
  { frequency: "QUARTERLY", days: DAYS.QUARTERLY, slack: 10 },
  { frequency: "ANNUALLY", days: DAYS.ANNUALLY, slack: 15 },
] as const;
// Everyday spending repeats without being a bill (the same grocery store each Saturday). Those count only when the
// amount is the same every time, like a subscription billed through a store.
const EVERYDAY = new Set(["FOOD_AND_DRINK", "GROCERIES", "GENERAL_MERCHANDISE", "TRANSPORTATION", "TRAVEL", "PERSONAL_CARE"]);
const SKIP = new Set(["TRANSFER_IN", "TRANSFER_OUT"]);

const mid = (ns: number[]) => { const s = [...ns].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const day = (d: string) => Date.parse(`${d}T00:00:00Z`) / 864e5;
const ymd = (n: number) => new Date(Math.round(n) * 864e5).toISOString().slice(0, 10);
/** "SPOTIFY USA #1234 NY" and "Spotify" become the same merchant. */
export const cleanName = (s: string) => s.toLowerCase().replace(/[#*]\s*\w*\d\w*/g, " ").replace(/\d{3,}/g, " ").replace(/[^a-z&' ]+/g, " ").replace(/\s+/g, " ").trim();

// A stream whose last charge is more than one and a half of its own gaps ago has stopped. Banks keep old copies of a
// stream when its amount drifts (interest that shrinks each month, a price change), and their predicted next date
// would roll forward for ever; a stopped one is retired instead, and comes back if the charges start again.
/** The value most of these carry, ignoring blanks; ties go to the later one (the newest charge). Null when all are blank. */
export function mostCommon<T>(xs: (T | null | undefined)[]): T | null {
  const n = new Map<T, number>();
  let best: T | null = null;
  for (const x of xs) if (x != null) { n.set(x, (n.get(x) ?? 0) + 1); if (best === null || n.get(x)! >= n.get(best)!) best = x; }
  return best;
}
/** vouched: you set its schedule or next date yourself, so it hasn't stopped whatever the bank last saw. */
export const isStale = (lastDate: string | null, frequency: string, today: string, vouched = false) =>
  !vouched && !!lastDate && !!DAYS[frequency] && day(today) - day(lastDate) > DAYS[frequency] * 1.5;

const MONTHS: Record<string, number> = { MONTHLY: 1, QUARTERLY: 3, ANNUALLY: 12 };
const dim = (y: number, m0: number) => new Date(Date.UTC(y, m0 + 1, 0)).getUTCDate(); // days in month m0 (0-based, may overflow)
const onDay = (y: number, m0: number, d: number) => { const t = new Date(Date.UTC(y, m0, 1)); return ymd(day(t.toISOString().slice(0, 10)) + Math.min(d, dim(t.getUTCFullYear(), t.getUTCMonth())) - 1); };
/** Next date on or after today on this rhythm, after `last`. Month-based ones keep their day of the month: the 31st
 *  becomes the 30th in a short month and goes back to the 31st after. `before`, the charge before `last` (or any date
 *  on the same rhythm), says which day that is when `last` was squeezed to a month's end (Feb 28 after Jan 31).
 *  Twice a month: the same two days each month (the 1st and 16th), the calendar's rule, so it never drifts. */
export function nextAfter(last: string, frequency: Found["frequency"], today: string, before?: string | null) {
  const [y, m, d0] = last.split("-").map(Number);
  const b = before ? Number(before.slice(8, 10)) : 0;
  const d = d0 === dim(y, m - 1) && b > d0 ? b : d0;
  if (frequency === "SEMI_MONTHLY") return onDays(last, [d, d > 15 ? d - 15 : d + 15], today);
  const months = MONTHS[frequency];
  for (let i = 1; ; i++) {
    const next = months ? onDay(y, m - 1 + i * months, d) : ymd(day(last) + i * (frequency === "WEEKLY" ? 7 : 14));
    if (next >= today) return next;
  }
}

// The first of these days of the month after `last` and on or after today (31: the month's last day).
function onDays(last: string, days: number[], today: string) {
  const [y, m] = last.split("-").map(Number);
  const sorted = [...days].sort((p, q) => p - q);
  for (let i = 0; ; i++) for (const x of sorted) { const next = onDay(y, m - 1 + i, x); if (next > last && next >= today) return next; }
}

// Twice a month (paid the 1st and 16th) looks like every two weeks by its gaps, but its gaps run 13 to 17 days,
// averaging over 15, and it lands on the same two days of every month; every two weeks is 14 days on the dot and
// drifts through the month. Read as every two weeks, it gains two extra charges a year.
// Returns its two days (the usual day of each group: a payday moved off a weekend doesn't move the next one), or null.
function twiceAMonth(dates: string[], gaps: number[]): number[] | null {
  if (gaps.length < 4) return null;
  const mean = gaps.reduce((t, g) => t + g, 0) / gaps.length;
  if (mean < 14.6 || mean > 16) return null;
  // Month ends count as one day (the 28th to the 31st), then the days must fall in two tight groups.
  const doms = dates.map((x) => { const [yy, mm, dd] = x.split("-").map(Number); return dd >= dim(yy, mm - 1) - 1 ? 31 : dd; }).sort((p, q) => p - q);
  for (let k = 1; k < doms.length; k++) {
    const a = doms.slice(0, k), z = doms.slice(k);
    if (a[a.length - 1] - a[0] <= 4 && z[z.length - 1] - z[0] <= 4 && z[0] - a[a.length - 1] >= 8) return [mostCommon(a)!, mostCommon(z)!];
  }
  return null;
}

export function findRecurring(rows: FindRow[], today: string): Found[] {
  const groups = new Map<string, FindRow[]>();
  for (const r of rows) {
    if (!r.amount || (r.category && SKIP.has(r.category))) continue;
    const name = cleanName(r.name);
    if (!name) continue;
    const key = `${r.amount < 0 ? "in" : "out"}:${name}`;
    groups.set(key, [...(groups.get(key) ?? []), r]);
  }
  const out: Found[] = [];
  for (const [key, rs] of groups) {
    const sorted = [...rs].sort((a, b) => a.date.localeCompare(b.date));
    // Two charges on one day count once (a split payment), so the gaps stay true.
    const dates = [...new Set(sorted.map((r) => r.date))];
    if (dates.length < 2) continue;
    const gaps = dates.slice(1).map((d, i) => day(d) - day(dates[i]));
    const gap = mid(gaps);
    const semi = twiceAMonth(dates, gaps);
    const every = semi ? { frequency: "SEMI_MONTHLY" as const, days: 15.2, slack: 3 } : EVERY.find((e) => Math.abs(gap - e.days) <= e.slack);
    if (!every) continue;
    // Enough of a pattern: 3 for weekly to quarterly, 2 for yearly. Most gaps on the rhythm, not just the middle one.
    if (dates.length < (every.frequency === "ANNUALLY" ? 2 : 3)) continue;
    if (gaps.filter((g) => Math.abs(g - every.days) <= every.slack).length < Math.ceil(gaps.length * 0.7)) continue;
    const amounts = sorted.map((r) => Math.abs(r.amount));
    const typical = mid(amounts);
    const near = (pct: number) => amounts.filter((a) => Math.abs(a - typical) <= typical * pct).length >= Math.ceil(amounts.length * 0.8);
    // The category most of its charges are filed under.
    const counts = new Map<string | null, number>();
    for (const r of sorted) counts.set(r.category, (counts.get(r.category) ?? 0) + 1);
    const category = [...counts].sort((a, b) => b[1] - a[1])[0][0];
    // A bill can vary (electricity); everyday spending has to be the same amount to count.
    if (!(category && EVERYDAY.has(category) ? near(0.03) : near(0.4))) continue;
    const last = sorted[sorted.length - 1];
    const overdue = day(today) - day(last.date);
    const status = overdue > every.days * 2 + every.slack ? "TOMBSTONED" : dates.length >= 3 ? "MATURE" : "EARLY_DETECTION";
    out.push({
      key,
      merchant: last.name.trim(),
      frequency: every.frequency,
      average: Math.round((amounts.reduce((s, a) => s + a, 0) / amounts.length) * 100) / 100,
      last_amount: Math.abs(last.amount),
      last_date: last.date,
      next_date: semi ? onDays(last.date, semi, today) : nextAfter(last.date, every.frequency, today, dates.length > 1 ? dates[dates.length - 2] : null),
      is_income: last.amount < 0,
      status,
      category,
    });
  }
  return out.sort((a, b) => a.next_date.localeCompare(b.next_date));
}

/** A bill the bank found but couldn't put a schedule on (Plaid's "UNKNOWN"), read from its own charges: car insurance
 *  that comes out once a month but on the 6th one month and the 26th the next, or twice in a month when one was late.
 *  Monthly when every one of the last four months up to its latest charge has a charge in it and none has more than
 *  two (a late one and the next on time); otherwise the usual rhythms, by most of its last gaps. The amount is the
 *  middle of its last three charges (a bank's average drags in old prices and part payments); the next date steps on
 *  from the latest charge, so its day of the month is an estimate. Null when the charges don't settle a rhythm: a
 *  truly irregular charge stays out of the calendar and in everyday spending, where it was. */
export function readRhythm(charges: { date: string; amount: number }[], today: string): { frequency: Found["frequency"]; next: string; amount: number } | null {
  const sorted = charges.filter((c) => /^\d{4}-\d{2}-\d{2}$/.test(c.date) && Math.abs(c.amount) > 0 && c.date <= today).sort((a, b) => a.date.localeCompare(b.date));
  if (sorted.length < 3) return null;
  const last = sorted[sorted.length - 1];
  const amount = Math.round(mid(sorted.slice(-3).map((c) => Math.abs(c.amount))) * 100) / 100;
  const dates = [...new Set(sorted.map((c) => c.date))];
  const before = dates.length > 1 ? dates[dates.length - 2] : null;
  const month = (d: string, back: number) => { const [y, m] = d.split("-").map(Number); const t = new Date(Date.UTC(y, m - 1 - back, 1)); return t.toISOString().slice(0, 7); };
  const counts = [0, 1, 2, 3].map((k) => dates.filter((d) => d.startsWith(month(last.date, k))).length);
  if (counts.every((n) => n >= 1 && n <= 2)) return { frequency: "MONTHLY", next: nextAfter(last.date, "MONTHLY", today, before), amount };
  const gaps = dates.slice(1).map((d, i) => day(d) - day(dates[i])).slice(-8);
  if (gaps.length < 2) return null;
  const every = EVERY.find((e) => Math.abs(mid(gaps) - e.days) <= e.slack);
  if (!every || gaps.filter((g) => Math.abs(g - every.days) <= every.slack).length < Math.ceil(gaps.length * 0.7)) return null;
  return { frequency: every.frequency, next: nextAfter(last.date, every.frequency, today, before), amount };
}
