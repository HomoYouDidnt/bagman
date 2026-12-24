// A bank that went quiet: the connection says it's fine, yet an account that normally shows something every few days
// has shown nothing for far longer than that. Missing transactions are the top reason people give up on a money app,
// and the sign-in and link alerts (signin-health.ts, link-health.ts) never see this one, because nothing failed.
// Pure, so `node src/lib/quiet-bank.test.ts` runs it; the loader is quiet-bank-load.ts. The desktop tells you once per
// quiet spell (newQuietAlerts in desktop/lib/tick.cjs); the Accounts page lists them (QuietBanks.tsx).
//
// Each account is judged by its own rhythm, in business days (weekends and bank holidays don't count, since banks post
// nothing then), from its own history over the last 180 days:
//   usual gap   the 90th percentile of the waits between days with something new.
//   judged      only with 12 or more such days spread over 45 days or more, a link at least 7 days old, a
//               usual gap of 10 business days or less (it normally shows something at least every two weeks), a
//               balance that isn't zero (a closed or paid-off account has nothing to show), and a silence that began
//               while Bagman was connected (an account that was already asleep when you linked it isn't news).
//   quiet       silence of max(3 x usual gap, its longest wait in those 180 days + 1, 5) business days or more; 10 for a
//               credit card, since people put a card down for a week or two.
// The silence runs from the last day with something new to the day the bank last synced, never to today, so a PC that
// was off proves nothing until a sync after the gap brings in whatever the bank posted meanwhile.
//
// Item level: a connection whose last sync is a day or more behind your other connections, while those synced in the
// last day and a half (so the PC was on and syncing), and no sync is running now.
import { linkHealth, type LinkRow } from "./link-health.ts";
import { todayIn } from "./format.ts";

export const RULE = {
  windowDays: 180,
  minActiveDays: 12,
  minSpanDays: 45,
  minLinkDays: 7,
  maxUsualGap: 10,
  mult: 3,
  floor: 5,
  floorCredit: 10,
  dormantBeforeLinkDays: 7,
  itemLagHours: 24,
  itemFreshHours: 36,
  settleMinutes: 15,
} as const;

const DAY = 864e5;
const ord = (d: string) => Math.round(Date.parse(`${d.slice(0, 10)}T00:00:00Z`) / DAY);
const iso = (n: number) => new Date(n * DAY).toISOString().slice(0, 10);
const dow = (n: number) => new Date(n * DAY).getUTCDay(); // 0 Sunday

// ---- bank holidays, worked out for any year
const nth = (y: number, m: number, wd: number, n: number) => {
  const first = Date.UTC(y, m, 1) / DAY;
  return first + ((wd - dow(first) + 7) % 7) + (n - 1) * 7;
};
const last = (y: number, m: number, wd: number) => {
  const end = Date.UTC(y, m + 1, 0) / DAY;
  return end - ((dow(end) - wd + 7) % 7);
};
// Western Easter Sunday (the anonymous Gregorian algorithm).
function easter(y: number) {
  const a = y % 19, b = Math.floor(y / 100), c = y % 100, d = Math.floor(b / 4), e = b % 4, f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3), h = (19 * a + b - d - g + 15) % 30, i = Math.floor(c / 4), k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31), day = ((h + l - 7 * m + 114) % 31) + 1;
  return Date.UTC(y, month - 1, day) / DAY;
}

const cache = new Map<string, Set<number>>();
/**
 * Days the banks are shut in one year (day numbers). US: the Federal Reserve's holidays; one on a Sunday moves to the
 * Monday, and one on a Saturday also shuts the Friday before (not every bank does, and a day too many only makes Bagman
 * wait a day longer). Elsewhere: New Year's Day, Good Friday, Easter Monday, Christmas and the day after, moved off a
 * weekend, since those close banks almost everywhere Bagman runs.
 */
