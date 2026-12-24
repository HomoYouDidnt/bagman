// Run: node --no-warnings src/lib/quiet-bank.test.ts
// "A bank went quiet": a connection that says it's fine and stops delivering. Every case it must stay quiet for, a
// true quiet spell, and the counter-examples tried while building it (each says what it checks). Made-up data only.
import assert from "node:assert/strict";
import { bankHolidays, businessDaysBetween, isBusinessDay, quietBanks, rhythm, RULE, type QuietAccountIn, type QuietItemIn } from "./quiet-bank.ts";

const DAY = 864e5;
const add = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);
const wd = (d: string) => new Date(`${d}T00:00:00Z`).getUTCDay();
// Days from..to (inclusive) that pass keep(day, index).
const span = (from: string, to: string, keep: (d: string, i: number) => boolean) => {
  const out: string[] = [];
  for (let d = from, i = 0; d <= to; d = add(d, 1), i++) if (keep(d, i)) out.push(d);
  return out;
};
// Seeded, so a failure repeats.
const rng = (seed: number) => () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
const biz = (d: string) => isBusinessDay(d, "US");

// ---- 1. Holidays are worked out, not listed per year.
assert.equal(isBusinessDay("2026-12-24"), true, "Christmas Eve is a business day");
assert.equal(isBusinessDay("2026-12-25"), false, "Christmas");
assert.equal(isBusinessDay("2026-12-26"), false, "Saturday");
assert.equal(isBusinessDay("2026-11-26"), false, "Thanksgiving 2026, the 4th Thursday");
assert.equal(isBusinessDay("2025-11-27"), false, "Thanksgiving 2025");
assert.equal(isBusinessDay("2026-11-27"), true, "the Friday after Thanksgiving is open");
assert.equal(isBusinessDay("2026-01-19"), false, "MLK Day, 3rd Monday of January");
assert.equal(isBusinessDay("2026-02-16"), false, "Washington's Birthday");
assert.equal(isBusinessDay("2026-05-25"), false, "Memorial Day, last Monday of May");
assert.equal(isBusinessDay("2026-06-19"), false, "Juneteenth");
assert.equal(isBusinessDay("2020-06-19"), true, "no Juneteenth before 2021");
assert.equal(isBusinessDay("2026-07-03"), false, "July 4 on a Saturday also shuts the Friday");
assert.equal(isBusinessDay("2027-07-05"), false, "July 4 on a Sunday moves to Monday");
assert.equal(isBusinessDay("2026-09-07"), false, "Labor Day");
assert.equal(isBusinessDay("2026-10-12"), false, "Columbus Day");
assert.equal(isBusinessDay("2026-11-11"), false, "Veterans Day");
assert.equal(isBusinessDay("2027-12-31"), false, "Jan 1 2028 is a Saturday: Dec 31 2027 counts as shut");
assert.equal(isBusinessDay("2031-11-27"), false, "a year nobody typed in: Thanksgiving 2031");
assert.equal(isBusinessDay("2026-11-26", "NZ"), true, "no Thanksgiving outside the US");
assert.equal(isBusinessDay("2026-04-03", "GB"), false, "Good Friday 2026");
assert.equal(isBusinessDay("2026-04-06", "GB"), false, "Easter Monday 2026");
assert.equal(isBusinessDay("2027-12-27", "AU"), false, "Christmas on a Saturday: Monday off");
assert.equal(isBusinessDay("2027-12-28", "AU"), false, "Boxing Day on a Sunday: Tuesday off");
assert.equal(bankHolidays(2026, "US").size >= 11, true);
assert.equal(businessDaysBetween("2026-12-24", "2026-12-28"), 1, "Thu to Mon over Christmas is one business day");
assert.equal(businessDaysBetween("2026-12-31", "2027-01-04"), 1, "New Year's: Thu to Mon is one business day");
assert.equal(businessDaysBetween("2026-11-25", "2026-11-30"), 2, "Thanksgiving week");
assert.equal(businessDaysBetween("2026-12-18", "2026-12-18"), 0);

