// The bills calendar: every bill, subscription and loan payment due in a month, by day. Pure, so
// `node src/lib/bills-calendar.test.ts` runs it. Dates are "YYYY-MM-DD" strings in the user's own calendar.
export type CalStream = {
  id: string; name: string; frequency: string; amount: number; last_date: string | null; next_date: string | null;
  is_income: boolean; active: boolean; status: string | null; category: string | null; account_type: string | null;
  review?: "new" | "yes" | "no"; source?: "bagman" | "bank";
  ended_on?: string | null; // you said you cancelled it on this day: nothing from then on
  vouched?: boolean; // you set its schedule or next date: it hasn't stopped, whatever the bank last saw
};
export type CalLoan = { id: string; name: string; payment: number | null; pay_day: number | null; pay_match: string | null; owed: number; review?: "new" | "yes" | "no";
  next?: string | null; // the next payment still owed, when known (Affirm's emails, or typed): nothing before it
  started?: boolean; // a payment has been made already (Affirm counts them), so this month's past day may be one
};
export type CalPlanned = { id: string; name: string; amount: number; income: boolean; day: number; active: boolean };
// Money that already moved this month, bank convention (positive = out): how a hand-added item is seen as done early.
export type CalSeen = { date: string; amount: number };
export type CalEvent = { key: string; date: string; name: string; amount: number; kind: "bill" | "loan" | "income"; note?: string;
  card?: true; // a credit card payment: it pays last month's statement, so it counts as a bill
  planned?: true; // typed in by hand (Planned money), not found in the bank
  done?: true; // a hand-added item whose money already moved this month, early, or one you skipped or marked paid: shown, not counted
  item?: string; // what it belongs to, for your changes: "s:<id>" a repeating charge, "l:<id>" a loan, "p:<id>" planned money, "once"
  skipped?: true; paid?: true; // you skipped this one payment, or marked it paid
  movedFrom?: string; // you moved it here from this date
  once?: true; // a one-time item you added
  changeId?: string; // your change behind it, to undo
};
// Your change to one payment on the calendar (cal_changes), or a one-time item you added. Never written by a sync.
export type CalChange = {
  id: string; item: string; op: "skip" | "move" | "paid" | "hide" | "add"; on_date: string | null; to_date: string | null;
  name: string | null; amount: number | null; income: boolean;
};
// A repeat payment found but not on the calendar yet: the user adds it or says it isn't one.
export type CalPending = {
  kind: "stream" | "loan"; id: string; name: string; amount: number; frequency: string; next: string | null; income: boolean;
  from: "bagman" | "bank" | "affirm"; payments_left?: number;
};
export type CalMonth = { month: string; events: CalEvent[]; noDay: CalLoan[]; dropped: number; pending: CalPending[]; hidden: number };

const PERIOD: Record<string, number> = { WEEKLY: 7, BIWEEKLY: 14, SEMI_MONTHLY: 15, MONTHLY: 30, ANNUALLY: 365 };
// Money moving between your own accounts, or the other side of a payment, isn't a bill or income.
const NOT_INCOME = new Set(["TRANSFER_IN", "CREDIT_CARD_PAYMENT", "LOAN_PAYMENTS", "BANK_FEES"]);

const d = (s: string) => new Date(`${s}T00:00:00Z`);
const iso = (x: Date) => x.toISOString().slice(0, 10);
const addDays = (s: string, n: number) => iso(new Date(d(s).getTime() + n * 864e5));
const daysBetween = (a: string, b: string) => Math.round((d(b).getTime() - d(a).getTime()) / 864e5);
const lastDay = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate(); // m is 1-12
const onDay = (y: number, m: number, day: number) => `${y}-${String(m).padStart(2, "0")}-${String(Math.min(day, lastDay(y, m))).padStart(2, "0")}`;
export const shiftMonth = (month: string, n: number) => {
  const [y, m] = month.split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1 + n, 1));
  return iso(t).slice(0, 7);
};