export function bankHolidays(year: number, country: string | null | undefined): Set<number> {
  const us = !country || country === "US";
  const id = `${year}:${us ? "US" : "XX"}`;
  const hit = cache.get(id);
  if (hit) return hit;
  const out = new Set<number>();
  if (us) {
    const fixed = [[0, 1], [5, 19], [6, 4], [10, 11], [11, 25]].filter(([m, d]) => !(m === 5 && d === 19 && year < 2021));
    for (const [m, d] of fixed) {
      const n = Date.UTC(year, m, d) / DAY;
      out.add(n);
      if (dow(n) === 0) out.add(n + 1);
      if (dow(n) === 6) out.add(n - 1);
    }
    out.add(nth(year, 0, 1, 3)); // Martin Luther King Jr. Day
    out.add(nth(year, 1, 1, 3)); // Washington's Birthday
    out.add(last(year, 4, 1)); // Memorial Day
    out.add(nth(year, 8, 1, 1)); // Labor Day
    out.add(nth(year, 9, 1, 2)); // Columbus Day
    out.add(nth(year, 10, 4, 4)); // Thanksgiving
  } else {
    const e = easter(year);
    const days = [Date.UTC(year, 0, 1) / DAY, e - 2, e + 1, Date.UTC(year, 11, 25) / DAY, Date.UTC(year, 11, 26) / DAY];
    for (const n of days) out.add(n);
    for (const n of days) {
      if (dow(n) !== 0 && dow(n) !== 6) continue;
      let m = n + 1;
      while (dow(m) === 0 || dow(m) === 6 || out.has(m)) m++;
      out.add(m);
    }
  }
  cache.set(id, out);
  return out;
}

export function isBusinessDay(day: string | number, country?: string | null) {
  const n = typeof day === "number" ? day : ord(day);
  const wd = dow(n);
  if (wd === 0 || wd === 6) return false;
  const y = new Date(n * DAY).getUTCFullYear();
  // a Jan 1 on a Saturday shuts Dec 31 of the year before
  return !bankHolidays(y, country).has(n) && !bankHolidays(y + 1, country).has(n);
}

/** Business days d with a < d <= b. */
export function businessDaysBetween(a: string, b: string, country?: string | null) {
  let n = 0;
  for (let d = ord(a) + 1, end = ord(b); d <= end; d++) if (isBusinessDay(d, country)) n++;
  return n;
}

// ---- one account
const pct = (sorted: number[], p: number) => sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)];

export type Rhythm = {
  verdict: "quiet" | "fine" | "unknown";
  why: string; // a few words, for the tests and the log
  silence: number; // business days with nothing new, after the last one and before the day it last synced
  usual: number | null; // median wait, business days, for the words
  p90: number | null;
  longest: number | null;
  needed: number | null; // silence that counts as quiet
  lastDay: string | null;
};

/**
 * One account's rhythm. dates: the days its bank-sent rows are dated (any order, repeats fine). syncDay: the day its
 * bank last synced. linkDay: the day it was linked. credit: a credit card (longer floor).
 */
export function rhythm(dates: string[], syncDay: string, linkDay: string | null, country?: string | null, credit = false): Rhythm {
  const ref = ord(syncDay);
  const from = ref - RULE.windowDays;
  // a row dated after that day (a pending charge, a time zone ahead) still means the bank is talking
  const days = [...new Set(dates.map((d) => Math.min(ord(d), ref)))].filter((d) => d >= from).sort((a, b) => a - b);
  const none = (why: string, extra: Partial<Rhythm> = {}): Rhythm => ({ verdict: "unknown", why, silence: 0, usual: null, p90: null, longest: null, needed: null, lastDay: days.length ? iso(days[days.length - 1]) : null, ...extra });
  if (days.length < RULE.minActiveDays) return none("too little history");
  if (days[days.length - 1] - days[0] < RULE.minSpanDays) return none("history too short"); // learnt from 45 days or more
  if (linkDay && ref - ord(linkDay) < RULE.minLinkDays) return none("new link");
  const gaps: number[] = [];
  for (let i = 1; i < days.length; i++) gaps.push(businessDaysBetween(iso(days[i - 1]), iso(days[i]), country));
  const sorted = [...gaps].sort((a, b) => a - b);
  const p90 = pct(sorted, 0.9), usual = Math.max(1, pct(sorted, 0.5)), longest = sorted[sorted.length - 1];
  const lastN = days[days.length - 1];
  // the day it last synced isn't over yet, so it doesn't count as a day with nothing
  const silence = Math.max(0, businessDaysBetween(iso(lastN), iso(ref - 1), country));
  const base = { silence, usual, p90, longest, lastDay: iso(lastN) };
  if (p90 > RULE.maxUsualGap) return none("normally slow", base);
  if (linkDay && lastN < ord(linkDay) - RULE.dormantBeforeLinkDays) return none("asleep before it was linked", base);
  const needed = Math.max(RULE.mult * p90, longest + 1, credit ? RULE.floorCredit : RULE.floor);
  return { verdict: silence >= needed ? "quiet" : "fine", why: silence >= needed ? "quiet" : "within its rhythm", needed, ...base };
}

