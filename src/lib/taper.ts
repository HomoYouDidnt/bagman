// The spending taper: learn what you spend on optional things, then lower a monthly allowance for them at the speed
// you pick. Pure, no "@/" imports, so `node src/lib/taper.test.ts` runs it. taper-load.ts feeds it from the database.
//
// Each rule below exists because a simpler one failed on real spending (the 0.4.6 scope):
// - Essential is decided per store first (rules), then per category. A category alone files a power bill under
//   Entertainment, or a delivery service under Groceries.
// - Affirm buys count on the day you buy, at the full price. Paid off later, they never show up as spending at all,
//   only as loan payments, so a taper that skipped them would just push spending onto Affirm.
// - Optional charges on repeat (subscriptions) are "fixed": they get a cancel prompt, not a cut, because no amount
//   of willpower in a given week lowers a subscription.
// - The allowance is monthly and the baseline is a trimmed mean of weeks. Week to week, optional spending swings
//   from nothing to double; a weekly limit set at the middle week marks you over half the time for doing nothing.
// - A month well over (by more than a tenth) skips the next cut instead of tightening; a month a little over is the
//   ordinary swing of spending around its average, not a sign the speed is wrong. There's a floor, so the dial can't
//   cut to nothing.
// - Once Affirm buys count on the buy date, the payments to Affirm that follow are the same money again, whatever
//   category the bank gave them, so they're left out. Without Affirm mail, the payments are all there is, so they stay.
// - A refund only counts against a purchase from the same store in the 90 days before it. Money that comes back
//   with no purchase behind it (an insurance dividend filed as negative spending) isn't spending less.
import { matches } from "./rules.ts";
import { PER_MONTH } from "./freq.ts";

export type Level = "off" | "gentle" | "steady" | "hard";
export const LEVELS: Level[] = ["off", "gentle", "steady", "hard"];
/** How much the allowance drops each month. */
export const RATE: Record<Level, number> = { off: 0, gentle: 0.05, steady: 0.1, hard: 0.2 };
export const LEVEL_LABEL: Record<Level, string> = { off: "Off", gentle: "Gentle", steady: "Steady", hard: "Hard" };
export const FLOORS = [0.4, 0.5, 0.6, 0.75];
export const DEFAULT_FLOOR = 0.5;
/** Tag a transaction with this (any case) to leave a one-off, like a car repair or a trip, out of the taper. */
export const ONE_OFF = "one-off";

/** Saved in user_metadata.taper. start: the day the taper began (it restarts when the speed changes). essential: category id → your pick. */
export type TaperSetting = { level: Level; start?: string | null; floor?: number | null; essential?: Record<string, boolean> | null };

/** Built-in defaults by category key. Also the fallback when a category's essential is empty: restoring a backup made
 * before 0.4.6 brings built-in categories back without it, and they mustn't all turn optional. */
export const ESSENTIAL_KEYS: Record<string, boolean> = {
  GROCERIES: true, RENT_AND_UTILITIES: true, MEDICAL: true, TRANSPORTATION: true, LOAN_PAYMENTS: true, BANK_FEES: true,
  GOVERNMENT_AND_NON_PROFIT: true, HOME_IMPROVEMENT: true, GENERAL_SERVICES: true,
  FOOD_AND_DRINK: false, ENTERTAINMENT: false, GENERAL_MERCHANDISE: false, PERSONAL_CARE: false, TRAVEL: false, SUBSCRIPTION: false, OTHER: false,
};

export type TCat = { id: string; key: string; kind: string; essential?: boolean | null; user_id?: string | null };
export type TRule = { match: string; amount_min: number | null; amount_max: number | null; account_id?: string | null; day_from?: number | null; day_to?: number | null; direction?: "in" | "out" | null; essential?: boolean | null };
/** One transaction, or one split part of it (taper-load.ts splits them). */
export type Piece = {
  date: string; amount: number; name: string; merchant_name?: string | null; account_id?: string | null;
  account_type: string | null; category_id: string | null; plaid_category?: string | null;
  ignored?: boolean; pending?: boolean; tags?: string[] | null; loan_paid?: boolean; affirm?: boolean;
};
export type TStream = { merchant_name: string; amount: number; frequency: string; category_id?: string | null; active: boolean; is_income: boolean };
export type TAffirm = { loan_id: string; merchant: string | null; amount: number | null; bought: string | null };
export type Kind = "skip" | "essential" | "fixed" | "flex";

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const r2 = (n: number) => Math.round(n * 100) / 100;
const days = (iso: string) => Date.parse(`${iso}T00:00:00Z`) / 864e5;
const iso = (d: number) => new Date(d * 864e5).toISOString().slice(0, 10);
export const storeOf = (p: { merchant_name?: string | null; name: string }) => (p.merchant_name || p.name || "").toLowerCase().replace(/\s+/g, " ").trim();
const daysIn = (month: string) => new Date(Date.UTC(+month.slice(0, 4), +month.slice(5, 7), 0)).getUTCDate();
const nextMonth = (month: string) => new Date(Date.UTC(+month.slice(0, 4), +month.slice(5, 7), 1)).toISOString().slice(0, 7);

