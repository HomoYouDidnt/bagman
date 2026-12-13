// Run: node src/lib/payoff-plan.test.ts
import assert from "node:assert/strict";
import { payoff } from "./debt.ts";
import { comparePlans, planPayoff, type PlanDebt } from "./payoff-plan.ts";

// One debt with no extra is the same as the single-debt payoff.
const one: PlanDebt[] = [{ id: "a", name: "A", balance: 1000, apr: 12, payment: 100 }];
const single = payoff(1000, 12, 100)!;
const p1 = planPayoff(one, 0, "avalanche");
assert.equal(p1.months, single.months);
assert.ok(Math.abs(p1.interest - single.interest) < 0.01);

// Two debts: avalanche never pays more interest than snowball; extra money finishes sooner.
const two: PlanDebt[] = [
  { id: "card", name: "Card", balance: 5000, apr: 24, payment: 150 },
  { id: "small", name: "Small", balance: 500, apr: 5, payment: 25 },
];
const c = comparePlans(two, 200);
assert.ok(c.avalanche.interest <= c.snowball.interest + 0.01);
assert.equal(c.avalanche.order[0].id, "card");
assert.equal(c.snowball.order[0].id, "small");
assert.ok(planPayoff(two, 200, "avalanche").months < planPayoff(two, 0, "avalanche").months);
// Freed minimums roll over: with rollover, the total is paid off no later than paying each separately.
assert.ok(planPayoff(two, 0, "avalanche").months <= Math.max(payoff(5000, 24, 150)!.months, payoff(500, 5, 25)!.months));

// Payments that don't cover interest: never.
assert.equal(planPayoff([{ id: "x", name: "X", balance: 10000, apr: 30, payment: 100 }], 0, "avalanche").never, true);
// Nothing owed: done at once.
assert.equal(planPayoff([], 100, "snowball").months, 0);
console.log("payoff-plan ok");
