// Paying off every debt at once: each month every minimum is paid, and the extra (plus the minimum of each debt
// already gone) goes to one target. Avalanche targets the highest rate, snowball the smallest balance. Pure, so
// `node src/lib/payoff-plan.test.ts` runs it.
export type PlanDebt = { id: string; name: string; balance: number; apr: number; payment: number };
export type Strategy = "avalanche" | "snowball";
export type PlanResult = {
  strategy: Strategy;
  never: boolean; // the payments never clear everything (or it takes over 50 years)
  months: number; // until the last debt is gone
  interest: number; // total interest from now on
  order: { id: string; name: string; month: number; interest: number }[]; // in the order they're paid off
};

const MAX_MONTHS = 600;

export function rank(debts: PlanDebt[], strategy: Strategy) {
  return [...debts].sort((a, b) =>
    strategy === "avalanche" ? b.apr - a.apr || a.balance - b.balance : a.balance - b.balance || b.apr - a.apr);
}

export function planPayoff(debts: PlanDebt[], extra: number, strategy: Strategy): PlanResult {
  const live = debts.filter((d) => d.balance >= 0.005);
  const left = new Map(live.map((d) => [d.id, d.balance]));
  const paidInt = new Map(live.map((d) => [d.id, 0]));
  const order: PlanResult["order"] = [];
  const budget = live.reduce((s, d) => s + d.payment, 0) + Math.max(0, extra);
  const ranked = rank(live, strategy);
  let month = 0, interest = 0;
  while (order.length < live.length && month < MAX_MONTHS) {
    month++;
    for (const d of live) {
      const b = left.get(d.id)!;
      if (b <= 0) continue;
      const i = (b * d.apr) / 1200;
      left.set(d.id, b + i);
      paidInt.set(d.id, paidInt.get(d.id)! + i);
      interest += i;
    }
    let pot = budget;
    for (const d of live) {
      const b = left.get(d.id)!;
      if (b <= 0) continue;
      const pay = Math.min(d.payment, b, pot);
      left.set(d.id, b - pay);
      pot -= pay;
    }
    for (const d of ranked) {
      if (pot <= 0.005) break;
      const b = left.get(d.id)!;
      if (b <= 0) continue;
      const pay = Math.min(b, pot);
      left.set(d.id, b - pay);
      pot -= pay;
    }
    for (const d of ranked) {
      if (left.get(d.id)! <= 0.005 && !order.some((o) => o.id === d.id)) {
        left.set(d.id, 0);
        order.push({ id: d.id, name: d.name, month, interest: paidInt.get(d.id)! });
      }
    }
  }
  return { strategy, never: order.length < live.length, months: month, interest, order };
}

// Both strategies for the same debts and extra amount.
export function comparePlans(debts: PlanDebt[], extra: number) {
  return { avalanche: planPayoff(debts, extra, "avalanche"), snowball: planPayoff(debts, extra, "snowball") };
}
