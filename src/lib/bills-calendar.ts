// The bills calendar: every bill, subscription and loan payment due in a month, by day. Pure, so
// `node src/lib/bills-calendar.test.ts` runs it. Dates are "YYYY-MM-DD" strings in the user's own calendar.
import { DAYS } from "./freq.ts";
import { isStale } from "./recurring-find.ts";
export type CalStream = {
  id: string; name: string; frequency: string; amount: number; last_date: string | null; next_date: string | null;
  is_income: boolean; active: boolean; status: string | null; category: string | null; account_type: string | null;
  account_id?: string | null; // the account it moves on, when known: a transfer pair is two accounts
  review?: "new" | "yes" | "no"; source?: "bagman" | "bank";
  ended_on?: string | null; // you said you cancelled it on this day: nothing from then on
  vouched?: boolean; // you set its schedule or next date: it hasn't stopped, whatever the bank last saw
  guessed?: boolean; // the bank gave no schedule; Bagman read one from its charges (migration 0056): its day is an estimate
};
export type CalLoan = { id: string; name: string; payment: number | null; pay_day: number | null; pay_match: string | null; owed: number; review?: "new" | "yes" | "no";
  next?: string | null; // the next payment still owed, when known (Affirm's emails, or typed): nothing before it
  started?: boolean; // a payment has been made already (Affirm counts them), so this month's past day may be one
  schedule?: { date: string; amount: number }[]; // the lender's own payment dates and amounts (Affirm's emails): used as given
};
export type CalPlanned = { id: string; name: string; amount: number; income: boolean; day: number; active: boolean };
// Money that already moved this month, bank convention (positive = out): how a hand-added item is seen as done early,
// and how a bill due today or in the last few days is seen as paid. type: the account it moved in ("depository", "credit").
export type CalSeen = { date: string; amount: number; type?: string | null };
export type CalEvent = { key: string; date: string; name: string; amount: number; kind: "bill" | "loan" | "income"; note?: string;
  card?: true; // a credit card payment: it pays last month's statement, so it counts as a bill
  planned?: true; // typed in by hand (Planned money), not found in the bank
  done?: true; // a hand-added item whose money already moved this month, early, or one you skipped or marked paid: shown, not counted
  item?: string; // what it belongs to, for your changes: "s:<id>" a repeating charge, "l:<id>" a loan, "p:<id>" planned money, "once"
  skipped?: true; paid?: true; // you skipped this one payment, or marked it paid
  movedFrom?: string; // you moved it here from this date
  once?: true; // a one-time item you added
  changeId?: string; // your change behind it, to undo
  owing?: true; // due today or in the last week and not seen in the bank yet: still to pay, counted like one ahead
  about?: true; // a day Bagman estimated from past charges (the bank gave none): the amount is right, the day may move
  onCard?: true; // charged to a credit card: it reaches checking through the card's payment, not on its own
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
// bills: every repeat charge the calendar counts, by name and amount, whether or not it falls in this month (a yearly
// one charged last month): the forecast keeps their charges out of everyday spending, so nothing counts twice.
// noSchedule: a live charge with no schedule anyone could read (not the bank, not you, not its own charges): it can't be
// put on a day, so it's listed for you to set one, and meanwhile stays in everyday spending.
export type CalBill = { name: string; amount: number };
export type CalMonth = { month: string; events: CalEvent[]; noDay: CalLoan[]; dropped: number; pending: CalPending[]; hidden: number;
  bills: CalBill[]; noSchedule: { id: string; name: string; amount: number; last: string | null }[] };

// A payment due this many days back (or today) and not seen in the bank yet is still owed; older than that, it's
// shown but no longer counted (a bill that skipped a month, or one paid some way Bagman can't see).
export const OWING_DAYS = 7;
// The money already moved that a bill can be seen in starts this many days before the 1st: a bill due on the 1st
// that you paid on the 30th, or one paid on its day whose row carries the day it was made (sync keeps a posted row on
// its authorized day), is still seen as paid. A bill looks back 3 days from its day, so this is as far as it reaches.
export const SEEN_BACK = 3;
export const seenFrom = (month: string) => addDays(`${month}-01`, -SEEN_BACK);
// Money moving between your own accounts, or the other side of a payment, isn't a bill or income.
const NOT_INCOME = new Set(["TRANSFER_IN", "CREDIT_CARD_PAYMENT", "LOAN_PAYMENTS", "BANK_FEES"]);

const d = (s: string) => new Date(`${s}T00:00:00Z`);
const iso = (x: Date) => x.toISOString().slice(0, 10);
export const addDays = (s: string, n: number) => iso(new Date(d(s).getTime() + n * 864e5));
const daysBetween = (a: string, b: string) => Math.round((d(b).getTime() - d(a).getTime()) / 864e5);
const lastDay = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate(); // m is 1-12
const onDay = (y: number, m: number, day: number) => `${y}-${String(m).padStart(2, "0")}-${String(Math.min(day, lastDay(y, m))).padStart(2, "0")}`;
export const shiftMonth = (month: string, n: number) => {
  const [y, m] = month.split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1 + n, 1));
  return iso(t).slice(0, 7);
};

