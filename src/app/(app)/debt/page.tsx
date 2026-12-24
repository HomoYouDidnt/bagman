import Link from "next/link";
import { DebtFields } from "@/components/DebtFields";
import { LoanPayments } from "@/components/LoanPayments";
import { PageDates } from "@/components/PageDates";
import { PayoffPlanner } from "@/components/PayoffPlanner";
import { allRows, getUser, loanPayments, today } from "@/lib/data";
import { debtFacts, debtMonths, monthsAfter, payoff, type DebtRow } from "@/lib/debt";
import { dateLabel, money, money0, monthStart, plural, ymd } from "@/lib/format";

type Acct = { id: string; name: string; custom_name: string | null; type: string; subtype: string | null; balance: number | null; apr: number | null; debt_payment: number | null; original_amount: number | null; manual: boolean;
  pay_match: string | null; pay_amount: number | null; pay_day: number | null; owed_as_of: string | null; cal_review?: "new" | "yes" | "no" };
type BankPay = { id: string; date: string; amount: number; name: string; merchant_name: string | null; custom_name: string | null; ignored: boolean; category: { kind: string } | null;
  account?: { name: string; custom_name: string | null; included: boolean } | { name: string; custom_name: string | null; included: boolean }[] | null };
const KIND: Record<string, string> = { student: "Student loan", auto: "Car loan", mortgage: "Mortgage", bnpl: "Affirm plan" };
const span = (months: number) => (months < 12 ? plural(months, "month") : `${plural(Math.floor(months / 12), "year")}${months % 12 ? `, ${plural(months % 12, "month")}` : ""}`);

// What you owe, what you've been paying and what it costs. Interest comes from the transactions; a loan's interest is
// usually inside its payment, so that part needs the rate the user types in. There's no balance history to chart yet.
const DAY = /^\d{4}-\d{2}-\d{2}$/;

