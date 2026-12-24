// Run: node --no-warnings src/lib/funds.test.ts
// Fund progress, and the counter-examples a simpler version got wrong. Sample data only.
import assert from "node:assert/strict";
import { fundProgress, inOrder, movedThisMonth, suggestFund, type Fund } from "./funds.ts";

const f = (o: Partial<Fund>): Fund => ({ id: o.name ?? "x", name: "Car repair", target: 1000, saved: 0, ...o });

// 1. By hand: saved over target, as a share and what's left.
{
  const [v] = fundProgress([f({ saved: 250 })], new Map());
  assert.equal(v.total, 250);
  assert.equal(v.share, 0.25);
  assert.equal(v.left, 750);
  assert.equal(v.done, false);
}

// 2. Three funds on one $1,500 savings account: shared out in order, never counted three times.
{
  const acct = "sav1";
  const views = fundProgress([
    f({ name: "House repair", target: 2000, sort: 2, account_id: acct }),
    f({ name: "Car repair", target: 1000, saved: 200, sort: 0, account_id: acct }),
    f({ name: "Health emergency", target: 600, sort: 1, account_id: acct }),
  ], new Map([[acct, 1500]]));
  assert.deepEqual(views.map((v) => v.name), ["Car repair", "Health emergency", "House repair"], "your order");
  assert.deepEqual(views.map((v) => v.fromAccount), [800, 600, 100], "what's marked saved comes first, then the account tops it up");
  assert.equal(views.reduce((s, v) => s + v.fromAccount, 0), 1500, "the balance is counted once in all");
  assert.equal(views[0].done, true);
  assert.equal(views[0].total, 1000, "the account never counts past the target");
}

// 3. An overdrawn, unknown or missing account counts nothing.
{
  assert.equal(fundProgress([f({ account_id: "a" })], new Map([["a", -40]]))[0].fromAccount, 0);
  assert.equal(fundProgress([f({ account_id: "a" })], new Map([["a", null]]))[0].fromAccount, 0);
  assert.equal(fundProgress([f({ account_id: "gone" })], new Map())[0].fromAccount, 0);
}

// 4. Marked past the target: shown as is, the bar stops at full.
{
  const [v] = fundProgress([f({ saved: 1300 })], new Map());
  assert.equal(v.total, 1300);
  assert.equal(v.share, 1);
  assert.equal(v.left, 0);
  assert.equal(v.done, true);
}

// 5. Bad numbers from an old row or a typo never make progress negative.
{
  const [v] = fundProgress([f({ saved: -5, target: Number.NaN })], new Map());
  assert.equal(v.total, 0);
  assert.equal(v.share, 0);
  assert.equal(v.done, false);
}

// 6. What went into funds from this month's saved so far: only marks for this month count.
assert.equal(movedThisMonth([f({ saved_month: "2026-12", saved_month_amount: 40 }), f({ saved_month: "2026-12", saved_month_amount: 25.5 }), f({ saved_month: "2026-11", saved_month_amount: 90 }), f({})], "2026-12"), 65.5);
assert.equal(movedThisMonth([], "2026-12"), 0);

// 7. The suggestion skips full funds; none when all are full.
{
  const views = fundProgress([f({ name: "A", saved: 1000, sort: 0 }), f({ name: "B", sort: 1 })], new Map());
  assert.equal(suggestFund(views)?.name, "B");
  assert.equal(suggestFund(fundProgress([f({ saved: 1000 })], new Map())), null);
  assert.equal(suggestFund([]), null);
}

// 8. Order ties fall back to oldest first.
assert.deepEqual(inOrder([f({ name: "New", created_at: "2026-12-20" }), f({ name: "Old", created_at: "2026-11-01" })]).map((x) => x.name), ["Old", "New"]);

// 9. A switched-off account (someone else's, linked in the same Bagman) is never yours: $0 from it, and the view says
//    why. Switched back on, the same balance counts.
{
  const funds = [f({ name: "Roof", account_id: "mom", saved: 100 }), f({ name: "Car", account_id: "mine" })];
  const bal = new Map([["mom", 800], ["mine", 300]]);
  const views = fundProgress(funds, bal, new Set(["mom"]));
  const roof = views.find((v) => v.name === "Roof")!, car = views.find((v) => v.name === "Car")!;
  assert.deepEqual([roof.fromAccount, roof.total, roof.accountOff], [0, 100, true]);
  assert.deepEqual([car.fromAccount, car.accountOff], [300, false]);
  assert.equal(fundProgress(funds, bal).find((v) => v.name === "Roof")!.fromAccount, 800);
  assert.equal(fundProgress([f({ saved: 5 })], new Map(), new Set(["mom"]))[0].accountOff, false, "no account, nothing to switch off");
}

console.log("funds ok");