// ---- every account and connection
export type QuietItemIn = LinkRow & { demo?: boolean };
export type QuietAccountIn = {
  id: string;
  item_id: string | null;
  name: string;
  custom_name?: string | null;
  mask?: string | null;
  type: string | null;
  current_balance: number | null;
  included: boolean;
  manual?: boolean | null;
  dates: string[]; // days of its rows from the bank (not ones you added), last 180 days or more
};
export type QuietBank = {
  key: string; // the same for one quiet spell, new for the next one
  kind: "account" | "item";
  id: string; // the account's id, or the connection's
  item_id: string;
  bank: string;
  account: string | null;
  days: number;
  usual: number | null;
  title: string;
  text: string;
  path: string;
};

const PATH = "/accounts#quiet";
const every = (n: number) => (n <= 1 ? "every business day" : `every ${n} business days`);
const shortDay = (iso: string, tz?: string | null) => new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: tz ?? "UTC" });

/**
 * The accounts and connections that went quiet, longest silence first. now: ms since epoch. tz: the user's time zone,
 * for the day each bank last synced. settled: no sync is running (true right after the tick's own sync); otherwise a
 * sync in the last 15 minutes may still be going, so the connection check waits.
 */
export function quietBanks({ items, accounts, now, tz, country, settled = false }: {
  items: QuietItemIn[]; accounts: QuietAccountIn[]; now: number; tz?: string | null; country?: string | null; settled?: boolean;
}): QuietBank[] {
  const issue = new Set(linkHealth(items, now).map((i) => i.id)); // a link with its own alert gets only that one
  const byId = new Map(items.map((i) => [i.id, i]));
  const out: QuietBank[] = [];
  const today = todayIn(tz, new Date(now));

  for (const a of accounts) {
    const item = a.item_id ? byId.get(a.item_id) : undefined;
    if (!item || item.demo || a.manual || !a.included || issue.has(item.id)) continue;
    if (a.type !== "depository" && a.type !== "credit") continue; // loans and investments post on their own schedule
    if (a.current_balance == null || Number(a.current_balance) === 0) continue; // closed, emptied or paid off
    if (!item.last_synced_at) continue;
    const syncDay = [todayIn(tz, new Date(item.last_synced_at)), today].sort()[0];
    const linkDay = item.created_at ? todayIn(tz, new Date(item.created_at)) : null;
    const r = rhythm(a.dates, syncDay, linkDay, country, a.type === "credit");
    if (r.verdict !== "quiet") continue;
    const bank = item.institution_name?.trim() || "Your bank";
    const account = `${a.custom_name?.trim() || a.name}${a.mask ? ` ··${a.mask}` : ""}`;
    out.push({
      key: `acct:${a.id}:${r.lastDay}`, kind: "account", id: a.id, item_id: item.id, bank, account, days: r.silence, usual: r.usual,
      title: `${bank} may have gone quiet`,
      text: `${bank} · ${account}: nothing new for ${r.silence} business days; it usually shows something ${every(r.usual ?? 1)}. Open the bank's site to check, or reconnect.`,
      path: PATH,
    });
  }

  // Connections that stopped syncing while the others kept going.
  const synced = items.filter((i) => !i.demo && i.last_synced_at && Number.isFinite(Date.parse(i.last_synced_at)))
    .map((i) => ({ i, at: Date.parse(i.last_synced_at!) }));
  for (const { i, at } of synced) {
    if (issue.has(i.id) || (i.status ?? "ok") !== "ok") continue;
    if (i.created_at && now - Date.parse(i.created_at) < RULE.minLinkDays * DAY) continue;
    const others = synced.filter((o) => o.i.id !== i.id);
    if (!others.length) continue;
    const newest = Math.max(...others.map((o) => o.at));
    if (now - newest > RULE.itemFreshHours * 3600e3) continue; // nothing synced lately: the PC was off, not this bank
    if (!settled && now - newest < RULE.settleMinutes * 60e3) continue; // a sync may still be on its way to this one
    if (newest - at < RULE.itemLagHours * 3600e3) continue;
    const bank = i.institution_name?.trim() || "A bank";
    const days = Math.max(1, Math.floor((now - at) / DAY));
    out.push({
      key: `item:${i.id}:${i.last_synced_at!.slice(0, 10)}`, kind: "item", id: i.id, item_id: i.id, bank, account: null, days, usual: null,
      title: `${bank} stopped syncing`,
      text: `${bank}: hasn't synced since ${shortDay(i.last_synced_at!, tz)}, while your other banks have. Open the bank's site to check, or reconnect.`,
      path: PATH,
    });
  }
  return out.sort((a, b) => b.days - a.days || a.bank.localeCompare(b.bank) || (a.account ?? "").localeCompare(b.account ?? ""));
}