export default async function Debt({ searchParams }: { searchParams: Promise<{ from?: string; to?: string }> }) {
  const sp = await searchParams;
  const from = DAY.test(sp.from ?? "") ? sp.from! : "", to = DAY.test(sp.to ?? "") ? sp.to! : "";
  const { supabase, user } = await getUser();
  const uid = user!.id;
  const now = await today();
  const yearAgo = ymd(monthStart(now, -11));
  // The window for the totals and chart: the last 12 months, or the dates picked. Balances and payoffs are always as of today.
  const custom = !!(from || to);
  const start = from || yearAgo, end = to || ymd(now);
  await supabase.rpc("match_loan_payments"); // new bank payments on hand-added loans (migration 0033); harmless if it fails
  const [{ data }, loans] = await Promise.all([
    supabase.from("accounts").select("id, name, custom_name, type, subtype, balance:home_balance, apr, debt_payment, original_amount, manual, pay_match, pay_amount, pay_day, owed_as_of, cal_review").eq("user_id", uid).eq("included", true).in("type", ["credit", "loan"]),
    loanPayments(supabase, uid, start, end),
  ]);
  const accounts = (data ?? []) as Acct[];
  const debts = accounts.map((a) => ({ ...a, owed: Math.abs(Number(a.balance ?? 0)) })).filter((a) => a.owed >= 1);

  if (!debts.length)
    return (
      <div className="card p-8 max-w-xl space-y-3">
        <h2 className="text-xl font-semibold">No debt to track</h2>
        <p className="text-sm text-muted">Link a card or loan, or add one by hand, and this page shows what you owe, what you&apos;re paying and what it costs.</p>
        <Link href="/accounts/add" className="btn-primary inline-block">Add a debt</Link>
      </div>
    );

  const raw = await allRows<{ date: string; amount: number; name: string; plaid_category: string | null; account_id: string; category: { key: string } | null }>((a, b) =>
    supabase.from("transactions").select("date, amount, name, plaid_category, account_id, category:categories(key)").eq("user_id", uid).eq("tracked", true).eq("ignored", false).gte("date", from && from < yearAgo ? from : yearAgo).in("account_id", accounts.map((x) => x.id)).order("id").range(a, b));
  const rows: DebtRow[] = raw.map((r) => ({ date: r.date, amount: Number(r.amount), name: r.name, plaid_category: r.plaid_category, account_id: r.account_id, key: r.category?.key ?? null }));

  const inRange = rows.filter((r) => r.date >= start && r.date <= end);
  const monthCount = (Number(end.slice(0, 4)) - Number(start.slice(0, 4))) * 12 + Number(end.slice(5, 7)) - Number(start.slice(5, 7)) + 1;
  const months = Array.from({ length: Math.max(1, monthCount) }, (_, i) => monthsAfter(start, i));
  const history = debtMonths(inRange, accounts, loans, months);
  const firstUsed = history.findIndex((m) => m.paid > 0 || m.interest > 0);
  const shown = firstUsed < 0 ? [] : history.slice(firstUsed);
  const top = Math.max(1, ...shown.map((m) => m.paid));
  const last12 = Array.from({ length: 12 }, (_, i) => monthsAfter(yearAgo, i));
  const fullMonths = last12.slice(-4, -1); // the last 3 finished months, whatever dates are picked: "usual" means lately

  const items = debts.map((d) => {
    const f = debtFacts(rows, d.id, fullMonths, d.type === "loan");
    const rangeInterest = debtFacts(inRange, d.id, [], d.type === "loan").interest;
    // A card's payment often just clears new spending, so only what the user typed predicts its payoff.
    const payment = d.debt_payment != null ? Number(d.debt_payment) : d.type === "loan" && f.usualPayment >= 1 ? f.usualPayment : null;
    const apr = d.apr == null ? null : Number(d.apr);
    const plan = payoff(d.owed, apr, payment);
    const faster = plan && !plan.never ? payoff(d.owed, apr, payment! + 50) : null;
    return { ...d, f, rangeInterest, payment, apr, plan, faster, monthlyInterest: apr == null ? null : (d.owed * apr) / 1200 };
  }).sort((a, b) => (b.apr ?? -1) - (a.apr ?? -1) || b.owed - a.owed);

  const owed = debts.reduce((s, d) => s + d.owed, 0);
  const counted = history.slice(0, -1).slice(-3);
  const monthly = counted.reduce((s, m) => s + m.paid, 0) / Math.max(1, counted.length);
  const paidTotal = history.reduce((s, m) => s + m.paid, 0);
  const label = (d: string) => dateLabel(d, { month: "short", day: "numeric", year: "numeric" });
  const when = custom ? `${label(start)} to ${label(end)}` : "last 12 months";
  const yearInterest = history.reduce((s, m) => s + m.interest, 0);
  const toGo = items.reduce((s, d) => s + (d.plan && !d.plan.never ? d.plan.interest : 0), 0);
  const known = items.filter((d) => d.plan && !d.plan.never).length;
  const worst = items.find((d) => d.apr != null);

  // The payoff plan across debts: those with a rate and a monthly payment. Same-named debts (Affirm plans) get their payment.
  const nameOf = (d: (typeof items)[number]) => d.custom_name || d.name;
  const planDebts = items.filter((d) => d.apr != null && d.payment != null && d.payment >= 1).map((d) => ({
    id: d.id, balance: d.owed, apr: d.apr!, payment: d.payment!,
    name: items.filter((x) => nameOf(x) === nameOf(d)).length > 1 ? `${nameOf(d)} (${money0(d.payment!)}/mo)` : nameOf(d),
  }));
  const planSkipped = items.filter((d) => !planDebts.some((p) => p.id === d.id)).map(nameOf);

  // Bank payments on hand-added loans: what's linked to each, and recent ones that could be linked by hand.
  const handLoans = items.filter((d) => d.manual && d.type === "loan");
  const words = [...new Set(handLoans.map((d) => (d.pay_match ?? "").toLowerCase().replace(/[^a-z0-9 ]/g, "").trim()).filter(Boolean))];
  const TX = "id, date, amount, name, merchant_name, custom_name, ignored, category:categories(kind)";
  const [linkedRes, pickRes] = await Promise.all([
    // every account: what's linked, a switched-off account's too, so an old link (0.5.0 and before matched them) shows
    // with why it doesn't count and a way to take it off
    handLoans.length ? allRows<{ account_id: string; transaction: BankPay | BankPay[] | null }>((a, b) => supabase.from("loan_payments")
      .select(`account_id, transaction:transactions(${TX}, account:accounts(name, custom_name, included))`).in("account_id", handLoans.map((d) => d.id)).order("transaction_id").range(a, b)) : null,
    // Bank payments you can pick to link to a hand-added loan: never a switched-off account's (it isn't your money).
    words.length ? supabase.from("transactions").select(`${TX}, account:accounts!inner(manual), link:loan_payments(account_id)`).eq("user_id", uid).eq("account.manual", false).eq("tracked", true)
      .eq("pending", false).gt("amount", 0).gte("date", ymd(monthStart(now, -3))).or(words.flatMap((w) => [`name.ilike.*${w}*`, `merchant_name.ilike.*${w}*`]).join(","))
      .order("date", { ascending: false }).limit(200) : null,
  ]);
  const one = <T,>(x: T | T[] | null | undefined) => (Array.isArray(x) ? x[0] : x) ?? null;
  const linked = (linkedRes ?? []).map((r) => ({ account_id: r.account_id, t: one(r.transaction) })).filter((r) => r.t);
  const pickable = ((pickRes?.data ?? []) as unknown as (BankPay & { link: { account_id: string | null } | { account_id: string | null }[] | null })[]).map((t) => ({ ...t, linkedTo: one(t.link)?.account_id ?? null }));
  const txName = (t: BankPay) => t.custom_name || t.merchant_name || t.name;
  const txLabel = (t: BankPay) => `${dateLabel(t.date, { month: "short", day: "numeric" })} · ${money(Number(t.amount))} · ${txName(t)}`;
  const bank = (d: (typeof items)[number]) => {
    const asOf = d.owed_as_of ?? "0000-01-01", word = (d.pay_match ?? "").toLowerCase();
    const paid = linked.filter((r) => r.account_id === d.id).map((r) => r.t!).sort((a, b) => b.date.localeCompare(a.date))
      .map((t) => {
        // A payment out of an account you switched off doesn't count (migration 0052); say which and why.
        const from = one(t.account ?? null), off = from && !from.included ? from.custom_name || from.name : null;
        return { id: t.id, label: txLabel(t), off, counted: !off && !t.ignored && (t.category?.kind ?? "transfer") === "transfer" && t.date > asOf };
      });
    const picks = word ? pickable.filter((t) => t.linkedTo !== d.id && t.date > asOf && `${t.merchant_name ?? ""} ${t.name} ${t.custom_name ?? ""}`.toLowerCase().includes(word))
      .map((t) => ({ id: t.id, label: txLabel(t) + (t.linkedTo ? " (on another loan)" : "") })) : [];
    return { paid, picks };
  };

  return (
    <div className="max-w-4xl space-y-6">
      <PageDates path="/debt" from={from} to={to} today={ymd(now)} />
      <section className="card overflow-hidden">
        {[
          { label: "You owe", value: money0(owed) },
          custom ? { label: `Paid, ${when}`, value: money0(paidTotal) } : { label: "Paid each month, on average", value: money0(monthly) },
          { label: `Interest charged, ${when}`, value: money0(yearInterest), bad: yearInterest >= 1 },
          ...(known ? [{ label: `Interest still to pay on ${plural(known, "debt")}, at these payments`, value: money0(toGo), bad: toGo >= 1 }] : []),
        ].map((s) => (
          <div key={s.label} className="flex items-center justify-between gap-4 px-6 py-4 border-b border-line last:border-0">
            <span>{s.label}</span>
            <span className={`tabular font-medium ${s.bad ? "text-bad" : ""}`}>{s.value}</span>
          </div>
        ))}
      </section>

      {!!shown.length && (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-3 px-1">
            <div className="section-label">What you paid each month{custom ? `, ${when}` : ""}</div>
            <div className="flex gap-4 text-xs text-muted">
              <span className="flex items-center gap-1.5"><span className="size-2.5 rounded-sm" style={{ background: "var(--chart)" }} />Payments</span>
              <span className="flex items-center gap-1.5"><span className="size-2.5 rounded-sm" style={{ background: "var(--bad)" }} />Interest</span>
            </div>
          </div>
          <section className="card p-5 md:p-6">
            <div className="flex items-end gap-1.5 @lg:gap-3 h-40" role="img" aria-label={shown.map((m) => `${m.month}: paid ${money0(m.paid)}, interest ${money0(m.interest)}`).join("; ")}>
              {shown.map((m) => (
                <div key={m.month} className="flex-1 min-w-0 h-full flex flex-col items-center justify-end gap-1.5">
                  <span className="text-[10px] tabular text-muted truncate max-w-full">{m.paid >= 1 ? money0(m.paid) : ""}</span>
                  <div className="w-full max-w-10 flex-1 flex items-end justify-center gap-0.5">
                    <div className="flex-1 rounded-t" style={{ height: `${(m.paid / top) * 100}%`, minHeight: 2, background: "var(--chart)" }} />
                    {m.interest >= 1 && <div className="flex-1 rounded-t" style={{ height: `${Math.max(3, (m.interest / top) * 100)}%`, background: "var(--bad)" }} />}
                  </div>
                  <span className="text-[11px] text-muted">{dateLabel(`${m.month}-01`, { month: "short" })}</span>
                </div>
              ))}
            </div>
          </section>
        </div>
      )}

      <PayoffPlanner debts={planDebts} skipped={planSkipped} today={ymd(now)} />

      <div className="space-y-3">
        <div className="section-label px-1">Your debts</div>
        {items.map((d) => (
          <section key={d.id} className="card p-5 md:p-6 space-y-4">
            <div className="flex items-start justify-between gap-4">
              <div className="min-w-0">
                <div className="font-medium truncate">{d.custom_name || d.name}</div>
                <div className="text-sm text-muted">{d.type === "credit" ? "Credit card" : KIND[d.subtype ?? ""] ?? "Loan"}{d.id === worst?.id && items.filter((x) => x.apr != null).length > 1 ? " · highest rate, so extra money usually does most here" : ""}</div>
              </div>
              <div className="text-xl font-semibold tabular shrink-0">{money0(d.owed)}</div>
            </div>
            {d.type === "loan" && d.original_amount != null && Number(d.original_amount) >= 1 && (() => {
              const total = Number(d.original_amount), paid = Math.max(0, total - d.owed), pct = Math.min(100, (paid / total) * 100);
              return (
                <div className="space-y-1.5">
                  <div className="flex items-baseline justify-between gap-3 text-sm">
                    <span><span className="font-medium">{money0(paid)}</span> paid off of {money0(total)}</span>
                    <span className="tabular text-muted">{Math.round(pct)}%</span>
                  </div>
                  <div className="h-2 rounded-full bg-line overflow-hidden" role="progressbar" aria-valuenow={Math.round(pct)} aria-valuemin={0} aria-valuemax={100} aria-label="Paid off">
                    <div className="h-full rounded-full" style={{ width: `${pct}%`, background: "var(--good)" }} />
                  </div>
                  {d.owed > total && <p className="text-xs text-muted">You owe more than the original amount, likely from interest or fees.</p>}
                </div>
              );
            })()}
            <div className="space-y-1 text-sm">
              {d.type === "credit" && (d.f.carrying
                ? <p>You&apos;ve been charged interest lately, so you&apos;re <span className="text-bad font-medium">carrying a balance</span>.</p>
                : <p>No interest in the last 3 months. Paying it in full each month costs you nothing.</p>)}
              {d.rangeInterest >= 1 && <p>{money0(d.rangeInterest)} in interest, {when}.</p>}
              {d.monthlyInterest != null && d.monthlyInterest >= 1 && <p>About {money0(d.monthlyInterest)} of interest a month at this balance.</p>}
              {d.plan?.never && <p className="text-bad">This payment doesn&apos;t cover the interest, so the balance won&apos;t go down.</p>}
              {d.plan && !d.plan.never && <p>Paid off in <span className="font-medium">{span(d.plan.months)}</span> ({dateLabel(`${monthsAfter(ymd(now), d.plan.months)}-01`, { month: "short", year: "numeric" })}), with <span className="font-medium">{money0(d.plan.interest)}</span> of interest still to pay.</p>}
              {d.plan && !d.plan.never && d.faster && !d.faster.never && d.plan.months - d.faster.months >= 1 && <p className="text-muted">Paying {money0(50)} more a month: {span(d.plan.months - d.faster.months)} sooner, {money0(d.plan.interest - d.faster.interest)} less interest.</p>}
              {d.apr == null && <p className="text-muted">Add the rate from your statement to see when this is paid off and what it will cost.</p>}
              {d.apr != null && d.payment == null && <p className="text-muted">Add what you pay each month to see when this is paid off.</p>}
            </div>
            <DebtFields key={`${d.id}:${d.owed}`} id={d.id} apr={d.apr} payment={d.debt_payment == null ? null : Number(d.debt_payment)} guess={d.f.usualPayment}
              loan={d.type === "loan" ? { original: d.original_amount == null ? null : Number(d.original_amount), manual: d.manual, owed: d.owed } : undefined} />
            {d.manual && d.type === "loan" && (
              <LoanPayments cal={d.cal_review} id={d.id} match={d.pay_match} amount={d.pay_amount == null ? null : Number(d.pay_amount)} day={d.pay_day}
                payment={d.debt_payment == null ? null : Number(d.debt_payment)} {...bank(d)} />
            )}
          </section>
        ))}
      </div>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Link href="/accounts/add" className="btn">Add a debt</Link>
        <p className="text-xs text-muted">Estimates from what you entered. A rate can change, and new spending on a card changes the date. Not financial advice.</p>
      </div>
    </div>
  );
}