// A stream not seen for half again its period has most likely stopped (Plaid keeps projecting a next date anyway).
// One rule with the Recurring page (isStale); an irregular one has no date to put it on.
export const stale = (s: CalStream, today: string) => !DAYS[s.frequency] || isStale(s.last_date, s.frequency, today, s.vouched);

// Dates of a stream inside one month, none between its last charge and its next date: a charge whose next date is
// in February (yours, or the bank's) puts nothing in December or January.
function datesIn(s: CalStream, month: string): string[] {
  const next = s.next_date && (!s.last_date || s.next_date > s.last_date) ? s.next_date : null;
  return everyDate(s, month).filter((x) => !next || x >= next || (!!s.last_date && x <= s.last_date));
}
/** The day of the month a monthly (quarterly, yearly) bill falls on. A bill on the 31st lands on Feb 28, so after a
 *  short month the next date the bank reports says 28: the day before it (the 31st) is the real one, and March is
 *  back on the 31st. Only a date that sits on its month's last day is read this way. */
export function billDay(s: { last_date: string | null; next_date: string | null }, anchor: string): number {
  const day = Number(anchor.slice(8, 10));
  const other = anchor === s.next_date ? s.last_date : s.next_date;
  if (!other) return day;
  const [ay, am] = anchor.split("-").map(Number);
  const od = Number(other.slice(8, 10));
  return day === lastDay(ay, am) && od > day ? od : day;
}
// Monthly, quarterly and yearly keep their day of the month; weekly ones step from a known date.
function everyDate(s: CalStream, month: string): string[] {
  const anchor = s.next_date && (!s.last_date || s.next_date > s.last_date) ? s.next_date : s.last_date;
  if (!anchor) return [];
  const [y, m] = month.split("-").map(Number);
  const first = `${month}-01`, last = onDay(y, m, 31);
  const day = billDay(s, anchor);
  if (s.frequency === "MONTHLY") return [onDay(y, m, day)];
  if (s.frequency === "QUARTERLY") {
    const gap = (y - Number(anchor.slice(0, 4))) * 12 + m - Number(anchor.slice(5, 7));
    return ((gap % 3) + 3) % 3 === 0 ? [onDay(y, m, day)] : [];
  }
  if (s.frequency === "ANNUALLY") return anchor.slice(5, 7) === month.slice(5, 7) ? [onDay(y, m, day)] : [];
  if (s.frequency === "SEMI_MONTHLY") {
    const other = day > 15 ? day - 15 : day + 15;
    return [...new Set([onDay(y, m, Math.min(day, other)), onDay(y, m, Math.max(day, other))])];
  }
  const step = DAYS[s.frequency];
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
// The last payment is what's left, not a full one ($250 owed at $100 a month: 100, 100, then 50).
// A plan with the lender's own schedule (Affirm's emails: pay in 4 every two weeks, a last payment a few cents off)
// is put on the calendar as that schedule says, from the next payment still owed, up to what's owed now.
/** The first payment on `day` of the month that falls on or after `today` (the 31st is a short month's last day). A
 * new debt starts there: a day already past this month was never paid toward it. */
export function nextDueOn(day: number, today: string): string {
  const [y, m] = today.split("-").map(Number);
  const here = onDay(y, m, day);
  if (here >= today) return here;
  const [ny, nm] = shiftMonth(today.slice(0, 7), 1).split("-").map(Number);
  return onDay(ny, nm, day);
}
type LoanDate = { date: string; last: boolean; amount: number; made?: boolean; late?: boolean };
function loanDates(l: CalLoan, month: string, today: string): LoanDate[] {
  if (l.owed < 1) return [];
  if (l.schedule?.length) return scheduleDates(l, month, today);
  if (!l.pay_day || !l.payment || l.payment < 1) return [];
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
  if (month < firstOwed) return month === thisMonth && pastCounts && date < today ? [{ date, last: false, amount: l.payment, made: true }] : [];
  const n = (y - Number(firstOwed.slice(0, 4))) * 12 + m - Number(firstOwed.slice(5, 7)); // 0 = first one still owed
  if (n >= left) return [];
  const last = n === left - 1;
  return [{ date, last, amount: last ? round2(l.owed - l.payment * (left - 1)) : l.payment }];
}
const round2 = (n: number) => Math.round(n * 100) / 100;
function scheduleDates(l: CalLoan, month: string, today: string): LoanDate[] {
  const all = [...l.schedule!].filter((e) => /^\d{4}-\d{2}-\d{2}$/.test(e.date) && e.amount > 0).sort((a, b) => a.date.localeCompare(b.date));
  const from = l.next && /^\d{4}-\d{2}-\d{2}$/.test(l.next) ? l.next : today; // the first payment still owed
  // Still owed, in order, up to what's owed now (a refund shortens the end of the plan).
  const owed: LoanDate[] = [];
  let left = round2(l.owed);
  for (const e of all.filter((x) => x.date >= from)) {
    if (left < 0.01) break;
    const amount = round2(Math.min(e.amount, left));
    left = round2(left - amount);
    owed.push({ date: e.date, amount, last: false, late: e.date < today });
  }
  if (owed.length) owed[owed.length - 1].last = true;
  // Already made this month (before the next one owed): shown, not counted.
  const made = all.filter((x) => x.date < from && x.date < today && x.date.startsWith(today.slice(0, 7)))
    .map((x) => ({ date: x.date, amount: x.amount, last: false, made: true }));
  return [...made, ...owed].filter((x) => x.date.startsWith(month));
}

const near = (a: number, b: number) => Math.abs(a - b) <= Math.max(1, b * 0.01);
// A bank stream the same size and direction as a hand-added monthly item is that item when it lands within a few days
// of the day you gave, or shares a word of its name: the hand-added one, with your day, is kept and the bank's copy left
// out, so it never counts twice. A same-sized bill on another day, by another name, is another bill and stays.
const words4 = (x: string) => new Set(x.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 4));
function sameAsPlanned(s: CalStream, p: CalPlanned) {
  if (p.income !== s.is_income || !near(s.amount, p.amount)) return false;
  const a = words4(s.name);
  if ([...words4(p.name)].some((w) => a.has(w))) return true;
  const anchor = s.next_date ?? s.last_date;
  if (!anchor) return false;
  const gap = Math.abs(billDay(s, anchor) - p.day);
  return Math.min(gap, 31 - gap) <= 5;
}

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
  const live = streams.filter((s) => s.active && s.status !== "TOMBSTONED" && s.review !== "new");
  // A pair of same-sized money out and money in on the same schedule is a transfer between your own accounts
  // (checking to savings each payday): neither side is a bill or pay. Pending ones count as partners too, so a transfer
  // pair waiting for review is still seen as one. Only a real pair: two different accounts, or, where an account isn't
  // known, both filed as transfers. On one account it's two things, like rent out and a roommate's same share in.
  const pool = streams.filter((s) => s.status !== "TOMBSTONED" && (s.review === "new" || s.active));
  const xfer = (s: CalStream) => s.category === "TRANSFER_IN" || s.category === "TRANSFER_OUT";
  const twoSides = (a: CalStream, b: CalStream) => (a.account_id && b.account_id ? a.account_id !== b.account_id : xfer(a) && xfer(b));
  const pair = (s: CalStream) => pool.some((o) => o.is_income !== s.is_income && o.frequency === s.frequency && Math.abs(o.amount - s.amount) <= Math.max(0.01, s.amount * 0.005) && twoSides(s, o));
  let dropped = 0;
  const events: CalEvent[] = [];
  const skipped = (s: CalStream) => {
    const name = s.name.toLowerCase();
    return stale(s, today) || pair(s)
      || (s.frequency === "MONTHLY" && planned.some((p) => sameAsPlanned(s, p)))
      || (!s.is_income && words.some((w) => name.includes(w))) // the hand-added loan carries these payments
      || (!s.is_income && s.category === "BANK_FEES" && (s.account_type === "credit" || s.account_type === "loan")) // interest posted to a card
      || (s.is_income && (NOT_INCOME.has(s.category ?? "") || s.account_type === "credit" || s.account_type === "loan"));
  };
  // Money already seen this month, each bank transaction used once: a hand-added item paid early, or a bill due
  // today or in the last week that has come out (or is pending).
  const used = new Set<number>();
  const thisMonth = month === today.slice(0, 7);
  const recent = (date: string) => thisMonth && date <= today && date >= addDays(today, -OWING_DAYS);
  const spot = (amount: number, income: boolean, from: string, where?: (t: CalSeen) => boolean) => {
    const i = seen.findIndex((t, j) => !used.has(j) && (income ? t.amount < 0 : t.amount > 0) && near(Math.abs(t.amount), amount)
      && t.date >= from && t.date <= today && (!where || where(t)));
    if (i >= 0) used.add(i);
    return i >= 0;
  };
  const bills: CalBill[] = [];
  const noSchedule: CalMonth["noSchedule"] = [];
  for (const s of live) {
    if (!DAYS[s.frequency] && !pair(s) && !(s.is_income && NOT_INCOME.has(s.category ?? "")) && !endOf(s, ended)
      && (!s.last_date || daysBetween(s.last_date, today) <= 120)) noSchedule.push({ id: s.id, name: s.name, amount: s.amount, last: s.last_date });
    if (skipped(s)) { dropped++; continue; }
    if (!s.is_income) bills.push({ name: s.name, amount: s.amount });
    const end = endOf(s, ended);
    for (const date of datesIn(s, month).filter((x) => !end || x < end)) {
      // Due today or in the last week: paid once the bank has it (its last charge, or a matching transaction), else still owed.
      const owing = recent(date) && !(s.last_date && s.last_date >= addDays(date, -3)) && !spot(s.amount, s.is_income, addDays(date, -3));
      events.push({ key: `${s.id}:${date}`, item: `s:${s.id}`, date, name: s.name, amount: s.amount, kind: s.is_income ? "income" : s.category === "LOAN_PAYMENTS" ? "loan" : "bill",
        ...(!s.is_income && s.category === "CREDIT_CARD_PAYMENT" ? { card: true as const } : {}),
        ...(s.guessed ? { about: true as const } : {}),
        ...(!s.is_income && s.account_type === "credit" ? { onCard: true as const } : {}),
        ...(owing ? { owing: true as const, ...(date < today ? { note: s.is_income ? "not in yet" : "not paid yet" } : {}) } : {}) });
    }
  }
  const shownLoans = loans.filter((l) => l.review !== "new" && l.review !== "no");
  for (const l of shownLoans)
    for (const x of loanDates(l, month, today)) {
      // A schedule payment past its date and still owed is late; a plain loan's payment due today and not seen yet is owed.
      const owing = !x.made && (x.late ? recent(x.date) : x.date === today && recent(x.date) && !spot(x.amount, false, addDays(x.date, -3)));
      events.push({ key: `${l.id}:${x.date}`, item: `l:${l.id}`, date: x.date, name: l.name, amount: x.amount, kind: "loan",
        note: x.late ? "past due" : x.made && l.schedule?.length ? "paid" : x.last ? "last payment" : undefined,
        ...(owing ? { owing: true as const } : {}) });
    }
  // Hand-added items, monthly on their day. In this month, one whose money already moved (a deposit or payment of
  // that size since ten days before its day) is marked done; one due in the last week whose money hasn't is still owed.
  const [y, m] = month.split("-").map(Number);
  for (const p of planned) {
    const date = onDay(y, m, p.day);
    let done = false, owing = false;
    if (thisMonth && (date > today || recent(date))) {
      // Planned money moves in or out of checking or savings, never a card.
      // This month's money only, as before seenFrom reached back: last month's late payment isn't this month's.
      done = spot(p.amount, p.income, addDays(date, -10), (t) => (!t.type || t.type === "depository") && t.date >= `${month}-01`);
      owing = !done && date <= today;
    }
    events.push({ key: `p:${p.id}:${date}`, item: `p:${p.id}`, date, name: p.name, amount: p.amount, kind: p.income ? "income" : "bill", planned: true,
      ...(done ? { done: true as const, note: p.income ? "already in" : "already paid" } : {}),
      ...(owing ? { owing: true as const, ...(date < today ? { note: p.income ? "not in yet" : "not paid yet" } : {}) } : {}) });
  }
  const { list, hidden } = applyChanges(events, changes, month);
  dedupeOnce(list);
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
    const sched = l.schedule?.length ? scheduleDates(l, "", today).filter((x) => !x.made).length : 0; // "" = every month
    pending.push({ kind: "loan", id: l.id, name: l.name, amount: l.payment, frequency: "MONTHLY", income: false, from: "affirm",
      next: l.pay_day || sched ? nextDate((m) => loanDates(l, m, today).filter((x) => !x.made).map((x) => x.date), today) : null,
      payments_left: sched || Math.ceil(l.owed / l.payment - 0.01) });
  }
  pending.sort((a, b) => (a.next ?? "9").localeCompare(b.next ?? "9") || b.amount - a.amount);
  for (const p of planned) if (!p.income) bills.push({ name: p.name, amount: p.amount });
  return { month, events, noDay, dropped, pending, hidden, bills, noSchedule };
}