// A stream not seen for half again its period has most likely stopped (Plaid keeps projecting a next date anyway).
export const stale = (s: CalStream, today: string) => {
  const p = PERIOD[s.frequency];
  if (!p) return true; // irregular: no date to put it on
  if (!s.last_date || s.vouched) return false;
  return daysBetween(s.last_date, today) > p * 1.5;
};

// Dates of a stream inside one month, none between its last charge and its next date: a charge whose next date is
// in February (yours, or the bank's) puts nothing in December or January.
function datesIn(s: CalStream, month: string): string[] {
  const next = s.next_date && (!s.last_date || s.next_date > s.last_date) ? s.next_date : null;
  return everyDate(s, month).filter((x) => !next || x >= next || (!!s.last_date && x <= s.last_date));
}
// Monthly and yearly keep their day of the month; weekly ones step from a known date.
function everyDate(s: CalStream, month: string): string[] {
  const anchor = s.next_date && (!s.last_date || s.next_date > s.last_date) ? s.next_date : s.last_date;
  if (!anchor) return [];
  const [y, m] = month.split("-").map(Number);
  const first = `${month}-01`, last = onDay(y, m, 31);
  const day = Number(anchor.slice(8, 10));
  if (s.frequency === "MONTHLY") return [onDay(y, m, day)];
  if (s.frequency === "ANNUALLY") return anchor.slice(5, 7) === month.slice(5, 7) ? [onDay(y, m, day)] : [];
  if (s.frequency === "SEMI_MONTHLY") {
    const other = day > 15 ? day - 15 : day + 15;
    return [...new Set([onDay(y, m, Math.min(day, other)), onDay(y, m, Math.max(day, other))])];
  }
  const step = PERIOD[s.frequency];
  let t = anchor;
  const back = Math.ceil(daysBetween(first, t) / step);
  if (back > 0) t = addDays(t, -back * step); else if (back < 0) t = addDays(t, Math.ceil(-daysBetween(t, first) / step) * step);
  while (t < first) t = addDays(t, step);
  const out: string[] = [];
  for (; t <= last; t = addDays(t, step)) out.push(t);
  return out;
}

// A hand-added loan's payments: on its due day each month until what's left is paid. This month's day already past
// counts as made (its matched bank payment has already lowered what's owed).
// A known next payment date that hasn't passed wins: payments start in its month, and this month's past day counts as
// made only for a plan that's already being paid whose next payment is next month (a plan that starts in February
// shows nothing in December or January).
function loanDates(l: CalLoan, month: string, today: string): { date: string; last: boolean }[] {
  if (!l.pay_day || !l.payment || l.payment < 1 || l.owed < 1) return [];
  const [ty, tm] = today.split("-").map(Number);
  const thisMonth = today.slice(0, 7);
  const thisDue = onDay(ty, tm, l.pay_day);
  let firstOwed = thisDue >= today ? thisMonth : shiftMonth(thisMonth, 1);
  let pastCounts = true;
  if (l.next && /^\d{4}-\d{2}-\d{2}$/.test(l.next) && l.next >= today) {
    firstOwed = l.next.slice(0, 7);
    pastCounts = !!l.started && firstOwed === shiftMonth(thisMonth, 1);
  }
  const left = Math.ceil(l.owed / l.payment - 0.01);
  const [y, m] = month.split("-").map(Number);
  const date = onDay(y, m, l.pay_day);
  if (month < firstOwed) return month === thisMonth && pastCounts && date < today ? [{ date, last: false }] : [];
  const n = (y - Number(firstOwed.slice(0, 4))) * 12 + m - Number(firstOwed.slice(5, 7)); // 0 = first one still owed
  return n < left ? [{ date, last: n === left - 1 }] : [];
}

const near = (a: number, b: number) => Math.abs(a - b) <= Math.max(1, b * 0.01);

const norm = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();
/** The day each cancelled thing ended, by name and direction. A bank can start a fresh stream for the same merchant,
 *  so a cancel covers every stream with that name, not just the row you marked. */