// ---- helpers for one account
const TODAY = "2026-12-21"; // a Monday
const now = Date.parse(`${TODAY}T15:00:00Z`);
const daily = (to: string, p = 0.85, seed = 7) => { const r = rng(seed); return span(add(to, -200), to, (d) => biz(d) && r() < p); };
const everyBiz = (to: string) => span(add(to, -200), to, biz);
const item = (o: Partial<QuietItemIn> = {}): QuietItemIn => ({
  id: "i1", institution_name: "Sample Bank", provider: "plaid", status: "ok", error: null,
  last_synced_at: `${TODAY}T14:00:00Z`, created_at: "2026-01-05T12:00:00Z", consent_expires_at: null, ...o,
});
const acct = (dates: string[], o: Partial<QuietAccountIn> = {}): QuietAccountIn => ({
  id: "a1", item_id: "i1", name: "Everyday Checking", mask: "1234", type: "depository", current_balance: 1200, included: true, dates, ...o,
});
const run = (accounts: QuietAccountIn[], items: QuietItemIn[] = [item()], o: { now?: number; settled?: boolean; country?: string } = {}) =>
  quietBanks({ items, accounts, now: o.now ?? now, tz: "America/New_York", country: o.country ?? "US", settled: o.settled ?? true });

// ---- 2. A true quiet spell: an everyday checking account (usual gap 1, p90 2, longest 3, so it needs 6), nothing
//         for 11 business days, synced today.
{
  const dates = daily("2026-12-03"); // last activity Thursday Dec 3
  const r = rhythm(dates, TODAY, "2026-01-05", "US");
  assert.equal(r.verdict, "quiet", JSON.stringify(r));
  assert.ok(r.p90! <= 3, "an everyday account");
  const q = run([acct(dates)]);
  assert.equal(q.length, 1);
  assert.equal(q[0].kind, "account");
  assert.equal(q[0].text, `Sample Bank · Everyday Checking ··1234: nothing new for ${r.silence} business days; it usually shows something every business day. Open the bank's site to check, or reconnect.`);
  assert.equal(q[0].path, "/accounts#quiet");
  assert.equal(q[0].key, `acct:a1:${r.lastDay}`);
  assert.equal(r.silence, businessDaysBetween(r.lastDay!, "2026-12-20"), "counts full business days, not today");
}

// ---- 3. Inside its rhythm: the same account, three quiet business days. Nothing.
assert.equal(run([acct(daily("2026-12-16"))]).length, 0);

// ---- 4. A normally slow bank that posts twice a week (Tue, Fri): six quiet business days is its normal; 12 isn't.
{
  const twice = (to: string) => span(add(to, -200), to, (d) => (wd(d) === 2 || wd(d) === 5) && biz(d));
  const slowFine = rhythm(twice("2026-12-11"), TODAY, null, "US"); // Fri Dec 11: 6 business days
  assert.equal(slowFine.verdict, "fine", JSON.stringify(slowFine));
  assert.ok(slowFine.needed! >= 9, "3 x its usual gap of 3");
  const slowQuiet = rhythm(twice("2026-12-01"), TODAY, null, "US");
  assert.equal(slowQuiet.verdict, "quiet", JSON.stringify(slowQuiet));
}

// ---- 5. A savings account with monthly interest only: six or so days a year. Never judged, however long.
{
  const interest = span("2025-12-01", "2026-11-30", (d) => d.endsWith("-30") || d === "2026-02-28");
  assert.equal(rhythm(interest, TODAY, null, "US").verdict, "unknown");
  assert.equal(run([acct(interest, { name: "Savings", current_balance: 5000 })]).length, 0);
  assert.equal(run([acct(interest.slice(0, 5), { name: "Savings" })]).length, 0, "even after 3 months of nothing");
  // monthly interest plus a transfer every three weeks: still too slow to judge
  const r = rng(3);
  const sav = [...interest, ...span("2026-06-01", "2026-12-01", (_d, i) => i % 21 === 0 && r() < 2)];
  assert.equal(rhythm(sav, TODAY, null, "US").why, "normally slow");
}

