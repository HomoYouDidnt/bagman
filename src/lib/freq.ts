// Every repeat schedule Bagman knows, in one place. A schedule missing here is missing everywhere at once, so a
// new one (QUARTERLY, 0.4.5) can't count as monthly on one page and vanish on another. No "@/" imports: lib tests
// run it directly. A test (recurring-reads.test.ts) fails if any other file keeps its own table.
export const FREQS = ["WEEKLY", "BIWEEKLY", "SEMI_MONTHLY", "MONTHLY", "QUARTERLY", "ANNUALLY"] as const;
export type Freq = (typeof FREQS)[number];
export const PER_YEAR: Record<string, number> = { WEEKLY: 52, BIWEEKLY: 26, SEMI_MONTHLY: 24, MONTHLY: 12, QUARTERLY: 4, ANNUALLY: 1 };
// Days between charges: weekly ones step by it; every schedule is judged stopped after half again this long
// with no charge (isStale in recurring-find.ts, used by the calendar and the Recurring page alike).
export const DAYS: Record<string, number> = Object.fromEntries(Object.entries(PER_YEAR).map(([k, n]) => [k, k.endsWith("WEEKLY") ? 7 * (52 / n) : 365 / n]));
export const PER_MONTH: Record<string, number> = Object.fromEntries(Object.entries(PER_YEAR).map(([k, n]) => [k, n / 12]));
// "Every 3 months" (a list or a pick), "every three months" (in a sentence), "every 3 months" after an amount ($30 a month).
export const LABEL: Record<string, string> = { WEEKLY: "Weekly", BIWEEKLY: "Every 2 weeks", SEMI_MONTHLY: "Twice a month", MONTHLY: "Monthly", QUARTERLY: "Every 3 months", ANNUALLY: "Yearly" };
export const EVERY: Record<string, string> = { WEEKLY: "every week", BIWEEKLY: "every two weeks", SEMI_MONTHLY: "twice a month", MONTHLY: "every month", QUARTERLY: "every three months", ANNUALLY: "every year" };
export const AFTER: Record<string, string> = { WEEKLY: "a week", BIWEEKLY: "every 2 weeks", SEMI_MONTHLY: "twice a month", MONTHLY: "a month", QUARTERLY: "every 3 months", ANNUALLY: "a year" };