export function endedByName(streams: { name: string; is_income: boolean; ended_on?: string | null }[]) {
  const out = new Map<string, string>();
  for (const s of streams) {
    if (!s.ended_on) continue;
    const k = `${norm(s.name)}|${s.is_income}`;
    if (!out.has(k) || s.ended_on < out.get(k)!) out.set(k, s.ended_on);
  }
  return out;
}
export const endOf = (s: { name: string; is_income: boolean; ended_on?: string | null }, ended: Map<string, string>) =>
  s.ended_on ?? ended.get(`${norm(s.name)}|${s.is_income}`) ?? null;

export function billsCalendar(streams: CalStream[], loans: CalLoan[], month: string, today: string, plannedIn: CalPlanned[] = [], seen: CalSeen[] = [], changes: CalChange[] = []): CalMonth {
  const ended = endedByName(streams);
  const words = [...new Set(loans.map((l) => (l.pay_match ?? "").toLowerCase().trim()).filter(Boolean))];
  const planned = plannedIn.filter((p) => p.active && p.amount > 0 && p.day >= 1);
  // A bank stream the same size and direction as a hand-added monthly item is that item: the hand-added one, with
  // the day the user gave, is kept and the bank's copy left out, so it never counts twice.
  const live = streams.filter((s) => s.active && s.status !== "TOMBSTONED" && s.review !== "new");
  // A pair of same-sized money out and money in on the same schedule is a transfer between your own accounts.
  // Pending ones count as partners too, so a transfer pair waiting for review is still seen as one.
  const pool = streams.filter((s) => s.status !== "TOMBSTONED" && (s.review === "new" || s.active));
  const pair = (s: CalStream) => pool.some((o) => o.is_income !== s.is_income && o.frequency === s.frequency && Math.abs(o.amount - s.amount) <= Math.max(0.01, s.amount * 0.005));
  let dropped = 0;
  const events: CalEvent[] = [];
  const skipped = (s: CalStream) => {
    const name = s.name.toLowerCase();
    return stale(s, today) || pair(s)
      || (s.frequency === "MONTHLY" && planned.some((p) => p.income === s.is_income && near(s.amount, p.amount)))
      || (!s.is_income && words.some((w) => name.includes(w))) // the hand-added loan carries these payments
      || (!s.is_income && s.category === "BANK_FEES" && (s.account_type === "credit" || s.account_type === "loan")) // interest posted to a card
      || (s.is_income && (NOT_INCOME.has(s.category ?? "") || s.account_type === "credit" || s.account_type === "loan"));
  };
  for (const s of live) {
    if (skipped(s)) { dropped++; continue; }
    const end = endOf(s, ended);
    for (const date of datesIn(s, month).filter((x) => !end || x < end))
      events.push({ key: `${s.id}:${date}`, item: `s:${s.id}`, date, name: s.name, amount: s.amount, kind: s.is_income ? "income" : s.category === "LOAN_PAYMENTS" ? "loan" : "bill",
        ...(!s.is_income && s.category === "CREDIT_CARD_PAYMENT" ? { card: true as const } : {}) });
  }
  const shownLoans = loans.filter((l) => l.review !== "new" && l.review !== "no");
  for (const l of shownLoans)
    for (const { date, last } of loanDates(l, month, today))
      events.push({ key: `${l.id}:${date}`, item: `l:${l.id}`, date, name: l.name, amount: l.payment!, kind: "loan", note: last ? "last payment" : undefined });
  // Hand-added items, monthly on their day. In this month, one whose money already moved (a deposit or payment of
  // that size since ten days before its day) is marked done, each bank transaction used once.
  const [y, m] = month.split("-").map(Number);
  const used = new Set<number>();
  for (const p of planned) {
    const date = onDay(y, m, p.day);
    let done = false;
    if (month === today.slice(0, 7) && date > today) {
      const i = seen.findIndex((t, j) => !used.has(j) && (p.income ? t.amount < 0 : t.amount > 0) && near(Math.abs(t.amount), p.amount)
        && t.date >= addDays(date, -10) && t.date <= today);
      if (i >= 0) { used.add(i); done = true; }
    }
    events.push({ key: `p:${p.id}:${date}`, item: `p:${p.id}`, date, name: p.name, amount: p.amount, kind: p.income ? "income" : "bill", planned: true,
      ...(done ? { done: true as const, note: p.income ? "already in" : "already paid" } : {}) });
  }
  const { list, hidden } = applyChanges(events, changes, month);
  events.length = 0;
  events.push(...list);
  events.sort((a, b) => a.date.localeCompare(b.date) || (a.kind === "income" ? -1 : 0) - (b.kind === "income" ? -1 : 0) || b.amount - a.amount);
  const noDay = shownLoans.filter((l) => l.owed >= 1 && l.payment != null && l.payment >= 1 && !l.pay_day);
  // Found, waiting for the user: only what would land on the calendar if added (not a stopped charge, a transfer, or
  // a loan's own rows), so the list holds nothing to wave away.
  const pending: CalPending[] = [];
  for (const s of streams) {
    if (s.review !== "new" || s.status === "TOMBSTONED" || skipped(s) || endOf(s, ended)) continue;
    pending.push({ kind: "stream", id: s.id, name: s.name, amount: s.amount, frequency: s.frequency, next: nextDate((m) => datesIn(s, m), today),
      income: s.is_income, from: s.source ?? "bagman" });
  }
  for (const l of loans) {
    if (l.review !== "new" || !l.payment || l.payment < 1 || l.owed < 1) continue;
    pending.push({ kind: "loan", id: l.id, name: l.name, amount: l.payment, frequency: "MONTHLY", income: false, from: "affirm",
      next: l.pay_day ? nextDate((m) => loanDates(l, m, today).map((x) => x.date), today) : null, payments_left: Math.ceil(l.owed / l.payment - 0.01) });
  }
  pending.sort((a, b) => (a.next ?? "9").localeCompare(b.next ?? "9") || b.amount - a.amount);
  return { month, events, noDay, dropped, pending, hidden };
}

