import Link from "next/link";
import { perMonth, type Forecast } from "@/lib/cash-forecast";
import { dateLabel, money0 } from "@/lib/format";

// Calendar: the next 60 days of checking as a line, with the lowest day and, when it dips below zero, the first day short.
export function ForecastCard({ f }: { f: Forecast & { undated?: string[] } }) {
  const W = 600, H = 120, pad = 6;
  const pts = [{ balance: f.start }, ...f.days];
  const hi = Math.max(0, ...pts.map((p) => p.balance)), lo = Math.min(0, ...pts.map((p) => p.balance));
  const y = (v: number) => pad + ((hi - v) / (hi - lo || 1)) * (H - pad * 2);
  const x = (i: number) => (i / (pts.length - 1)) * W;
  const line = pts.map((p, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(p.balance).toFixed(1)}`).join(" ");
  const lowAt = pts.findIndex((p) => "date" in p && p.date === f.low.date);
  const day = (d: string) => dateLabel(d, { month: "short", day: "numeric" });
  return (
    <section className="card p-5 space-y-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <span className="font-medium">Next 60 days in checking</span>
        <span className="text-sm text-muted tabular">{money0(f.start)} now, about {money0(f.end)} on {day(f.days[f.days.length - 1].date)}</span>
      </div>
      {f.short ? (
        <p className="text-sm text-bad" role="status">Checking runs short on {day(f.short.date)}, about {money0(Math.abs(f.short.balance))} under. Lowest is {money0(f.low.balance)} on {day(f.low.date)}.</p>
      ) : (
        <p className="text-sm">Lowest point: {money0(f.low.balance)} on {day(f.low.date)}.</p>
      )}
      <svg viewBox={`0 0 ${W} ${H}`} className="w-full h-28" role="img" aria-label={`Checking over the next 60 days, lowest ${money0(f.low.balance)}`} preserveAspectRatio="none">
        {lo < 0 && <rect x={0} y={y(0)} width={W} height={H - y(0)} className="fill-bad/10" />}
        <line x1={0} x2={W} y1={y(0)} y2={y(0)} className="stroke-line" strokeWidth={1} vectorEffect="non-scaling-stroke" />
        <path d={line} fill="none" className={f.short ? "stroke-bad" : "stroke-ink"} strokeWidth={2} vectorEffect="non-scaling-stroke" />
        {lowAt > 0 && <circle cx={x(lowAt)} cy={y(f.low.balance)} r={4} className={f.short ? "fill-bad" : "fill-ink"} />}
      </svg>
      <p className="text-xs text-muted">
        Over these {f.span} days: {money0(f.bills)} of bills and payments (about {money0(perMonth(f.bills, f.span))} a month) and {money0(f.income)} coming in
        (about {money0(perMonth(f.income, f.span))} a month) from the <Link href="/calendar" className="underline underline-offset-2">calendar</Link>
        {f.perDay > 0 ? <>, plus about {money0(f.perDay)} a day of everyday spending from checking (about {money0(perMonth(f.everyday, f.span))} a month, from your last 8 weeks)</> : null}. Card spending shows up as the card payments.
        {f.undated?.length ? <> {f.undated.join(", ")} {f.undated.length > 1 ? "have" : "has"} no schedule Bagman can read, so {f.undated.length > 1 ? "they're" : "it's"} counted in everyday spending; set one below.</> : null}
      </p>
    </section>
  );
}

// Home: one line, only when checking would run short.
export function ShortWarning({ f }: { f: Forecast | null }) {
  if (!f?.short) return null;
  return (
    <Link href="/calendar" className="card-link px-5 py-3.5 flex items-center justify-between gap-3">
      <span className="min-w-0 text-bad">Checking runs short on {dateLabel(f.short.date, { month: "short", day: "numeric" })}, about {money0(Math.abs(f.short.balance))} under</span>
      <span className="text-sm shrink-0 underline underline-offset-4">See the 60 days</span>
    </Link>
  );
}