// ---- 6. A card unused for weeks.
{
  const card = (dates: string[], o: Partial<QuietAccountIn> = {}) => acct(dates, { id: "c1", name: "Rewards Card", type: "credit", current_balance: 250, ...o });
  // paid off and put away: a zero balance has nothing to show
  assert.equal(run([card(daily("2026-11-02"), { current_balance: 0 })]).length, 0);
  // used every day, put down for 8 business days with a balance: a card's floor is 10, so nothing yet
  assert.equal(run([card(daily("2026-12-09"))]).length, 0);
  assert.equal(rhythm(daily("2026-12-09"), TODAY, null, "US", true).needed, RULE.floorCredit);
  // a card used once every three weeks or so: never judged on short silences
  const rare = span(add(TODAY, -178), "2026-12-01", (_d, i) => i % 30 === 0 || i % 30 === 8);
  assert.ok(rare.length >= RULE.minActiveDays);
  assert.equal(rhythm(rare, TODAY, null, "US", true).why, "normally slow");
  assert.equal(run([card(rare)]).length, 0);
  // an everyday card with a balance, silent three weeks: no purchase, no payment, no interest. Flagged (counter-example
  // kept on purpose: Bagman can't tell this from a feed that stopped, so it asks you to look at the bank's site).
  assert.equal(run([card(daily("2026-11-27"))]).length, 1);
}

// ---- 7. Holiday weeks: an everyday account over Christmas and New Year, measured in business days.
{
  const xmasItem = item({ last_synced_at: "2026-12-28T14:00:00Z" });
  const xNow = Date.parse("2026-12-28T15:00:00Z");
  // nothing Thu Dec 24 to Sun Dec 27: four calendar days, one business day
  assert.equal(run([acct(everyBiz("2026-12-23"))], [xmasItem], { now: xNow }).length, 0);
  // the strictest account (something every business day, needs 5): last on Thu Dec 31, synced Mon Jan 4
  const jan = item({ last_synced_at: "2027-01-04T14:00:00Z" });
  const jNow = Date.parse("2027-01-04T15:00:00Z");
  assert.equal(run([acct(everyBiz("2026-12-31"))], [jan], { now: jNow }).length, 0, "Dec 31 to Jan 4: New Year's Day doesn't count");
  assert.equal(rhythm(everyBiz("2026-12-31"), "2027-01-04", null, "US").silence, 0);
  // Thanksgiving: Wednesday to Monday
  const tg = item({ last_synced_at: "2026-11-30T14:00:00Z" });
  assert.equal(run([acct(everyBiz("2026-11-25"))], [tg], { now: Date.parse("2026-11-30T15:00:00Z") }).length, 0);
  // and the history's own holiday gaps (Thanksgiving, Christmas) never stretch "usual"
  const r = rhythm(everyBiz("2027-01-04"), "2027-01-05", null, "US");
  assert.equal(r.p90, 1);
  assert.equal(r.longest, 1, "a holiday isn't a gap in business days");
}

// ---- 8. The PC was off. Silence runs to the day the bank last synced, never to today.
{
  const dates = everyBiz("2026-12-10");
  // off since Dec 10, the page opened before the first sync back: link-health says "hasn't synced" (its own alert)
  const off = item({ last_synced_at: "2026-12-10T22:00:00Z" });
  assert.equal(run([acct(dates)], [off]).length, 0);
  // the same with only 2 days off (no stale link yet): judged up to Dec 10, so nothing
  assert.equal(run([acct(dates)], [off], { now: Date.parse("2026-12-12T15:00:00Z") }).length, 0);
  // the first sync back brings in what the bank posted meanwhile (the usual case): nothing
  assert.equal(run([acct(everyBiz("2026-12-18"))]).length, 0);
  // the first sync back brings nothing: now it's judged, and 7 quiet business days on an every-day account is quiet
  const r = rhythm(dates, TODAY, null, "US");
  assert.equal(r.silence, 6);
  assert.equal(r.verdict, "quiet");
  assert.equal(run([acct(dates)]).length, 1);
}

// ---- 9. A brand-new link.
{
  const history = everyBiz("2026-12-01"); // two years backfilled, last posting three weeks ago
  // linked 3 days ago
  assert.equal(run([acct(history)], [item({ created_at: "2026-12-18T12:00:00Z" })]).length, 0);
  assert.equal(rhythm(history, TODAY, "2026-12-18", "US").why, "new link");
  // linked 10 days ago, but the account was already asleep then: not news
  assert.equal(run([acct(history)], [item({ created_at: "2026-12-11T12:00:00Z" })]).length, 0);
  assert.equal(rhythm(history, TODAY, "2026-12-11", "US").why, "asleep before it was linked");
  // only 30 days of history came in (a new link's first pull): too short to judge
  assert.equal(rhythm(everyBiz("2026-12-01").filter((d) => d >= "2026-11-01"), TODAY, null, "US").why, "history too short");
}

