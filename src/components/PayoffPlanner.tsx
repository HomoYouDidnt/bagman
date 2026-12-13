"use client";

import { useEffect, useMemo, useState } from "react";
import { useMoney } from "@/components/Money";
import { monthsAfter } from "@/lib/debt";
import { readSaved } from "@/lib/saved-local";
import { comparePlans, planPayoff, type PlanDebt, type PlanResult } from "@/lib/payoff-plan";

const KEY = "bagman:payoff-extra";
const span = (m: number) => (m < 12 ? `${m} mo` : `${Math.floor(m / 12)} yr${m % 12 ? ` ${m % 12} mo` : ""}`);

// Every debt with a rate and a monthly payment, paid off together: avalanche (highest rate first) next to snowball
// (smallest balance first), for an extra amount a month on top of the minimums. The extra stays in this browser.
export function PayoffPlanner({ debts, skipped, today }: { debts: PlanDebt[]; skipped: string[]; today: string }) {
  const { money0, dateLabel, symbol } = useMoney();
  const [extra, setExtra] = useState("");
  useEffect(() => { try { setExtra(readSaved(KEY) ?? ""); } catch {} }, []);
  const n = Math.max(0, Number(extra) || 0);
  const plans = useMemo(() => comparePlans(debts, n), [debts, n]);
  const base = useMemo(() => planPayoff(debts, 0, "avalanche"), [debts]);
  const when = (m: number) => dateLabel(`${monthsAfter(today, m)}-01`, { month: "short", year: "numeric" });
  const best = plans.avalanche.interest <= plans.snowball.interest ? plans.avalanche : plans.snowball;
  const gap = Math.abs(plans.avalanche.interest - plans.snowball.interest);
  if (debts.length < 2) return null;

  const col = (p: PlanResult, title: string, sub: string) => (
    <div className={`rounded-xl border p-4 space-y-3 ${p === best && gap >= 1 ? "border-ink" : "border-line"}`}>
      <div>
        <div className="font-medium">{title}</div>
        <div className="text-xs text-muted">{sub}</div>
      </div>
      {p.never ? <p className="text-sm text-bad">These payments don&apos;t clear everything. Add more a month.</p> : (
        <>
          <div className="flex justify-between gap-3 text-sm"><span>Debt-free</span><span className="font-medium tabular">{when(p.months)} ({span(p.months)})</span></div>
          <div className="flex justify-between gap-3 text-sm"><span>Interest still to pay</span><span className="font-medium tabular text-bad">{money0(p.interest)}</span></div>
          <ol className="text-sm space-y-1 border-t border-line pt-3">
            {p.order.map((o, i) => (
              <li key={o.id} className="flex justify-between gap-3">
                <span className="truncate"><span className="text-muted tabular mr-1.5">{i + 1}.</span>{o.name}</span>
                <span className="tabular text-muted shrink-0">{when(o.month)}</span>
              </li>
            ))}
          </ol>
        </>
      )}
    </div>
  );

  return (
    <div className="space-y-3">
      <div className="section-label px-1">Payoff plan</div>
      <section className="card p-5 md:p-6 space-y-4">
        <div className="flex flex-wrap items-end justify-between gap-4">
          <label className="space-y-1 text-xs text-muted block">Extra each month, on top of every minimum
            <span className="flex items-center border border-line rounded-xl px-3 h-10 bg-surface focus-within:border-ink w-40">
              <span className="text-sm text-muted mr-1">{symbol}</span>
              <input inputMode="decimal" value={extra} placeholder="0" aria-label="Extra each month"
                onChange={(e) => { const v = e.target.value.replace(/[^\d.]/g, ""); setExtra(v); try { localStorage.setItem(KEY, v); } catch {} }}
                className="w-full text-sm text-ink tabular outline-none bg-transparent" />
            </span>
          </label>
          {n >= 1 && !base.never && !best.never && (
            <p className="text-sm">{money0(n)} more a month: debt-free <span className="font-medium">{span(base.months - best.months)} sooner</span>, <span className="font-medium">{money0(base.interest - best.interest)}</span> less interest.</p>
          )}
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          {col(plans.avalanche, "Avalanche", "Highest rate first. Least interest.")}
          {col(plans.snowball, "Snowball", "Smallest balance first. Quicker wins.")}
        </div>
        <p className="text-xs text-muted">
          {gap < 1 ? "For your debts the order barely matters: both cost the same. The extra amount is what moves the date." : `Avalanche saves ${money0(gap)} over snowball.`}
          {" "}When a debt is paid off, its payment moves to the next one.
          {skipped.length > 0 && ` Left out until they have a rate and a monthly payment: ${skipped.join(", ")}.`}
        </p>
      </section>
    </div>
  );
}