/** A one-time item you added for a payment Bagman also has from the bank, under your own name ("Car insurance"
 *  beside the bank's "INSURANCE PAYMENT"): the same direction, within 5 days, and the same amount (within 10%, or 25% when
 *  the names share a word; a same-bank card payment of another size is another bill). Yours is kept and the bank's copy of that one payment left out, so it never counts twice. Each of
 *  yours stands for one payment, the nearest. */
export function dedupeOnce(list: CalEvent[]) {
  for (const o of list.filter((e) => e.once)) {
    const w = words4(o.name);
    const i = list
      .map((e, j) => ({ e, j, gap: Math.abs(daysBetween(o.date, e.date)) }))
      .filter(({ e, gap }) => e.item?.startsWith("s:") && !e.once && (e.kind === "income") === (o.kind === "income") && gap <= 5
        && (Math.abs(e.amount - o.amount) <= Math.max(1, o.amount * 0.1) || (Math.abs(e.amount - o.amount) <= o.amount * 0.25 && [...words4(e.name)].some((x) => w.has(x)))))
      .sort((a, b) => a.gap - b.gap)[0]?.j;
    if (i != null) list.splice(i, 1);
  }
}

/** Your changes to single payments, over what Bagman worked out: a skipped or paid one stays in view but isn't
 *  counted, a hidden one goes, a moved one goes to its new day (in whichever month that is), and one-time items join.
 *  A change holds to its payment even when the bank later shifts that payment's predicted date by a day or two: it
 *  matches the nearest payment of the same item within half the gap to the next one (10 days at most), each change
 *  one payment and each payment one change. */