// ---- 10. Closed, switched off, added by hand, loans and investments: never.
{
  const dates = everyBiz("2026-12-01");
  assert.equal(run([acct(dates, { current_balance: 0 })]).length, 0, "closed (zero balance)");
  assert.equal(run([acct(dates, { current_balance: null })]).length, 0, "no balance at all");
  assert.equal(run([acct(dates, { included: false })]).length, 0, "switched off");
  assert.equal(run([acct(dates, { manual: true })]).length, 0, "added by you");
  assert.equal(run([acct(dates, { item_id: null })]).length, 0, "no connection");
  assert.equal(run([acct(dates, { type: "loan" })]).length, 0, "a loan");
  assert.equal(run([acct(dates, { type: "investment" })]).length, 0, "an investment account");
  assert.equal(run([acct(dates)], [item({ demo: true })]).length, 0, "the made-up bank");
}

// ---- 11. A link that already has its own alert gets only that one.
{
  const dates = everyBiz("2026-12-01");
  assert.equal(run([acct(dates)], [item({ status: "ITEM_LOGIN_REQUIRED" })]).length, 0, "sign-in needed");
  assert.equal(run([acct(dates)], [item({ status: "INSTITUTION_DOWN" })]).length, 0, "the bank is down");
  assert.equal(run([acct(dates)], [item({ status: "SOMETHING_ELSE", error: "boom" })]).length, 0, "broken");
  assert.equal(run([acct(dates)], [item({ consent_expires_at: "2026-12-24T00:00:00Z" })]).length, 0, "permission ending");
  assert.equal(run([acct(dates)]).length, 1, "and the same account on a healthy link is flagged");
}

// ---- 12. Connections: one stopped while the others kept syncing.
{
  const a = item({ id: "iA", institution_name: "First Sample", last_synced_at: new Date(now - 3600e3).toISOString() });
  const b = (h: number, o: Partial<QuietItemIn> = {}) => item({ id: "iB", institution_name: "Second Sample", last_synced_at: new Date(now - h * 3600e3).toISOString(), ...o });
  let q = run([], [a, b(30)]);
  assert.equal(q.length, 1);
  assert.equal(q[0].kind, "item");
  assert.equal(q[0].bank, "Second Sample");
  assert.match(q[0].text, /^Second Sample: hasn't synced since Dec 20, while your other banks have\. Open the bank's site to check, or reconnect\.$/);
  assert.equal(run([], [a, b(10)]).length, 0, "10 hours behind: a sync or two, not a problem");
  assert.equal(run([], [a, b(80)]).length, 0, "3+ days: link-health's own 'hasn't synced' covers it");
  assert.equal(run([], [b(30)]).length, 0, "no other connection to compare with");
  assert.equal(run([], [a, b(30, { status: "ITEM_LOGIN_REQUIRED" })]).length, 0, "its own sign-in alert");
  assert.equal(run([], [a, b(30, { demo: true })]).length, 0, "the made-up bank never syncs");
  assert.equal(run([], [a, b(30, { created_at: new Date(now - 2 * DAY).toISOString() })]).length, 0, "a new link");
  // PC off: the other one last synced 2 days ago too, so nothing has been syncing
  const old = item({ id: "iA", last_synced_at: new Date(now - 40 * 3600e3).toISOString() });
  assert.equal(run([], [old, b(70)]).length, 0, "the PC was off");
  // A sync is running (the page opened mid-sync): the first bank synced 5 minutes ago, the second is next in line
  const justNow = item({ id: "iA", last_synced_at: new Date(now - 5 * 60e3).toISOString() });
  assert.equal(run([], [justNow, b(30)], { settled: false }).length, 0, "mid-sync on the page");
  assert.equal(run([], [justNow, b(30)], { settled: true }).length, 1, "after the tick's own sync has finished");
  q = run([], [a, b(30)], { settled: false });
  assert.equal(q.length, 1, "an hour after the last sync, nothing is running");
}

