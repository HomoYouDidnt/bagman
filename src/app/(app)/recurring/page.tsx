import { EmptyBank } from "@/components/EmptyBank";
import Link from "next/link";
import type { ReactNode } from "react";
import { loadCalendar } from "@/lib/bills-calendar-load";
import { AskButton } from "@/components/Assistant";
import { BillAdvice, billName, CARD_NOTE, loadBills } from "@/components/BillsOnCards";
import { Merchant } from "@/components/Merchant";
import { CancelActions } from "@/components/CancelActions";
import { RecurringToggle } from "@/components/RecurringToggle";
import { ActButton } from "@/components/ActButton";
import { SubscriptionAlerts } from "@/components/SubscriptionAlerts";
import { allRows, getUser, today as userToday } from "@/lib/data";
import { dayLabel, FREQ_LABEL, FREQ_PER_MONTH, money, plural, ymd } from "@/lib/format";
import { isStale } from "@/lib/recurring-find";
import { categoryOf, isEnded, negotiable, perMonthCharges, streamKind, subscriptionAlerts, type Charge, type StreamKind } from "@/lib/subscriptions";

type Stream = {
  id: string;
  merchant_name: string;
  frequency: string;
  average_amount: number;
  last_date: string | null;
  vouched?: boolean;
  guessed?: boolean; // the bank gave no schedule; Bagman read it from the charges (0056), so the day is an estimate
  next_date: string | null;
  is_income: boolean;
  active: boolean;
  category: { key: string; label: string; color: string; icon: string } | null;
  ended_on: string | null;
};
type Row = Stream;