export function applyChanges(events: CalEvent[], changes: CalChange[], month: string) {
  const mine = changes.filter((c) => c.op !== "add" && c.on_date);
  const byItem = new Map<string, number[]>();
  events.forEach((e, i) => { if (e.item) byItem.set(e.item, [...(byItem.get(e.item) ?? []), i]); });
  const reach = (item: string) => {
    const ds = (byItem.get(item) ?? []).map((i) => events[i].date).sort();
    let gap = 21;
    for (let i = 1; i < ds.length; i++) gap = Math.min(gap, daysBetween(ds[i - 1], ds[i]));
    return Math.min(10, Math.floor(gap / 2));
  };
  const pairs: { c: CalChange; i: number; dist: number }[] = [];
  for (const c of mine) {
    const r = reach(c.item);
    for (const i of byItem.get(c.item) ?? []) {
      const dist = Math.abs(daysBetween(c.on_date!, events[i].date));
      if (dist <= r) pairs.push({ c, i, dist });
    }
  }
  pairs.sort((a, b) => a.dist - b.dist);
  const at = new Map<number, CalChange>(), took = new Set<string>();
  for (const p of pairs) if (!at.has(p.i) && !took.has(p.c.id)) { at.set(p.i, p.c); took.add(p.c.id); }
  const list: CalEvent[] = [];
  let hidden = 0;
  events.forEach((e, i) => {
    const c = at.get(i);
    if (!c) { list.push(e); return; }
    const { owing: _o, ...base } = e;
    if (c.op === "hide") hidden++;
    if (c.op === "skip") list.push({ ...base, done: true, skipped: true, note: "skipped", changeId: c.id });
    if (c.op === "paid") list.push({ ...base, done: true, paid: true, note: "marked paid", changeId: c.id });
  });
  for (const c of changes) {
    if (!c.to_date?.startsWith(month) || !c.name || !(Number(c.amount) > 0)) continue;
    const base = { name: c.name, amount: Number(c.amount), kind: c.income ? ("income" as const) : ("bill" as const), changeId: c.id };
    if (c.op === "move") list.push({ ...base, key: `${c.item}:${c.to_date}:moved`, item: c.item, date: c.to_date, movedFrom: c.on_date ?? undefined });
    if (c.op === "add") list.push({ ...base, key: `once:${c.id}`, item: "once", date: c.to_date, once: true });
  }
  return { list, hidden };
}