/** A card's cash advance: borrowed cash spends like any other optional money, whatever category Plaid gave it. */
export const isCashAdvance = (p: Piece) =>
  p.account_type === "credit" && p.amount > 0 && !/interest|fee/i.test(p.name) && (/cash\s*adv/i.test(`${p.name} ${p.merchant_name ?? ""}`) || /CASH_ADVANCE/i.test(p.plaid_category ?? ""));

/** Essential or not for one store or category: the newest rule that says so, then your pick for the category, then the
 * category's own flag, then the built-in default for its key. Rules come newest first. */
export function essentialOf(p: { name: string; merchant_name?: string | null; amount: number; account_id?: string | null; date?: string | null; category_id: string | null },
  cats: Map<string, TCat>, rules: TRule[], mine: Record<string, boolean> = {}) {
  for (const r of rules) if (r.essential != null && matches(r, p)) return r.essential;
  const c = p.category_id ? cats.get(p.category_id) : undefined;
  return c ? categoryEssential(c, mine) : false;
}

/** A category's side: your pick, then its own flag, then the built-in default for its key. */
export function categoryEssential(c: TCat, mine: Record<string, boolean> = {}) {
  if (c.id in mine) return !!mine[c.id];
  if (c.essential != null) return c.essential;
  return ESSENTIAL_KEYS[c.key] ?? false;
}

/** The repeat charges that can make a charge "fixed": every active one that isn't income. Whether one counts as
 * optional is decided by its charges (classify), not by the category the bank gave the stream: real streams file a
 * chat app as a transfer and an insurance autopay as a card payment. */
export function fixedStores(streams: TStream[]) {
  return streams.filter((s) => s.active && !s.is_income && s.amount > 0);
}

/** A charge is one of your fixed ones when the store matches a repeat charge and so does the amount (within a tenth or
 * a dollar): a $12 monthly Amazon charge mustn't turn every Amazon order into a subscription. */
export type Fixed = { store: string; amount: number };
export const isFixed = (p: Piece, fixed: Fixed[]) => {
  const store = storeOf(p);
  return fixed.some((f) => f.store && (store === f.store || store.includes(f.store)) && Math.abs(p.amount - f.amount) <= Math.max(1, f.amount * 0.1));
};

/** A payment to Affirm from a bank account or card (not the buy itself). */
export const isAffirmPayment = (p: Piece) => !p.affirm && p.amount > 0 && /\baffirm\b/i.test(`${p.merchant_name ?? ""} ${p.name}`);

export function classify(p: Piece, cats: Map<string, TCat>, rules: TRule[], mine: Record<string, boolean>, fixed: Fixed[], affirmCounted = false): Kind {
  if (p.ignored || p.pending) return "skip";
  if (affirmCounted && isAffirmPayment(p)) return "skip";
  if ((p.tags ?? []).some((t) => t.trim().toLowerCase() === ONE_OFF)) return "skip";
  if (p.account_type === "loan" || p.account_type === "investment" || p.loan_paid) return "skip";
  if (isCashAdvance(p)) return "flex";
  const c = p.category_id ? cats.get(p.category_id) : undefined;
  if (!p.affirm && (!c || c.kind !== "spend")) return "skip";
  if (essentialOf(p, cats, rules, mine)) return "essential";
  if (!p.affirm && isFixed(p, fixed)) return "fixed";
  return "flex";
}

/** Affirm plans as purchases on the day you bought them, at the full price. A plan with no buy date is left out
 * rather than guessed. */
