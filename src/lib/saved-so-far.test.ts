// Run: node --no-warnings src/lib/saved-so-far.test.ts
// Each case is a way a simpler "saved so far" would mislead. Sample numbers only.
import assert from "node:assert/strict";
import { savedSoFar, toPutAside, EVEN } from "./saved-so-far.ts";

// A $930 usual month in a 31-day month is $30 a day.
const base = { baseline: 930, today: "2026-12-10", spent: 200 };

// 1. No baseline yet (under 4 weeks of history): nothing to compare with, so no number at all.
assert.deepEqual(savedSoFar({ ...base, baseline: null }), { state: "learning" });
assert.deepEqual(savedSoFar({ ...base, baseline: 0 }), { state: "learning" });
assert.deepEqual(savedSoFar({ ...base, baseline: undefined }), { state: "learning" });

// 2. Pro-rated: on day 10 the pace is 10 days of the month ($300), so $200 spent is $100 saved, not $730.
{
  const s = savedSoFar(base);
  assert.equal(s.state, "under");
  if (s.state === "learning") throw new Error();
  assert.equal(s.pace, 300);
  assert.equal(s.saved, 100);
  assert.equal(s.over, 0);
  assert.equal(s.days, 10);
  assert.equal(s.ofDays, 31);
  // $10 a day for a year, never more than 12 usual months.
  assert.equal(s.year, 3652.5);
}

// 3. Day 3 against a fixed baseline: the pace is $90, so $40 spent is $50 under it and $120 is $30 over it.
{
  const s = savedSoFar({ ...base, today: "2026-12-03", spent: 40 });
  assert.equal(s.state, "under");
  if (s.state === "learning") throw new Error();
  assert.equal(s.saved, 50);
  assert.equal(s.year, null, "a year from 3 days is noise");
  const o = savedSoFar({ ...base, today: "2026-12-03", spent: 120 });
  assert.equal(o.state, "over");
  if (o.state === "learning") throw new Error();
  assert.equal(o.saved, 0, "over the pace is never negative savings");
  assert.equal(o.over, 30);
  assert.equal(o.year, null);
}

// 4. A month over the whole baseline: 0 saved, and how far over the pace (not the month) it is.
{
  const s = savedSoFar({ ...base, today: "2026-12-20", spent: 1100 });
  assert.equal(s.state, "over");
  if (s.state === "learning") throw new Error();
  assert.equal(s.saved, 0);
  assert.equal(s.over, 500);
  assert.ok(s.saved >= 0 && s.over >= 0);
}

// 5. On pace, within a dollar: even, nothing saved.
{
  const s = savedSoFar({ ...base, spent: 300 - EVEN / 2 });
  assert.equal(s.state, "even");
  if (s.state === "learning") throw new Error();
  assert.equal(s.saved, 0);
  assert.equal(s.over, 0);
}

// 6. First month of use: history starts on the 15th, so the pace counts from the 15th (6 days on the 20th = $180).
{
  const s = savedSoFar({ ...base, today: "2026-12-20", spent: 80, firstDate: "2026-12-15" });
  if (s.state === "learning") throw new Error();
  assert.equal(s.days, 6);
  assert.equal(s.ofDays, 17);
  assert.equal(s.pace, 180);
  assert.equal(s.saved, 100);
  assert.equal(s.year, null, "under a week counted");
  // A first date in an earlier month changes nothing.
  const t = savedSoFar({ ...base, firstDate: "2026-09-02" });
  if (t.state === "learning") throw new Error();
  assert.equal(t.pace, 300);
}

// 7. The taper switched on mid-month: its spending counts from its start, so the pace does too.
{
  const s = savedSoFar({ ...base, today: "2026-12-24", spent: 100, start: "2026-12-11" });
  if (s.state === "learning") throw new Error();
  assert.equal(s.days, 14);
  assert.equal(s.pace, 420);
  assert.equal(s.saved, 320);
  // A start in a past month paces from the 1st; a start after today is ignored.
  assert.equal((savedSoFar({ ...base, start: "2026-10-01" }) as { pace: number }).pace, 300);
  assert.equal((savedSoFar({ ...base, start: "2026-12-28" }) as { pace: number }).pace, 300);
}

// 8. Refunds made the month negative: saved stops at the pace, it never beats spending nothing.
{
  const s = savedSoFar({ ...base, spent: -60 });
  if (s.state === "learning") throw new Error();
  assert.equal(s.saved, 300);
}

// 9. A year never claims more than 12 usual months, even in February (28 days).
{
  const s = savedSoFar({ baseline: 280, today: "2027-02-28", spent: 0 });
  if (s.state === "learning") throw new Error();
  assert.equal(s.saved, 280);
  assert.equal(s.year, 3360);
}

// 10. Putting it toward a fund: whole dollars, less what already went this month, never below 0.
{
  const s = savedSoFar(base); // $100 saved
  assert.equal(toPutAside(s, 0), 100);
  assert.equal(toPutAside(s, 60), 40, "pressing twice never counts the same money twice");
  assert.equal(toPutAside(s, 150), 0);
  assert.equal(toPutAside(savedSoFar({ ...base, spent: 249.4 }), 0), 50, "whole dollars, rounded down");
  assert.equal(toPutAside(savedSoFar({ ...base, spent: 900 }), 0), 0, "over: nothing to put aside");
  assert.equal(toPutAside({ state: "learning" }, 0), 0);
}

console.log("saved-so-far ok");