/** Still to pay (or still to come in): what "left this month", Still to come and the forecast count. After today, or
 *  due in the last week and not seen in the bank yet; never one already done, skipped or marked paid. */
/** A hand-added loan as the calendar reads it, with its Affirm plans (if any). The plan's own schedule is used unless you
 *  set the payment yourself, and the next payment still owed is yours if you set one, else Affirm's own next due date:
 *  a loan whose next date never got copied over (a backup from before 0.4.4, say) still starts where Affirm says. */
export type LoanRow = { id: string; name: string; custom_name: string | null; payment: number | null; pay_day: number | null; pay_match: string | null;
  owed: number; review: "new" | "yes" | "no"; pay_next?: string | null; pay_by_hand?: boolean };
export type PlanRow = { paid: number; status: string; next_due?: string | null; schedule: { date: string; amount: number }[] | null };
const ISO = /^\d{4}-\d{2}-\d{2}$/;
export function calLoan(l: LoanRow, plans: PlanRow[]): CalLoan {
  const open = plans.filter((p) => p.status === "open");
  const schedule = open.flatMap((p) => (Array.isArray(p.schedule) ? p.schedule : []).filter((x) => x && ISO.test(x.date) && Number(x.amount) > 0)
    .map((x) => ({ date: x.date, amount: Number(x.amount) }))).sort((a, b) => a.date.localeCompare(b.date));
  const due = open.map((p) => p.next_due).filter((x): x is string => !!x && ISO.test(x)).sort()[0] ?? null;
  return { id: l.id, name: l.custom_name || l.name, payment: l.payment, pay_day: l.pay_day, pay_match: l.pay_match, owed: l.owed, review: l.review,
    next: l.pay_next ?? due, started: plans.some((p) => Number(p.paid) > 0),
    ...(schedule.length && !l.pay_by_hand ? { schedule } : {}) };
}

export const stillOwed = (e: CalEvent, today: string) => !e.done && (e.date > today || !!e.owing);

// The first date on or after today, looking up to a year ahead.
function nextDate(dates: (month: string) => string[], today: string): string | null {
  for (let i = 0; i <= 12; i++) {
    const hit = dates(shiftMonth(today.slice(0, 7), i)).find((x) => x >= today);
    if (hit) return hit;
  }
  return null;
}
