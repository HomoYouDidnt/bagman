// Run: node src/lib/taper.test.ts
// Every case below is a way a simpler taper went wrong on real spending (the 0.4.6 scope). Sample data only.
import assert from "node:assert/strict";
import { affirmPieces, baseline, classify, ESSENTIAL_KEYS, flexOnly, isCashAdvance, nextSetting, schedule, taper,
  type Fixed, type Piece, type TCat, type TRule, type TStream } from "./taper.ts";

const cat = (id: string, key: string, kind = "spend", essential: boolean | null = ESSENTIAL_KEYS[key] ?? null): TCat => ({ id, key, kind, essential });
const CATS = [cat("fun", "ENTERTAINMENT"), cat("food", "FOOD_AND_DRINK"), cat("groc", "GROCERIES"), cat("bills", "RENT_AND_UTILITIES"),
  cat("fees", "BANK_FEES"), cat("loans", "LOAN_PAYMENTS"), cat("shop", "GENERAL_MERCHANDISE"), cat("xfer", "TRANSFER_OUT", "transfer", null), cat("subs", "SUBSCRIPTION")];
const cats = new Map(CATS.map((c) => [c.id, c]));
const p = (o: Partial<Piece>): Piece => ({ date: "2026-11-10", amount: 20, name: "Corner Arcade", account_type: "depository", category_id: "fun", ...o });
const rule = (o: Partial<TRule>): TRule => ({ match: "", amount_min: null, amount_max: null, ...o });
const none: Fixed[] = [];

// 1. Store before category. A power bill Plaid filed under Entertainment is optional by category alone; a rule
// marking the store essential wins, and the newest rule wins over an older one.
const power = p({ name: "Riverside Power Co", category_id: "fun", amount: 32 });
assert.equal(classify(power, cats, [], {}, none), "flex");
assert.equal(classify(power, cats, [rule({ match: "riverside power", essential: true })], {}, none), "essential");
assert.equal(classify(power, cats, [rule({ match: "riverside", essential: false }), rule({ match: "riverside power", essential: true })], {}, none), "flex");
// A delivery service filed under Groceries: essential by category, optional once a rule says so.
const delivery = p({ name: "Doorstep Grocer", category_id: "groc", amount: 90 });
assert.equal(classify(delivery, cats, [], {}, none), "essential");
assert.equal(classify(delivery, cats, [rule({ match: "doorstep", essential: false })], {}, none), "flex");
// Your pick for a whole category beats its built-in flag; a rule still beats your pick.
assert.equal(classify(p({}), cats, [], { fun: true }, none), "essential");
assert.equal(classify(p({}), cats, [rule({ match: "arcade", essential: false })], { fun: true }, none), "flex");

// 2. Restoring a backup from before 0.4.6 brings built-in categories back with no essential flag: the key's default
// holds, so groceries don't turn optional and dining doesn't turn essential.
const restored = new Map([cat("g2", "GROCERIES", "spend", null), cat("d2", "FOOD_AND_DRINK", "spend", null), cat("mine", "MY_HOBBY", "spend", null)].map((c) => [c.id, c]));
assert.equal(classify(p({ category_id: "g2" }), restored, [], {}, none), "essential");
assert.equal(classify(p({ category_id: "d2" }), restored, [], {}, none), "flex");
assert.equal(classify(p({ category_id: "mine" }), restored, [], {}, none), "flex"); // your own category: optional until you say

