"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { toast } from "@/components/Toast";
import type { CalPending } from "@/lib/bills-calendar";
import { useMoney } from "@/components/Money";
import { FREQ_LABEL } from "@/lib/format";

// Repeat payments Bagman spotted but hasn't put on the calendar yet. Nothing here counts toward the calendar, Left this
// month or reminders until it's added; "Not a bill" keeps it off for good (Recurring's Show brings it back).
const FROM: Record<CalPending["from"], string> = {
  bagman: "Spotted in your transactions",
  bank: "Your bank flagged it",
  affirm: "From an Affirm email",
};

export function CalendarReview({ items }: { items: CalPending[] }) {
  const { money, dateLabel } = useMoney();
  const router = useRouter();
  const [busy, setBusy] = useState<string | null>(null);
  const [gone, setGone] = useState<Set<string>>(new Set());
  const left = items.filter((i) => !gone.has(i.id));
  if (!left.length) return null;

  async function send(add: boolean, list: CalPending[], key: string) {
    setBusy(key);
    try {
      const r = await fetch("/api/calendar/review", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ add, items: list.map((i) => ({ kind: i.kind, id: i.id })) }),
      });
      if (!r.ok) throw new Error(String(r.status));
      setGone((g) => new Set([...g, ...list.map((i) => i.id)]));
      router.refresh();
    } catch {
      toast("Couldn't save that. Try again.");
    } finally {
      setBusy(null);
    }
  }

  return (
    <section className="card overflow-hidden" aria-label="Repeat payments to review">
      <div className="flex flex-wrap items-center justify-between gap-3 px-6 py-4 border-b border-line">
        <div>
          <h3 className="font-medium">{left.length === 1 ? "1 repeat payment to check" : `${left.length} repeat payments to check`}</h3>
          <p className="text-sm text-muted">These stay off your calendar and Left this month until you add them.</p>
        </div>
        {left.length > 1 && (
          <button className="btn text-xs" disabled={!!busy} onClick={() => send(true, left, "all")}>
            {busy === "all" ? "Adding…" : `Add all ${left.length}`}
          </button>
        )}
      </div>
      {left.map((i) => (
        <div key={i.id} className="flex flex-wrap items-center gap-3 px-6 py-3 border-b border-line last:border-0">
          <div className="flex-1 min-w-0">
            <div className="truncate">
              {i.name}
              <span className={`tabular font-medium ml-2 ${i.income ? "text-good" : ""}`}>{money(i.amount)}</span>
            </div>
            <div className="text-xs text-muted">
              {[
                i.income ? "Income" : null,
                FREQ_LABEL[i.frequency] ?? "Repeats",
                i.next ? `next ${dateLabel(i.next, { month: "short", day: "numeric" })}` : null,
                i.payments_left ? `${i.payments_left} ${i.payments_left === 1 ? "payment" : "payments"} left` : null,
                FROM[i.from],
              ].filter(Boolean).join(" · ")}
            </div>
          </div>
          <div className="flex gap-2">
            <button className="btn text-xs" disabled={!!busy} onClick={() => send(true, [i], i.id)}>Add to calendar</button>
            <button className="btn text-xs" disabled={!!busy} onClick={() => send(false, [i], i.id + ":no")}>Not a bill</button>
          </div>
        </div>
      ))}
    </section>
  );
}