/** Your changes to single payments, over what Bagman worked out: a skipped or paid one stays in view but isn't
 *  counted, a hidden one goes, a moved one goes to its new day (in whichever month that is), and one-time items join. */
export function applyChanges(events: CalEvent[], changes: CalChange[], month: string) {
  const byPay = new Map(changes.filter((c) => c.op !== "add").map((c) => [`${c.item}|${c.on_date}`, c]));
  const list: CalEvent[] = [];
  let hidden = 0;
  for (const e of events) {
    const c = e.item ? byPay.get(`${e.item}|${e.date}`) : undefined;
    if (!c) { list.push(e); continue; }
    if (c.op === "hide") hidden++;
    if (c.op === "skip") list.push({ ...e, done: true, skipped: true, note: "skipped", changeId: c.id });
    if (c.op === "paid") list.push({ ...e, done: true, paid: true, note: "marked paid", changeId: c.id });
  }
  for (const c of changes) {
    if (!c.to_date?.startsWith(month) || !c.name || !(Number(c.amount) > 0)) continue;
    const base = { name: c.name, amount: Number(c.amount), kind: c.income ? ("income" as const) : ("bill" as const), changeId: c.id };
    if (c.op === "move") list.push({ ...base, key: `${c.item}:${c.to_date}:moved`, item: c.item, date: c.to_date, movedFrom: c.on_date ?? undefined });
    if (c.op === "add") list.push({ ...base, key: `once:${c.id}`, item: "once", date: c.to_date, once: true });
  }
  return { list, hidden };
}

// The first date on or after today, looking up to a year ahead.
function nextDate(dates: (month: string) => string[], today: string): string | null {
  for (let i = 0; i <= 12; i++) {
    const hit = dates(shiftMonth(today.slice(0, 7), i)).find((x) => x >= today);
    if (hit) return hit;
  }
  return null;
}
