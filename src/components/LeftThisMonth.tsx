import { ChevronRight } from "lucide-react";
import Link from "next/link";
import { getUser } from "@/lib/data";
import { loadLeft } from "@/lib/left-this-month-load";
import { dateLabel, money0, plural } from "@/lib/format";

// Home's "Left this month": checking, less bills still due this month and what's owed on cards, plus pay still
// coming, and that spread over the days left as safe to spend a day. The same number the desktop tray and the
// weekly check-in show (loadLeft). Streams in on its own, so it never holds up the rest of Home.
export async function LeftThisMonth({ uid, today }: { uid: string; today: string }) {
  const { supabase } = await getUser();
  const r = await loadLeft(supabase, uid, today).catch(() => null);
  const l = r?.left;
  if (!l) return null;
  const waiting = r.cal.pending.length;
  const month = dateLabel(today, { month: "long" });
  const low = l.left < 0;
  return (
    <Link href="/calendar" className="card-link p-5 flex items-center gap-4">
      <div className="flex-1 min-w-0 space-y-1">
        <span className="block text-sm text-muted">Left this month · {month}</span>
        <span className={`block text-3xl font-semibold tabular tracking-[-0.02em] ${low ? "text-bad" : ""}`}>{money0(l.left)}</span>
        <span className="block text-sm text-muted">
          {low
            ? `Bills, card payments and this month's card spending come to more than your checking and the money coming in.`
            : `Safe to spend: about ${money0(l.perDay)} a day for the ${plural(l.daysLeft, "day")} left, today included.`}
        </span>
        <span className="block text-xs text-muted tabular">
          {money0(l.cash)} in checking
          {l.cards > 0 && ` − ${money0(l.cards)} put on ${plural(l.cardCount, "card")} this month`}
          {l.billCount > 0 && ` − ${money0(l.bills)} for ${plural(l.billCount, "bill")} still due`}
          {l.incomeCount > 0 && ` + ${money0(l.income)} coming in`}
          {l.next && ` · Next: ${l.next.name} ${money0(l.next.amount)} on ${dateLabel(l.next.date, { month: "short", day: "numeric" })}`}
        </span>
        {waiting > 0 && (
          <span className="block text-xs font-medium">
            {waiting === 1 ? "1 repeat payment" : `${waiting} repeat payments`} found. Check {waiting === 1 ? "it" : "them"} on the calendar before {waiting === 1 ? "it counts" : "they count"} here.
          </span>
        )}
      </div>
      <ChevronRight size={18} className="text-muted shrink-0" />
    </Link>
  );
}