// 3. Affirm buys count on the day you buy, at full price; the loan payments that follow don't count again.
const plans = [{ loan_id: "A1", merchant: "Kite Barn", amount: 400, bought: "2026-11-27" }, { loan_id: "A2", merchant: "Mystery", amount: 90, bought: null }];
const ap = affirmPieces(plans);
assert.equal(ap.length, 1, "a plan with no buy date isn't guessed");
assert.deepEqual([ap[0].date, ap[0].amount], ["2026-11-27", 400]);
assert.equal(classify(ap[0], cats, [], {}, none), "flex");
assert.equal(classify(ap[0], cats, [rule({ match: "kite barn", essential: true })], {}, none), "essential");
assert.equal(classify(p({ name: "AFFIRM PAYMENT", category_id: "loans", amount: 50, loan_paid: true }), cats, [], {}, none), "skip");
assert.equal(classify(p({ name: "AFFIRM PAYMENT", category_id: "shop", amount: 50, loan_paid: true }), cats, [], {}, none), "skip", "a matched loan payment never counts, whatever its category");
assert.equal(classify(p({ name: "AFFIRM PAYMENT", category_id: "loans", amount: 50 }), cats, [], {}, none), "essential");
// Counter-example: an unmatched Affirm payment the bank filed under shopping would count the same buy twice (once on
// the buy date, again as each payment). With Affirm buys counted, it's left out; without Affirm mail, it's all there is.
const unmatched = p({ name: "AFFIRM INC PAYMENT", category_id: "shop", amount: 50 });
assert.equal(classify(unmatched, cats, [], {}, none, true), "skip");
assert.equal(classify(unmatched, cats, [], {}, none, false), "flex");
assert.equal(classify(p({ name: "Affirmation Yoga", category_id: "fun" }), cats, [], {}, none, true), "flex", "a store whose name only contains the word");

// 4. Fixed: an optional repeat charge gets a cancel prompt, not a cut. The amount has to match too: a $12 monthly
// charge from a big store mustn't turn every order from it into a subscription.
const fixed: Fixed[] = [{ store: "streamly", amount: 15.99 }, { store: "bigstore", amount: 11.89 }];
assert.equal(classify(p({ name: "Streamly", category_id: "subs", amount: 15.99 }), cats, [], {}, fixed), "fixed");
assert.equal(classify(p({ name: "Bigstore", category_id: "shop", amount: 11.89 }), cats, [], {}, fixed), "fixed");
assert.equal(classify(p({ name: "Bigstore", category_id: "shop", amount: 80 }), cats, [], {}, fixed), "flex");

// 5. Cash advances spend like any optional money even when Plaid files them as a transfer; the interest on them is a
// fee you owe, not a choice this week.
const adv = p({ name: "CASH ADVANCE", account_type: "credit", category_id: "xfer", amount: 200 });
assert.equal(isCashAdvance(adv), true);
assert.equal(classify(adv, cats, [], {}, none), "flex");
const advInterest = p({ name: "Interest on Cash Advances", account_type: "credit", category_id: "fees", amount: 117 });
assert.equal(isCashAdvance(advInterest), false);
assert.equal(classify(advInterest, cats, [], {}, none), "essential");
assert.equal(classify(p({ name: "Card payment", category_id: "xfer", amount: 300 }), cats, [], {}, none), "skip");

// 6. Left out: pending, hidden, one-offs you tag, investment and loan accounts.
for (const x of [p({ pending: true }), p({ ignored: true }), p({ tags: ["One-Off"] }), p({ account_type: "investment" }), p({ account_type: "loan" })])
  assert.equal(classify(x, cats, [], {}, none), "skip");

// 7. Refunds count only against a flex purchase from the same store in the 90 days before. Money back with no
// purchase behind it (an insurance dividend filed as negative spending) isn't spending less.
const rf = [p({ name: "Gamebox", amount: 30, date: "2026-10-01" }), p({ name: "Gamebox", amount: -17, date: "2026-10-20" }),
  p({ name: "Gamebox", amount: -10, date: "2027-02-01" }), p({ name: "Auto Insurance Dividend", category_id: "shop", amount: -358, date: "2026-12-10" })];
const kept = flexOnly(rf, rf.map((x) => classify(x, cats, [], {}, none)));
assert.deepEqual(kept.map((x) => x.amount), [30, -17]);

