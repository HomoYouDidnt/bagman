import { ChevronRight } from "lucide-react";
import Link from "next/link";
import { Suspense } from "react";
import { CategoryCheck, type Checks } from "@/components/CategoryCheck";
import { CountryBanner } from "@/components/CountryPicker";
import { EmptyBank } from "@/components/EmptyBank";
import { GoLiveCard } from "@/components/GoLiveCard";
import { LeftThisMonth } from "@/components/LeftThisMonth";
import { Merchant } from "@/components/Merchant";
import { PayFound } from "@/components/PayFound";
import { PayQuestion } from "@/components/PayQuestion";
import { SetupCard } from "@/components/SetupCard";
import { ShortWarning } from "@/components/ForecastCard";
import { loadForecast } from "@/lib/cash-forecast-load";
import { loadUpcoming } from "@/lib/bills-calendar-load";
import { SyncButton } from "@/components/PlaidButtons";
import { TxnList } from "@/components/TxnList";
import { WeekCard } from "@/components/WeekCard";
import { categories, getUser, moneyByMonth, today, TXN_SELECT_LIST, withAccountNames, type Txn } from "@/lib/data";
import { dateLabel, money0, monthStart, ymd } from "@/lib/format";
import { deterministicMoves, ladder } from "@/lib/plan";
import { myPlanFacts } from "@/lib/plan-facts";
import { payFound, setupFacts } from "@/lib/setup-progress";
import { setupLeft, setupSteps } from "@/lib/setup-steps";
import { moneyPicture } from "@/lib/steps";
import { fetchChecks } from "@/lib/unsure";

// "Is this right?", collapsed to one line, only when a category waits to be checked. It streams, so it never holds the page.
async function HomeCheck({ checks }: { checks: Promise<Checks> }) {
  const c = await checks;
  return c.total > 0 ? <CategoryCheck initial={c} closed /> : null;
}

// Pay the bank filed as something else (lib/pay.ts). Streams in beside the rest.
async function PayCheck({ uid, today, notPay }: { uid: string; today: string; notPay: string[] }) {
  const { supabase } = await getUser();
  const found = await payFound(supabase, uid, today, notPay);
  return found ? <PayFound {...found} /> : null;
}

// The 60-day forecast, on Home only when checking would run short. Streams in.
async function ShortCheck({ uid, today }: { uid: string; today: string }) {
  const { supabase } = await getUser();
  return <ShortWarning f={await loadForecast(supabase, uid, today).catch(() => null)} />;
}

// What's left after the setup assistant, until it's all done or they hide it. Streams in.
async function FinishSetup({ uid, today, profile, notPay }: { uid: string; today: string; profile: Record<string, unknown>; notPay: string[] }) {
  if (profile.setupCard === "hidden") return null;
  const { supabase } = await getUser();
  const steps = setupSteps(await setupFacts(supabase, uid, today, profile, notPay));
  const left = setupLeft(steps);
  return left ? <SetupCard steps={steps} left={left} /> : null;
}

// One line pointing at the plan, or the one question Bagman needs answered. Streams in: the plan facts are the slow part.
async function NextStep({ profile }: { profile: Record<string, unknown> }) {
  const facts = await myPlanFacts();
  if (ladder(facts).spare == null) return <section className="card p-5 space-y-3"><p className="font-medium">What do you get paid?</p><PayQuestion profile={profile} /></section>;
  const next = deterministicMoves(facts, money0)[0];
  if (!next) return null;
  return (
    <Link href="/plan" className="card-link px-5 py-3.5 flex items-center gap-3">
      <span className="text-sm text-muted shrink-0">Next</span>
      <span className="flex-1 min-w-0 truncate">{next.title}</span>
      <ChevronRight size={18} className="text-muted shrink-0" />
    </Link>
  );
}