export default async function Recurring({ searchParams }: { searchParams: Promise<{ tab?: string }> }) {
  const { tab } = await searchParams;
  const all = tab === "all";
  const { supabase, user } = await getUser();
  const uid = user!.id;
  const now = await userToday();
  const today = ymd(now);
  // Own streams and charges only; a partner's shared recurring charges are not yours to pay or cancel.
  const SEL = "id, merchant_name, frequency:home_frequency, average_amount:home_average, last_date, vouched:home_vouched, guessed:home_guessed, next_date:home_next, is_income, active:home_active, ended_on, category:home_category(key, label, color, icon)";
  const q = (cols: string) => supabase.from("recurring").select(cols).eq("user_id", uid).eq("home_tracked", true).neq("status", "TOMBSTONED").order("home_next", { ascending: true, nullsFirst: false });
  const { data, error } = await q(SEL);
  if (error) throw new Error(error.message);
  // Your amount, schedule and next date already win over the bank's (home_*); a cancel covers every copy with that name.
  const rows = ((data ?? []) as unknown as Row[]).map((r) => ({ ...r, average_amount: Number(r.average_amount), ended_on: r.ended_on ?? null }));
  const endedName = new Map(rows.filter((r) => r.ended_on).map((r) => [`${r.merchant_name.toLowerCase()}|${r.is_income}`, r.ended_on!]));
  const endOf = (r: Stream) => endedName.get(`${r.merchant_name.toLowerCase()}|${r.is_income}`) ?? null;
  const cancelled = [...new Map(rows.filter((r) => isEnded({ ended_on: endOf(r) }, today)).map((r) => [r.merchant_name.toLowerCase(), { ...r, ended_on: endOf(r) }])).values()];
  const withEnds = rows.map((r) => ({ ...r, ended_on: endOf(r) }));
  const streams: Stream[] = withEnds.filter((r) => !isEnded(r, today));
  if (!streams.length) {
    // every account: only whether a bank is linked yet
    const { count } = await supabase.from("accounts").select("id", { count: "exact", head: true }).eq("user_id", uid).neq("type", "investment");
    if (!count) return <EmptyBank title="See your subscriptions and bills" body="Link a bank and Bagman finds charges that repeat, what they cost a month and when each is due." />;
  }
  const since = ymd(new Date(now.getTime() - 400 * 864e5));
  const [cardBills, logoRows, txns] = await Promise.all([
    loadBills(),
    streams.length
      ? allRows<{ merchant_name: string | null; logo_url: string }>((f, t) =>
          // every account: logos only
          supabase.from("transactions").select("merchant_name, logo_url").eq("user_id", uid).in("merchant_name", [...new Set(streams.map((s) => s.merchant_name))]).not("logo_url", "is", null).order("id").range(f, t))
      : [],
    allRows<Charge>((f, t) => supabase.from("transactions").select("merchant_name, name, amount, date, plaid_category").eq("user_id", uid).eq("tracked", true).gt("amount", 0).gte("date", since).order("id").range(f, t)),
  ]);
  const logos = new Map(logoRows.map((r) => [r.merchant_name, r.logo_url]));
  // What each stream is, decided once (lib/subscriptions streamKind), and whether it has stopped.
  const kinds = new Map(streams.map((s) => [s.id, streamKind({ ...s, category: s.category ?? null }, txns)]));
  const kindOf = (s: Stream) => kinds.get(s.id)!;
  const live = streams.filter((s) => !isStale(s.last_date, s.frequency, today, s.vouched));
  const alerts = subscriptionAlerts([...live, ...withEnds.filter((r) => r.ended_on)], txns);
  const advice = new Map(cardBills.items.map((x) => [x.r.id, x]));
  const switchable = cardBills.items.filter((x) => x.gainMine >= 1);
  const cardGain = switchable.reduce((t, x) => t + x.gainMine, 0);
  const ctx: RowCtx = { logos, txns, state: user?.user_metadata?.profile?.state, advice, money: cardBills.money, kindOf };

  // Same count the calendar shows (it leaves out transfers, stopped charges and a loan's own bank rows).
  const waiting = (await loadCalendar(supabase, uid, today.slice(0, 7), today).catch(() => null))?.pending.length ?? 0;
  const visible = live.filter((s) => (all ? true : s.active && !s.is_income && (!s.next_date || s.next_date >= today)));
  const of = (...k: StreamKind[]) => visible.filter((s) => k.includes(kindOf(s)));
  // Only a purchase from a merchant is a subscription. Loans, card payments and pay-over-time plans sit with bills;
  // card interest and fees are what a debt costs, shown on their own with the way out (Debt), never a Cancel button.
  const subs = of("subscription");
  const bills = of("bill", "debt");
  const costs = of("interest", "fee");
  const transfers = of("transfer");
  const income = of("income");
  // A card payment is the card's statement: the charges on it are already their own streams, so adding the payment
  // would count them twice (perMonthCharges in lib/subscriptions; its test pins this).
  const charges = perMonthCharges(live.filter((s) => s.active), kindOf);
  const monthly = charges.reduce((t, b) => t + b.average_amount * (FREQ_PER_MONTH[b.frequency] ?? 0), 0);

  return (
    <div className="grid grid-cols-1 gap-6 @5xl:grid-cols-[1.6fr_1fr] items-start">
      <div className="space-y-6">
        <div className="pill-tabs">
          <Link scroll={false} href="/recurring" className={`pill-tab !py-1 !px-3 ${all ? "" : "pill-tab-active"}`}>Upcoming</Link>
          <Link scroll={false} href="/recurring?tab=all" className={`pill-tab !py-1 !px-3 ${all ? "pill-tab-active" : ""}`}>All recurring</Link>
        </div>
        {waiting > 0 && (
          <Link href="/calendar" className="card-link px-5 py-3 block text-sm">
            {waiting === 1 ? "1 new repeat payment is" : `${waiting} new repeat payments are`} waiting on the calendar for you to add or skip.
          </Link>
        )}
        <SubscriptionAlerts alerts={alerts} />
        <Section ctx={ctx} title="Subscriptions" rows={subs} empty="You have no subscriptions yet. Bagman spots them after a charge repeats a few times." />
        <Section ctx={ctx} title="Bills & Utilities" rows={bills} empty="You have no bills & utilities yet." />
        {!!costs.length && (
          <Section ctx={ctx} title="Interest & fees" rows={costs} empty=""
            note={<>What your cards and accounts charge you. Paying the balance down is how these stop: <Link href="/debt" className="underline underline-offset-2">see Debt</Link>.</>} />
        )}
        {all && !!transfers.length && <Section ctx={ctx} title="Transfers" rows={transfers} empty="" />}
        {all && <Section ctx={ctx} title="Income" rows={income} empty="No recurring income found yet." />}
        {!!cancelled.length && (
          <div className="space-y-3">
            <div className="section-label px-1">Cancelled</div>
            <p className="text-sm text-muted px-1">You said these ended. They&apos;re off the calendar, the forecast and your totals, and Bagman tells you if one charges again.</p>
            <section className="card overflow-hidden">
              {cancelled.map((s) => (
                <div key={s.id} className="flex items-center gap-4 px-6 py-3 border-b border-line last:border-0">
                  <div className="flex-1 min-w-0">
                    <div className="truncate">{billName(s.merchant_name)}</div>
                    <div className="text-xs text-muted">Cancelled {dayLabel(s.ended_on!)}</div>
                  </div>
                  <span className="tabular text-muted">{money(s.average_amount)}</span>
                  <ActButton action="recurring.restore" args={{ stream: s.id }} className="btn text-xs">It&apos;s back</ActButton>
                </div>
              ))}
            </section>
          </div>
        )}
      </div>

      <div className="space-y-6">
        <section className="card p-6">
          <div className="section-label">Per month</div>
          <div className="figure mt-2">{money(monthly)}</div>
          <p className="text-sm text-muted mt-1">across {plural(charges.length, "recurring charge")}</p>
        </section>
        {cardBills.country.cards && !!cardBills.items.length && (
          <section className="card p-6 space-y-2">
            <div className="section-label">Earn more on these</div>
            {cardGain >= 1
              ? <p>Paying {switchable.length === 1 ? "one of these" : `${switchable.length} of these`} with a card you already have earns about <span className="font-medium tabular">{cardBills.money(cardGain)} a year</span> back.</p>
              : <p>Nothing to switch to a card you already have.</p>}
            <p className="text-xs text-muted">{CARD_NOTE}</p>
          </section>
        )}
        <section className="rounded-3xl bg-plum text-white border border-white/10 p-6 space-y-3">
          <div className="text-lg font-semibold">Looking to cancel a subscription?</div>
          <p className="text-sm text-white/75">Ask Bagman AI which ones you barely use and how to cancel each one.</p>
          <AskButton q="Which of my subscriptions should I cancel, and how do I cancel each one?" className="inline-block bg-white text-plum rounded-full px-5 py-2 text-sm font-medium">Ask Bagman AI</AskButton>
        </section>
      </div>
    </div>
  );
}