// 8. The baseline: a trimmed mean of the weeks before the start, scaled to a month. Optional spending swings from
// nothing to double week to week, so the middle week sits below what a normal month costs; the trimmed mean doesn't.
const weeks = [40, 0, 387, 120, 200, 60, 300, 90, 167, 250, 10, 180, 140]; // 13 weeks, oldest first
const start = "2026-12-14";
const wk = weeks.map((a, i) => p({ amount: a, date: new Date(Date.UTC(2026, 11, 14 - 7 * (13 - i))).toISOString().slice(0, 10) }));
const base = baseline(wk, start, "2026-01-01")!;
const trimmed = [...weeks].sort((a, b) => a - b).slice(1, -1);
assert.equal(base, Math.round((trimmed.reduce((s, w) => s + w, 0) / trimmed.length) * (30.44 / 7) * 100) / 100);
const medianMonth = [...weeks].sort((a, b) => a - b)[6] * (30.44 / 7);
assert.ok(base > medianMonth, "the middle week understates a normal month");
// Counter-example: a weekly limit at the middle week marks you over in 6 of these 13 normal weeks.
assert.equal(weeks.filter((w) => w > [...weeks].sort((a, b) => a - b)[6]).length, 6);
assert.equal(baseline(wk, start, "2026-11-30"), null, "under 4 weeks of history: no baseline yet");
// Weeks before your first transaction aren't counted as $0 weeks.
assert.equal(baseline(wk.slice(-6), start, wk.slice(-6)[0].date), (() => { const w = weeks.slice(-6).sort((a, b) => a - b).slice(1, -1); return Math.round((w.reduce((s, x) => s + x, 0) / w.length) * (30.44 / 7) * 100) / 100; })());

// 9. The schedule: the first month is a part month; a month over skips the next cut; the floor stops the dial.
const spend = (month: string, amt: number) => p({ date: `${month}-15`, amount: amt });
let rows = schedule(1000, "steady", 0.5, "2026-12-14", [spend("2026-12", 100), spend("2027-01", 2000), spend("2027-02", 100), spend("2027-03", 100)], "2027-03-20");
assert.deepEqual(rows.map((r) => r.allowance), [Math.round(1000 * 18 / 31 * 100) / 100, 900, 900, 810]);
assert.deepEqual(rows.map((r) => r.held), [false, false, true, false], "January went well over, so February keeps January's allowance");
// A month just over (5%) is the normal swing: the cut goes ahead. Over by 15%: held.
rows = schedule(1000, "steady", 0.5, "2026-01-01", [spend("2026-01", 1050), spend("2026-02", 1040)], "2026-03-31");
assert.deepEqual(rows.map((r) => r.allowance), [1000, 900, 900]);
assert.deepEqual(rows.map((r) => r.held), [false, false, true], "1,050 of 1,000 is noise; 1,040 of 900 is well over");
rows = schedule(1000, "hard", 0.5, "2026-01-01", [], "2026-12-31");
assert.equal(rows.at(-1)!.allowance, 500, "hard stops at the floor");
assert.equal(rows.at(-1)!.floor, true);
assert.ok(rows.every((r) => r.allowance >= 500));
rows = schedule(1000, "gentle", 0.5, "2026-01-01", [], "2026-03-31");
assert.deepEqual(rows.map((r) => r.allowance), [1000, 950, 902.5]);