// Home is for a glance: what you have, what went out this month, what's coming up, what you spent last.
// The working pages (Spending, Budgets, Money plan) are one click away.
export default async function Dashboard() {
  const { supabase, user } = await getUser();
  const uid = user!.id;
  const profile = user?.user_metadata?.profile;
  const now = await today(); // the user's date at UTC midnight: read it with getUTC* and ymd
  const day = ymd(now);
  const checks = (fetchChecks(supabase, uid, day) as Promise<Checks>).catch(() => ({ rows: [], total: 0 })); // starts now, beside the queries below

  // Own rows only: an account a partner shares is on the Accounts page, not in your totals.
  const [{ data: recent }, { data: accounts }, { data: noRate }, upcoming, { data: logos }, rows, cats] = await Promise.all([
    supabase.from("transactions").select(TXN_SELECT_LIST).eq("user_id", uid).eq("tracked", true).order("date", { ascending: false }).order("id").limit(5),
    // every account: whether anything is linked (else the empty page); each total below keeps only included ones
    supabase.from("accounts").select("type, subtype, current_balance:home_balance, included").eq("user_id", uid),
    supabase.rpc("fx_missing"),
    // The calendar's next two weeks, the same list the Calendar page and the check-in show: your moves and skips,
    // Affirm's schedule, planned money, and a bill due that hasn't come out yet.
    loadUpcoming(supabase, uid, day, 14),
    // every account: logos only
    supabase.from("recurring").select("id, logo_url").eq("user_id", uid).not("logo_url", "is", null),
    moneyByMonth(supabase, ymd(monthStart(now))),
    categories(),
  ]);

  if (!accounts?.length) return <EmptyBank />;

  const txns = withAccountNames((recent ?? []) as unknown as Txn[]);
  const logo = new Map((logos ?? []).map((r) => [`s:${r.id}`, r.logo_url as string]));
  const bills = upcoming.filter((e) => e.kind !== "income").slice(0, 4);
  type Acct = { type: string; subtype: string | null };
  const bal = (pred: (a: Acct) => boolean) => {
    const list = accounts.filter((a) => a.included && pred(a));
    return list.length ? list.reduce((s, a) => s + Number(a.current_balance ?? 0), 0) : null;
  };
  const owed = bal((a) => a.type === "credit" || a.type === "loan");
  const cash = bal((a) => a.type === "depository" && a.subtype !== "savings");
  const tiles = [
    { label: "In your bank", value: cash, href: "/accounts" },
    { label: "Savings", value: bal((a) => a.type === "depository" && a.subtype === "savings"), href: "/accounts" },
    { label: "Investments", value: bal((a) => a.type === "investment"), href: "/accounts" },
    { label: "You owe", value: owed == null ? null : Math.abs(owed), href: "/debt" },
  ].filter((t) => t.value != null);

  const pic = moneyPicture(rows, cats, ymd(monthStart(now)).slice(0, 7), null);
  const monthName = dateLabel(day, { month: "long" });

  return (
    <div className="space-y-4 max-w-4xl">
      <GoLiveCard userId={user?.id} />
      {!profile?.country && <CountryBanner profile={profile ?? {}} />}
      {!!noRate?.length && <p className="card px-5 py-3 text-sm text-muted">Totals leave out money in {(noRate as string[]).join(", ")}. No exchange rate is available for it.</p>}

      <section className={`card overflow-hidden grid grid-cols-2 ${tiles.length >= 4 ? "@3xl:grid-cols-4" : tiles.length === 3 ? "@3xl:grid-cols-3" : ""}`}>
        {tiles.map((t) => (
          <Link key={t.label} href={t.href} className="row-hover p-5 space-y-1">
            <span className="block text-sm text-muted">{t.label}</span>
            <span className="block text-2xl font-semibold tabular tracking-[-0.02em]">{money0(t.value!)}</span>
          </Link>
        ))}
      </section>

      <Suspense fallback={null}><FinishSetup uid={uid} today={day} profile={profile ?? {}} notPay={(user?.user_metadata?.not_pay as string[] | undefined) ?? []} /></Suspense>
      {cash != null && <Suspense fallback={null}><ShortCheck uid={uid} today={day} /></Suspense>}
      {cash != null && <Suspense fallback={null}><LeftThisMonth uid={uid} today={day} /></Suspense>}
      <Suspense fallback={null}><PayCheck uid={uid} today={day} notPay={(user?.user_metadata?.not_pay as string[] | undefined) ?? []} /></Suspense>
      <Suspense fallback={null}><NextStep profile={profile ?? {}} /></Suspense>
      <Suspense fallback={null}><HomeCheck checks={checks} /></Suspense>
      <WeekCard />

      <div className="grid grid-cols-1 gap-4 @3xl:grid-cols-2 items-start">
        <section className="card p-5 space-y-3">
          <div className="flex items-baseline justify-between gap-3">
            <span className="text-sm text-muted">Spent in {monthName}</span>
            <Link href="/spending" className="text-sm text-muted hover:text-ink">See all</Link>
          </div>
          <p className="text-2xl font-semibold tabular tracking-[-0.02em]">{money0(pic.spent)}</p>
          {pic.spent > 0 ? (
            <>
              <div className="flex h-2 gap-0.5 rounded-full overflow-hidden" aria-hidden>
                {pic.slices.map((s) => <div key={s.label} style={{ width: `${(s.amount / pic.spent) * 100}%`, background: s.color }} />)}
              </div>
              <ul className="space-y-1.5 text-sm">
                {pic.slices.slice(0, 3).map((s) => (
                  <li key={s.label} className="flex justify-between gap-3">
                    <span className="flex items-center gap-2 min-w-0"><span className="size-2 rounded-full shrink-0" style={{ background: s.color }} /><span className="truncate">{s.label}</span></span>
                    <span className="tabular text-muted">{money0(s.amount)}</span>
                  </li>
                ))}
              </ul>
            </>
          ) : <p className="text-sm text-muted">Nothing yet this month.</p>}
        </section>

        <section className="card p-5 space-y-3">
          <div className="flex items-baseline justify-between gap-3">
            <span className="text-sm text-muted">Coming up</span>
            <Link href="/calendar" className="text-sm text-muted hover:text-ink">See all</Link>
          </div>
          {bills.length ? (
            <ul className="space-y-2.5">
              {bills.map((b) => (
                <li key={b.key} className="flex items-center gap-3 text-sm">
                  <Merchant name={b.name} logo={logo.get(b.item ?? "") ?? null} />
                  <span className="flex-1 min-w-0 truncate">{b.name.replace(/\s*\(\s*\)\s*$/, "")}</span>
                  <span className="text-muted shrink-0">{b.owing ? (b.note ?? "due").replace(/^./, (c) => c.toUpperCase()) : dateLabel(b.date, { month: "short", day: "numeric" })}</span>
                  <span className="tabular shrink-0 w-16 text-right">{money0(b.amount)}</span>
                </li>
              ))}
            </ul>
          ) : <p className="text-sm text-muted">Nothing due in the next 2 weeks.</p>}
        </section>
      </div>

      <section className="card overflow-hidden">
        <div className="flex items-center justify-between gap-3 px-5 pt-5 pb-2">
          <span className="text-sm text-muted">Latest spending</span>
          <span className="flex items-center gap-4"><SyncButton subtle /><Link href="/transactions" className="text-sm text-muted hover:text-ink">See all</Link></span>
        </div>
        {txns.length ? <TxnList txns={txns} today={day} /> : <p className="px-5 pb-5 text-sm text-muted">No transactions yet. They show up here as your bank sends them.</p>}
      </section>
    </div>
  );
}