export const affirmPieces = (plans: TAffirm[]): Piece[] =>
  plans.filter((p) => p.bought && DAY.test(p.bought) && Number(p.amount) > 0)
    .map((p) => ({ date: p.bought!, amount: Number(p.amount), name: `Affirm: ${p.merchant ?? "purchase"}`, merchant_name: p.merchant, account_type: "affirm", category_id: null, affirm: true }));

/** The optional money you choose day to day ("flex"), with refunds counted only against a flex purchase from the same
 * store in the 90 days before. */
export function flexOnly(pieces: Piece[], kinds: Kind[]) {
  const flex = pieces.map((p, i) => ({ p, k: kinds[i] })).filter((x) => x.k === "flex").map((x) => x.p);
  const bought = new Map<string, string[]>();
  for (const p of flex) if (p.amount > 0) bought.set(storeOf(p), [...(bought.get(storeOf(p)) ?? []), p.date]);
  return flex.filter((p) => p.amount > 0 || (bought.get(storeOf(p)) ?? []).some((d) => d <= p.date && days(p.date) - days(d) <= 90));
}

/** What you usually spend on flex things in a month: the 13 weeks before `start` (or fewer, back to your first
 * transaction), highest and lowest week dropped, the rest averaged and scaled to a month. Null under 4 weeks of data. */
export function baseline(flex: Piece[], start: string, firstDate: string | null) {
  if (!firstDate) return null;
  const end = days(start), from = Math.max(end - 91, days(firstDate));
  const n = Math.floor((end - from) / 7);
  if (n < 4) return null;
  const weeks = Array(n).fill(0) as number[];
  for (const p of flex) {
    const d = days(p.date);
    if (d >= end || d < end - n * 7) continue;
    weeks[Math.floor((end - 1 - d) / 7)] += p.amount;
  }
  const sorted = [...weeks].sort((a, b) => a - b).slice(1, -1);
  return r2((sorted.reduce((s, w) => s + w, 0) / sorted.length) * (30.44 / 7));
}

/** How far over the allowance a month has to go before the next cut is held: monthly optional spending swings around
 * its own average, so a month just over is noise, not a sign the speed is wrong. */
export const HOLD_OVER = 1.1;
export type MonthRow = { month: string; allowance: number; spent: number; held: boolean; floor: boolean };
/** Each month from the start: the allowance, what was spent, and whether the cut was held because the month before
 * went well over (HOLD_OVER). The first month is a part month from the start day, so its allowance is cut to the days left in it. */
export function schedule(base: number, level: Level, floorShare: number, start: string, flex: Piece[], today: string): MonthRow[] {
  const rate = RATE[level], floor = r2(base * floorShare), rows: MonthRow[] = [];
  const spentIn = (month: string) => r2(flex.filter((p) => p.date.startsWith(month) && p.date >= start && p.date <= today).reduce((s, p) => s + p.amount, 0));
  let allow = base, month = start.slice(0, 7), held = false, atFloor = false;
  while (month <= today.slice(0, 7)) {
    const part = month === start.slice(0, 7) ? (daysIn(month) - Number(start.slice(8, 10)) + 1) / daysIn(month) : 1;
    rows.push({ month, allowance: r2(allow * part), spent: spentIn(month), held, floor: atFloor });
    const last = rows[rows.length - 1];
    held = last.spent > last.allowance * HOLD_OVER;
    if (!held) { const next = r2(Math.max(floor, allow * (1 - rate))); atFloor = next <= floor && rate > 0; allow = next; }
    month = nextMonth(month);
  }
  return rows;
}

export type TaperView = {
  level: Level; floorShare: number; start: string | null; baseline: number | null;
  month: string; allowance: number | null; spent: number; left: number | null; perWeek: number | null; daysLeft: number;
  pace: "under" | "ahead" | "over" | null; held: boolean; atFloor: boolean; history: MonthRow[];
  fixed: { total: number; items: { name: string; monthly: number }[] };
  thisMonth: { affirm: number; cashAdvance: number };
  firstDate: string | null; // your oldest transaction, so "saved so far" (saved-so-far.ts) paces a first month from it
};