// 10. The whole card: off shows the baseline and the fixed list; on shows this month's allowance, what's left and a
// weekly pace, with this month's Affirm buys counted.
const streams: TStream[] = [
  { merchant_name: "Streamly", amount: 15.99, frequency: "MONTHLY", category_id: "subs", active: true, is_income: false },
  { merchant_name: "Streamly", amount: 15.99, frequency: "MONTHLY", category_id: "subs", active: true, is_income: false },
  { merchant_name: "Riverside Power Co", amount: 32, frequency: "MONTHLY", category_id: "bills", active: true, is_income: false },
  { merchant_name: "Old Gym", amount: 40, frequency: "MONTHLY", category_id: "fun", active: false, is_income: false },
  // Counter-examples from real data: the bank's category on a repeat charge often disagrees with its charges.
  { merchant_name: "Chatbox", amount: 20, frequency: "MONTHLY", category_id: "xfer", active: true, is_income: false }, // filed as a transfer, charges are fun
  { merchant_name: "Shield Insurance", amount: 120, frequency: "MONTHLY", category_id: "shop", active: true, is_income: false }, // charges are bills
  { merchant_name: "Self Transfer", amount: 400, frequency: "MONTHLY", category_id: "xfer", active: true, is_income: false }, // money moved, not spent
  { merchant_name: "Dusty Club", amount: 9, frequency: "MONTHLY", category_id: "fun", active: true, is_income: false }, // no charge in 3 months
  { merchant_name: "Streamly", amount: 9.99, frequency: "MONTHLY", category_id: "subs", active: true, is_income: false }, // an old price, never charged lately
];
const repeats = [
  p({ date: "2026-12-01", name: "Streamly", category_id: "subs", amount: 15.99 }), p({ date: "2026-11-28", name: "Chatbox", category_id: "fun", amount: 20 }),
  p({ date: "2026-11-30", name: "Shield Insurance", category_id: "bills", amount: 120 }), p({ date: "2026-12-02", name: "Self Transfer", category_id: "xfer", amount: 400 }),
  p({ date: "2026-06-02", name: "Dusty Club", category_id: "fun", amount: 9 }),
];
const input = { today: "2026-12-20", firstDate: "2026-01-01", pieces: [...wk, ...repeats], affirm: [{ loan_id: "K", merchant: "Kite Barn", amount: 60, bought: "2026-12-16" }], cats: CATS, rules: [], streams };
let v = taper({ ...input, setting: { level: "off" } });
assert.equal(v.allowance, null);
// Affirm buys are spending too, so the Kite Barn buy counts toward the baseline when no taper is running.
assert.equal(v.baseline, baseline([...wk, ...affirmPieces(input.affirm)], "2026-12-20", "2026-01-01"));
// The list goes by the charges: a repeat charge is listed when its charges in the last 3 months were optional, whatever
// the bank filed the stream under. Two copies of one stream count once.
assert.deepEqual(v.fixed.items, [{ name: "Chatbox", monthly: 20 }, { name: "Streamly", monthly: 15.99 }]);
assert.equal(v.fixed.total, 35.99);
assert.equal(v.thisMonth.affirm, 60);
v = taper({ ...input, setting: { level: "steady", start: "2026-12-14", floor: 0.5 } });
assert.equal(v.allowance, Math.round(base * 18 / 31 * 100) / 100);
assert.equal(v.spent, 60, "only the Kite Barn buy: the Dec 7 spending came before the Dec 14 start");
assert.equal(v.left, Math.round((v.allowance! - v.spent) * 100) / 100);
assert.equal(v.perWeek, Math.round((Math.max(0, v.left!) / 12) * 7 * 100) / 100);
// Pace: share of the month's allowance by today's share of the days since the start (7 of 18 here), with a tenth of slack.
assert.equal(v.pace, "under");
const paceAt = (amount: number) => taper({ ...input, affirm: [{ loan_id: "K", merchant: "Kite Barn", amount, bought: "2026-12-16" }], setting: { level: "steady", start: "2026-12-14", floor: 0.5 } });
const share = paceAt(1).allowance! * 7 / 18;
assert.equal(paceAt(Math.floor(share * 1.1) - 1).pace, "under", "within the slack");
assert.equal(paceAt(Math.ceil(share * 1.1) + 1).pace, "ahead");
assert.equal(paceAt(Math.ceil(paceAt(1).allowance!) + 1).pace, "over");
assert.equal(paceAt(Math.ceil(paceAt(1).allowance!) + 1).perWeek, 0, "over: no negative weekly pace");
// A start in the future, or a made-up level, is treated as off.
assert.equal(taper({ ...input, setting: { level: "steady", start: "2027-01-01" } }).allowance, null);
assert.equal(taper({ ...input, setting: { level: "wild" as never, start: "2026-12-14" } }).level, "off");

// 11. Changing the speed restarts from today with a fresh baseline; changing the floor or a category keeps the start.
let st = nextSetting(null, { level: "gentle" }, "2026-12-14");
assert.deepEqual([st.level, st.start, st.floor], ["gentle", "2026-12-14", 0.5]);
st = nextSetting(st, { floor: 0.75 }, "2027-01-03");
assert.equal(st.start, "2026-12-14");
st = nextSetting(st, { essential: { fun: true } }, "2027-01-04");
st = nextSetting(st, { essential: { food: false } }, "2027-01-04");
assert.deepEqual(st.essential, { fun: true, food: false });
st = nextSetting(st, { level: "hard" }, "2027-02-01");
assert.equal(st.start, "2027-02-01");
assert.equal(nextSetting(st, { level: "off" }, "2027-03-01").start, null);

console.log("taper ok");