// ---- 13. A quiet spell keeps one key; the next spell gets a new one.
{
  const one = run([acct(everyBiz("2026-12-03"))]);
  const later = run([acct(everyBiz("2026-12-03"))], [item({ last_synced_at: "2026-12-22T14:00:00Z" })], { now: Date.parse("2026-12-22T15:00:00Z") });
  assert.equal(one[0].key, later[0].key, "same spell, same key");
  assert.ok(later[0].days > one[0].days);
  const next = run([acct([...everyBiz("2026-12-03"), "2026-12-04"].filter((d) => d <= "2026-12-04"))]);
  assert.equal(next.length, 1);
  assert.notEqual(next[0].key, one[0].key, "new activity, new spell");
}

// ---- 14. Counter-example hunt. Each line is a way the rule could be wrong, and what it does.
{
  // a) one long trip in its history (25 business days of nothing in the summer): its own longest wait says that
  //    happens, so 15 quiet business days now isn't news.
  const trip = everyBiz("2026-12-01").filter((d) => d < "2026-07-01" || d > "2026-08-05");
  const t = rhythm(trip, TODAY, null, "US");
  assert.ok(t.longest! >= 24);
  assert.equal(t.verdict, "fine", JSON.stringify(t));
  // b) a card only used on weekends (dated Saturday): usual gap 5 business days, needs 15, so a skipped weekend is fine
  const weekends = span(add(TODAY, -200), "2026-12-12", (d) => wd(d) === 6);
  const w = rhythm(weekends, TODAY, null, "US", true);
  assert.ok(w.verdict === "fine" && w.needed! >= 15, JSON.stringify(w));
  // c) a pending charge dated tomorrow (a time zone ahead of the bank): counts as today, not dropped
  assert.equal(rhythm([...everyBiz("2026-12-01"), "2026-12-22"], TODAY, null, "US").silence, 0);
  // d) the same day twice (pending and posted) and a nonsense date: counted once, ignored
  assert.equal(rhythm([...everyBiz("2026-12-18"), "2026-12-18", "not a date"], TODAY, null, "US").verdict, "fine");
  // e) the bank's clock says a sync day after today (a wrong PC clock): judged up to today, no further
  const ahead = item({ last_synced_at: "2026-12-30T14:00:00Z" });
  assert.equal(run([acct(everyBiz("2026-12-14"))], [ahead]).length, 0);
  // f) the sync happened late at night: 03:00 UTC on Dec 22 is still Dec 21 in New York
  const late = item({ last_synced_at: "2026-12-22T03:00:00Z" });
  assert.equal(run([acct(everyBiz("2026-12-18"))], [late], { now: Date.parse("2026-12-22T04:00:00Z") }).length, 0);
  // g) a payroll-only account (paid every other Friday, a couple of bills): usual gap up to 10, needs 30; three weeks
  //    of nothing is two missed paydays at most, which is still within 3x its rhythm.
  const r = rng(11);
  const pay = span(add(TODAY, -200), "2026-11-27", (d, i) => (wd(d) === 5 && Math.floor(i / 7) % 2 === 0) || (biz(d) && r() < 0.12));
  const pr = rhythm(pay, TODAY, null, "US");
  assert.ok(pr.verdict !== "quiet", JSON.stringify(pr));
  // h) outside the US: Thanksgiving is an ordinary day, so a gap over it counts
  assert.equal(businessDaysBetween("2026-11-25", "2026-11-30", "NZ"), 3);
  // i) several at once come longest first
  const two = run([acct(everyBiz("2026-12-03"), { id: "a1", name: "B" }), acct(everyBiz("2026-11-20"), { id: "a2", name: "A" })]);
  assert.deepEqual(two.map((x) => x.id), ["a2", "a1"]);
  // j) a bank with no name still reads as a sentence
  assert.match(run([acct(everyBiz("2026-12-03"))], [item({ institution_name: null })])[0].text, /^Your bank · Everyday Checking/);
  // k) an account you renamed is called by your name
  assert.match(run([acct(everyBiz("2026-12-03"), { custom_name: "Bills", mask: null })])[0].text, /^Sample Bank · Bills: /);
}

console.log("quiet-bank: ok");