type RowCtx = { logos: Map<string | null, string>; txns: Charge[]; state?: string; advice: Map<string, Parameters<typeof BillAdvice>[0]["item"]>; money: (n: number) => string; kindOf: (s: Stream) => StreamKind };

function Section({ title, rows, empty, note, ctx: { logos, txns, state, advice, money: money0, kindOf } }: { title: string; rows: Stream[]; empty: string; note?: ReactNode; ctx: RowCtx }) {
  return (
    <div className="space-y-3">
      <div className="section-label px-1">{title}</div>
      {note && <p className="text-sm text-muted px-1">{note}</p>}
      <section className="card overflow-hidden">
        {rows.length ? (
          rows.map((s) => (
            <div key={s.id} className={`row-hover flex flex-wrap items-center gap-x-4 gap-y-2 px-6 py-4 border-b border-line last:border-0 ${s.active ? "" : "opacity-50"}`}>
              <Merchant name={s.merchant_name} logo={logos.get(s.merchant_name)} color={s.category?.color} icon={s.category?.icon} />
              <div className="flex-1 min-w-0">
                <div className="truncate font-medium">{billName(s.merchant_name)}</div>
                <div className="text-xs text-muted">
                  {FREQ_LABEL[s.frequency] ?? s.frequency}
                  {s.next_date ? ` · next ${s.guessed ? "about " : ""}${dayLabel(s.next_date)}` : s.last_date ? ` · last ${dayLabel(s.last_date)}` : ""}
                </div>
                {advice.has(s.id) && (kindOf(s) === "subscription" || kindOf(s) === "bill") && <div className="mt-1"><BillAdvice item={advice.get(s.id)!} money={money0} /></div>}
              </div>
              <span className={`tabular font-medium ${s.is_income ? "text-good" : ""}`}>{money(s.average_amount)}</span>
              <div className="flex gap-2 justify-end basis-full @xl:basis-auto">
                {(kindOf(s) === "subscription" || kindOf(s) === "bill") && <CancelActions stream={s} kind={negotiable(s.merchant_name, categoryOf(s, txns))} state={state} />}
                <RecurringToggle id={s.id} active={s.active} />
              </div>
            </div>
          ))
        ) : (
          <p className="px-6 py-5 text-sm text-muted">{empty}</p>
        )}
      </section>
    </div>
  );
}
