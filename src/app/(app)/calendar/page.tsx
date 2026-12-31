import Link from "next/link";
import { getUser, today as userToday } from "@/lib/data";
import { shiftMonth, stillOwed, type CalEvent } from "@/lib/bills-calendar";
import { loadCalendar } from "@/lib/bills-calendar-load";
import { dateLabel, money, money0, plural, ymd } from "@/lib/format";
import { PlannedMoney, type PlannedRow } from "@/components/PlannedMoney";
import { CalendarReview } from "@/components/CalendarReview";
import { AddOnce, CalendarChange, SetSchedule } from "@/components/CalendarChange";
import { ForecastCard } from "@/components/ForecastCard";
import { loadForecast } from "@/lib/cash-forecast-load";

// Every bill, subscription and loan payment in a month, on a calendar and as a list. Bills come from the recurring
// charges Bagman found; hand-added loans (Affirm and the like) come from their usual day on the Debt page; planned money
// (a roommate's share of a bill) is typed in here.
const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
const WEEK = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

export default async function Calendar({ searchParams }: { searchParams: Promise<{ m?: string }> }) {
  const sp = await searchParams;
  const { supabase, user } = await getUser();
  const uid = user!.id;
  const today = ymd(await userToday());
  const thisMonth = today.slice(0, 7);
  const month = MONTH.test(sp.m ?? "") ? sp.m! : thisMonth;

  const [cal, { data: planRows, error: planErr }, forecast] = await Promise.all([
    loadCalendar(supabase, uid, month, today),
    supabase.from("planned").select("id, name, amount, income, day, note, active").eq("user_id", uid).order("day"),
    month === thisMonth ? loadForecast(supabase, uid, today).catch(() => null) : null,
  ]);
  const plannedRows = ((planRows ?? []) as PlannedRow[]).map((p) => ({ ...p, amount: Number(p.amount) }));

  // A skipped payment stays in view but isn't counted; one already paid counts in the month, not in what's to come.
  const counted = cal.events.filter((e) => !e.skipped);
  const out = counted.filter((e) => e.kind !== "income");
  const total = out.reduce((s, e) => s + e.amount, 0);
  const coming = out.filter((e) => stillOwed(e, today)); // the same rule as Left this month and the forecast
  const toCome = coming.reduce((s, e) => s + e.amount, 0);
  const income = counted.filter((e) => e.kind === "income").reduce((s, e) => s + e.amount, 0);
  const byDay = new Map<string, CalEvent[]>();
  for (const e of cal.events) byDay.set(e.date, [...(byDay.get(e.date) ?? []), e]);

  const [y, m] = month.split("-").map(Number);
  const days = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const lead = new Date(Date.UTC(y, m - 1, 1)).getUTCDay();
  const cells = [...Array(lead).fill(null), ...Array.from({ length: days }, (_, i) => `${month}-${String(i + 1).padStart(2, "0")}`)];
  while (cells.length % 7) cells.push(null);
  const title = dateLabel(`${month}-01`, { month: "long", year: "numeric" });
  const tag = (e: CalEvent) =>
    [e.once ? "One-time" : e.planned ? "Planned" : e.kind === "income" ? "Income" : e.kind === "loan" ? "Loan" : "", e.about && "day estimated from past charges", e.onCard && "on a card", e.note,
      e.movedFrom && `moved from ${dateLabel(e.movedFrom, { month: "short", day: "numeric" })}`].filter(Boolean).join(", ");
  // What you changed on this payment, for "Put it back".
  const changed = (e: CalEvent) => (e.skipped ? "You skipped this one." : e.paid ? "You marked this one paid." : e.movedFrom ? "You moved this one." : undefined);

  return (
    <div className="max-w-5xl space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-xl font-semibold">{title}</h2>
        <div className="flex items-center gap-2">
          <Link scroll={false} href={`/calendar?m=${shiftMonth(month, -1)}`} className="btn !px-3" aria-label="Previous month">&larr;</Link>
          {month !== thisMonth && <Link scroll={false} href="/calendar" className="btn">This month</Link>}
          <Link scroll={false} href={`/calendar?m=${shiftMonth(month, 1)}`} className="btn !px-3" aria-label="Next month">&rarr;</Link>
        </div>
      </div>

      {forecast && <ForecastCard f={forecast} />}
      {cal.pending.length > 0 && <CalendarReview key={cal.pending.map((p) => p.id).join()} items={cal.pending} />}

      <section className="card overflow-hidden">
        {[
          { label: `Bills and payments in ${dateLabel(`${month}-01`, { month: "long" })}`, value: money0(total), sub: plural(out.length, "payment"), good: false },
          ...(month === thisMonth ? [{ label: "Still to come this month", value: money0(toCome), sub: plural(coming.length, "payment"), good: false }] : []),
          ...(income >= 1 ? [{ label: "Income expected", value: money0(income), good: true, sub: "" }] : []),
        ].map((s) => (
          <div key={s.label} className="flex items-center justify-between gap-4 px-6 py-4 border-b border-line last:border-0">
            <span>{s.label}{s.sub && <span className="text-xs text-muted ml-2">{s.sub}</span>}</span>
            <span className={`tabular font-medium ${s.good ? "text-good" : ""}`}>{s.value}</span>
          </div>
        ))}
      </section>

      <section className="card p-3 md:p-4">
        <div className="grid grid-cols-7 gap-1 text-[11px] text-muted text-center pb-1">
          {WEEK.map((w) => <div key={w}>{w}</div>)}
        </div>
        <div className="grid grid-cols-7 gap-1">
          {cells.map((day, i) => {
            if (!day) return <div key={`x${i}`} className="min-h-14 md:min-h-24" />;
            const list = byDay.get(day) ?? [];
            const past = day < today, isToday = day === today;
            return (
              <div key={day} className={`min-h-14 md:min-h-24 rounded-lg border p-1 md:p-1.5 flex flex-col gap-0.5 ${isToday ? "border-ink" : "border-line"} ${past ? "opacity-50" : ""}`}>
                <div className={`text-[11px] tabular ${isToday ? "font-semibold" : "text-muted"}`}>{Number(day.slice(8))}</div>
                <div className="hidden md:flex flex-col gap-0.5">
                  {list.slice(0, 3).map((e) => (
                    <div key={e.key} className="flex justify-between gap-1 text-[11px] leading-tight" title={`${e.name} ${money(e.amount)}`}>
                      <span className="truncate">{e.name}</span>
                      <span className={`tabular shrink-0 ${e.kind === "income" ? "text-good" : ""}`}>{money0(e.amount)}</span>
                    </div>
                  ))}
                  {list.length > 3 && <div className="text-[11px] text-muted">+{list.length - 3} more</div>}
                </div>
                {!!list.length && (
                  <div className="md:hidden flex flex-wrap gap-0.5">
                    {list.map((e) => <span key={e.key} className="size-1.5 rounded-full" style={{ background: e.kind === "income" ? "var(--good)" : e.kind === "loan" ? "var(--bad)" : "var(--chart)" }} />)}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </section>

      <div className="space-y-3">
        <div className="section-label px-1">Day by day</div>
        <section className="card overflow-hidden">
          {cal.events.length ? [...byDay.entries()].map(([day, list]) => (
            <div key={day} className={`px-6 py-3 border-b border-line last:border-0 ${day < today ? "opacity-50" : ""}`}>
              <div className="text-xs text-muted mb-1">{dateLabel(day, { weekday: "short", month: "short", day: "numeric" })}{day === today ? " · today" : ""}</div>
              {list.map((e) => (
                <div key={e.key} className="flex items-baseline justify-between gap-4 text-sm py-0.5">
                  <span className={`truncate ${e.skipped ? "line-through text-muted" : ""}`}>{e.name}{tag(e) && <span className="text-xs text-muted ml-2">{tag(e)}</span>}</span>
                  <span className="flex items-baseline gap-3 shrink-0">
                    {e.item && <CalendarChange e={{ item: e.item, date: e.date, on: e.movedFrom ?? e.date, name: e.name, amount: e.amount, once: e.once ? e.changeId : undefined, changed: changed(e), today }} />}
                    <span className={`tabular font-medium ${e.kind === "income" ? "text-good" : ""} ${e.skipped ? "line-through text-muted" : ""}`}>{e.kind === "income" ? "+" : ""}{money(e.amount)}</span>
                  </span>
                </div>
              ))}
            </div>
          )) : <p className="px-6 py-5 text-sm text-muted">Nothing due this month.</p>}
        </section>
      </div>

      <div className="flex flex-wrap items-center gap-3">
        <AddOnce month={month} />
        {cal.hidden > 0 && <span className="text-xs text-muted">{plural(cal.hidden, "payment")} you hid this month. <Link href="/activity" className="underline">See your changes</Link></span>}
      </div>

      <PlannedMoney rows={plannedRows} missing={!!planErr && /planned/.test(planErr.message)} />

      {cal.noSchedule.length > 0 && (
        <section className="card p-5 space-y-2 text-sm">
          <div className="font-medium">No schedule yet</div>
          <p className="text-xs text-muted">
            {cal.noSchedule.map((n) => `${n.name} (about ${money(n.amount)}${n.last ? `, last ${dateLabel(n.last, { month: "short", day: "numeric" })}` : ""})`).join(", ")}
            {cal.noSchedule.length > 1 ? " repeat" : " repeats"}, but neither the bank nor its own past charges say when, so it isn&apos;t on the calendar and the forecast counts it in everyday spending. Say how often and its next day to put it here.
          </p>
          {cal.noSchedule.map((n) => <SetSchedule key={n.id} id={n.id} name={n.name} today={today} />)}
        </section>
      )}

      <div className="text-xs text-muted space-y-1">
        {cal.noDay.length > 0 && (
          <p>No due day yet for {cal.noDay.map((l) => `${l.name} (${money(l.payment)} a month)`).join(", ")}. Set its usual day on the <Link href="/debt" className="underline">Debt page</Link> to put it here.</p>
        )}
        <p>From the recurring charges on <Link href="/recurring" className="underline">Recurring</Link>, the usual day of your hand-added loans and your planned money. Transfers between your own accounts, interest posted to a card, and charges not seen in a while ({cal.dropped}) are left out. Dates are estimates.</p>
      </div>
    </div>
  );
}