/** Everything the taper card shows. `firstDate`: your oldest transaction. */
export function taper(input: {
  setting: TaperSetting | null | undefined; today: string; firstDate: string | null;
  pieces: Piece[]; affirm: TAffirm[]; cats: TCat[]; rules: TRule[]; streams: TStream[];
}): TaperView {
  const s = input.setting ?? { level: "off" as Level };
  const level: Level = LEVELS.includes(s.level) ? s.level : "off";
  const floorShare = FLOORS.includes(Number(s.floor)) ? Number(s.floor) : DEFAULT_FLOOR;
  const mine = s.essential ?? {};
  const cats = new Map(input.cats.map((c) => [c.id, c]));
  const streams = fixedStores(input.streams);
  const fixedSet: Fixed[] = streams.map((x) => ({ store: storeOf({ name: x.merchant_name }), amount: Number(x.amount) }));
  const bought = affirmPieces(input.affirm);
  const all = [...input.pieces, ...bought];
  const kinds = all.map((p) => classify(p, cats, input.rules, mine, fixedSet, bought.length > 0));
  const flex = flexOnly(all, kinds);
  const start = level !== "off" && s.start && DAY.test(s.start) && s.start <= input.today ? s.start : null;
  const base = baseline(flex, start ?? input.today, input.firstDate);
  const month = input.today.slice(0, 7);
  const daysLeft = daysIn(month) - Number(input.today.slice(8, 10)) + 1;
  const sum = (xs: Piece[]) => r2(xs.reduce((t, p) => t + p.amount, 0));
  const thisMonth = flex.filter((p) => p.date.startsWith(month) && p.date <= input.today);
  // The list: repeat charges with an optional ("fixed") charge in the last 95 days, so a stream the bank misfiled, an
  // old price or a stopped one stays off it. One stream listed twice (same store and amount) counts once.
  const recent = iso(days(input.today) - 95);
  const charged = all.filter((p, i) => kinds[i] === "fixed" && p.date >= recent && p.date <= input.today);
  const seen = new Set<string>();
  const fixed = {
    items: streams.filter((x, i) => {
      const f = fixedSet[i], id = `${f.store}|${r2(f.amount)}`;
      if (seen.has(id) || !charged.some((p) => isFixed(p, [f]))) return false;
      seen.add(id);
      return true;
    }).map((x) => ({ name: x.merchant_name, monthly: r2(x.amount * (PER_MONTH[x.frequency] ?? 1)) })).sort((a, b) => b.monthly - a.monthly),
    total: 0,
  };
  fixed.total = r2(fixed.items.reduce((t, i) => t + i.monthly, 0));
  const extra = { affirm: sum(thisMonth.filter((p) => p.affirm)), cashAdvance: sum(thisMonth.filter(isCashAdvance)) };
  const view: TaperView = {
    level, floorShare, start, baseline: base, month, allowance: null, spent: sum(thisMonth), left: null, perWeek: null, daysLeft,
    pace: null, held: false, atFloor: false, history: [], fixed, thisMonth: extra, firstDate: input.firstDate,
  };
  if (!start || base == null) return view;
  const history = schedule(base, level, floorShare, start, flex, input.today);
  const now = history[history.length - 1];
  const left = r2(now.allowance - now.spent);
  const from = month === start.slice(0, 7) ? Number(start.slice(8, 10)) : 1;
  const share = (Number(input.today.slice(8, 10)) - from + 1) / (daysIn(month) - from + 1);
  const expected = now.allowance * share;
  return {
    ...view, history, allowance: now.allowance, spent: now.spent, left, held: now.held, atFloor: now.floor,
    perWeek: r2((Math.max(0, left) / daysLeft) * 7),
    pace: now.spent > now.allowance ? "over" : now.spent > expected * 1.1 ? "ahead" : "under",
  };
}

/** Turning the taper on, or changing its speed, starts it again from today with a fresh baseline, so a new speed
 * never reaches back into months you already lived. Changing only the floor keeps the start. */
export function nextSetting(cur: TaperSetting | null | undefined, change: Partial<TaperSetting>, today: string): TaperSetting {
  const base: TaperSetting = { level: "off", start: null, floor: DEFAULT_FLOOR, essential: {}, ...(cur ?? {}) };
  const out = { ...base, ...change };
  if (change.level && change.level !== base.level) out.start = change.level === "off" ? null : today;
  if (change.essential) out.essential = { ...(base.essential ?? {}), ...change.essential };
  return out;
}

/** "Day before" helper for callers that need the window the baseline used. */
export const baselineWindow = (start: string) => ({ from: iso(days(start) - 91), to: iso(days(start) - 1) });
