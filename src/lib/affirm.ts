// Affirm's own emails, read into plans: what was bought, the payment schedule, what's been paid, refunds, payoffs.
// Pure functions only (no network, no database), so every format is pinned by tests with made-up emails.
//
// Kinds of email used (anything else is "other" and ignored):
//   plan     "Your loan details" / "Your loan confirmation": merchant, loan amount, total of payments, schedule
//   payment  "You paid $X on your <Merchant> plan": amount, date, next payment
//   autopay  "Your AutoPay is set for <date>": the upcoming amount and date
//   refund   "Your <Merchant> refund is here": the plan's balance after the refund
//   payoff   "Awesome, you're all done!": the last payment
// Only mail Gmail says Affirm really signed (DKIM) is read at all; see signedByAffirm.

import { todayIn } from "./format.ts";

export type Mail = { id: string; subject: string; from: string; date: string; text: string; auth?: string };
export type Kind = "plan" | "payment" | "autopay" | "refund" | "payoff" | "other";
export type Entry = { date: string; amount: number };
export type AffirmEvent = {
  message_id: string;
  kind: Kind;
  loan_id: string | null;
  merchant: string | null;
  amount: number | null; // plan: loan amount; payment/payoff: paid; autopay: to be paid; refund: refund applied
  event_date: string | null; // yyyy-mm-dd
  data: {
    total?: number; finance_charge?: number; schedule?: Entry[];
    next_amount?: number; next_due?: string; remaining?: number; per_payment?: number; payments?: number;
    at?: string; // when the email was sent (ISO), so two emails on one day keep their order
  };
};

const MONTHS: Record<string, number> = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12 };
const DATE = String.raw`((?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sept?|Oct|Nov|Dec)[a-z]*\.? \d{1,2}, \d{4})`;
const MONEY = String.raw`-?\$\s?([\d,]+(?:\.\d{2})?)`;

export function isoDate(s: string | null | undefined): string | null {
  const m = /^([A-Za-z]+)\.? (\d{1,2}), (\d{4})$/.exec((s ?? "").trim());
  const mo = m ? MONTHS[m[1].slice(0, m[1].toLowerCase().startsWith("sept") ? 4 : 3).toLowerCase()] : undefined;
  if (!m || !mo) return null;
  const d = Number(m[2]);
  if (d < 1 || d > 31) return null;
  return `${m[3]}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}
const money = (s: string | undefined): number | null => {
  if (s == null) return null;
  const n = Number(s.replace(/,/g, ""));
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : null;
};

/** Mail text with formatting marks from HTML-only emails (| * #) and runs of spaces taken out, on one line. */
export function flatten(text: string): string {
  return text.replace(/\r/g, "").replace(/[|*# ​]+/g, " ").replace(/\s+/g, " ").trim();
}

/** Plain text from an HTML email: tags out, entities decoded, block ends kept as line breaks. */
export function htmlText(html: string): string {
  return html
    .replace(/<(script|style|head)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<br\s*\/?>|<\/(p|div|tr|li|h\d|table)>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;|&rsquo;|&#8217;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)));
}

/**
 * True only when Gmail's own check says the message was DKIM-signed by affirm.com (or a subdomain). A From line alone
 * can be faked, and so can an Authentication-Results line inside a sent message: pass only the topmost one, and it must
 * be Gmail's (mx.google.com).
 */
export function signedByAffirm(auth: string | undefined): boolean {
  return /^\s*mx\.google\.com;/i.test(auth ?? "") && /\bdkim=pass\b[^;]*\bheader\.(?:i|d)=@?(?:[a-z0-9-]+\.)*affirm\.com(?=[\s;)]|$)/i.test(auth ?? "");
}

const fromAffirm = (from: string) => /@(?:[a-z0-9-]+\.)*affirm\.com>?\s*$/i.test(from.trim());

function loanId(t: string): string | null {
  const m = /\b(?:Loan|Plan) ID(?: is)?:?\s*([A-Z0-9]{4}-[A-Z0-9]{4})\b/i.exec(t) ?? /affirm\.com\/account\/([A-Z0-9]{4}-[A-Z0-9]{4})\b/i.exec(t) ?? /\bAffirm loan ([A-Z0-9]{4}-[A-Z0-9]{4})\b/i.exec(t);
  return m ? m[1].toUpperCase() : null;
}
const cleanMerchant = (s: string | undefined | null) => {
  const v = (s ?? "").replace(/\s+/g, " ").replace(/[.!,]+$/, "").trim();
  return v && v.length <= 60 ? v : null;
};

function schedule(t: string): Entry[] {
  const at = t.search(/Your payment schedule/i);
  if (at < 0) return [];
  const part = t.slice(at).split(/Loan ID|Plan ID|Questions\?|Manage your/i)[0];
  const out: Entry[] = [];
  for (const m of part.matchAll(new RegExp(`${DATE}\\s+${MONEY}`, "g"))) {
    const date = isoDate(m[1]), amount = money(m[2]);
    if (date && amount != null && amount > 0) out.push({ date, amount });
  }
  return out.sort((a, b) => a.date.localeCompare(b.date));
}

const first = (re: RegExp, t: string) => re.exec(t)?.[1];

/** One email into one event. Returns null for mail that isn't from Affirm or wasn't signed by it. */
export function parseAffirm(mail: Mail, tz?: string | null): AffirmEvent | null {
  if (!fromAffirm(mail.from) || !signedByAffirm(mail.auth)) return null;
  const t = flatten(mail.text);
  const subject = flatten(mail.subject);
  // The day the email was sent on the user's own calendar (an evening email in New York is already tomorrow in UTC).
  const when = mail.date && !Number.isNaN(Date.parse(mail.date)) ? new Date(mail.date) : null;
  const sent = when ? todayIn(tz, when) : null;
  const base = { message_id: mail.id, loan_id: loanId(t), merchant: null, amount: null, event_date: sent, data: when ? { at: when.toISOString() } : {} } as AffirmEvent;
  const next = (e: AffirmEvent) => {
    const m = new RegExp(`next payment of ${MONEY} is due on ${DATE}`, "i").exec(t);
    if (m) { e.data.next_amount = money(m[1]) ?? undefined; e.data.next_due = isoDate(m[2]) ?? undefined; }
    return e;
  };

  if (/^Your loan (details|confirmation)\b/i.test(subject) || /Your plan's confirmed!|we've confirmed the Affirm loan|your loan has been confirmed/i.test(t)) {
    // The merchant is the words right before "processed": after a greeting ("Hi Sam, ", "Sam – ") or the opening line.
    // A dot inside a name (YETI.com) stays; a dot that ends a sentence doesn't.
    const name = String.raw`(?:^|[,.!\u2013\u2014-]\s)((?:[^,.!\u2013\u2014]|\.(?=\S)){1,60}?)`;
    const merchant = first(new RegExp(`${name} (?:has )?processed (?:and confirmed )?your order`, "i"), t);
    const amount = money(first(new RegExp(`${MONEY}\\s+Loan amount`, "i"), t) ?? first(new RegExp(`Loan amount:?\\s+${MONEY}`, "i"), t));
    const total = money(first(new RegExp(`${MONEY}\\s+Total of payments`, "i"), t) ?? first(new RegExp(`Total of payments:?\\s+${MONEY}`, "i"), t));
    const fc = money(first(new RegExp(`${MONEY}\\s+Finance charge`, "i"), t) ?? first(new RegExp(`Finance charge:?\\s+${MONEY}`, "i"), t));
    const sched = schedule(t);
    if (!base.loan_id || amount == null) return { ...base, kind: "other" };
    return { ...base, kind: "plan", merchant: cleanMerchant(merchant), amount,
      data: { ...base.data, ...(total != null ? { total } : {}), ...(fc != null ? { finance_charge: fc } : {}), schedule: sched } };
  }
  if (/^Awesome, you're all done/i.test(subject) || /Final payment amount/i.test(t)) {
    const amount = money(first(new RegExp(`Final payment amount:?\\s+${MONEY}`, "i"), t));
    return { ...base, kind: "payoff", merchant: cleanMerchant(first(/Your last payment at (.+?)(?:\s+Final payment amount|$)/i, t)), amount,
      event_date: isoDate(first(new RegExp(`Payment date:?\\s+${DATE}`, "i"), t)) ?? sent };
  }
  const paid = /^You paid \$[\d,.]+ on your (.+?) plan\b/i.exec(subject);
  if (paid) {
    const amount = money(first(new RegExp(`Payment amount:?\\s+${MONEY}`, "i"), t)) ?? money(first(/^You paid \$([\d,.]+)/i, subject));
    return next({ ...base, kind: "payment", merchant: cleanMerchant(paid[1]), amount,
      event_date: isoDate(first(new RegExp(`Payment date:?\\s+${DATE}`, "i"), t)) ?? sent });
  }
  if (/^Your AutoPay is set for/i.test(subject)) {
    const m = new RegExp(`You'll pay ${MONEY} on ${DATE}`, "i").exec(t);
    return { ...base, kind: "autopay", merchant: cleanMerchant(first(/Your upcoming AutoPay details for (.+?)(?:\s+Payment amount|$)/i, t)),
      amount: money(m?.[1]), event_date: isoDate(m?.[2]) ?? sent };
  }
  const refund = /^Your (.+?) refund is here/i.exec(subject);
  if (refund) {
    const applied = money(first(new RegExp(`Refund applied:?\\s+${MONEY}`, "i"), t));
    const remaining = money(first(new RegExp(`Remaining balance:?\\s+${MONEY}`, "i"), t));
    return { ...base, kind: "refund", merchant: cleanMerchant(refund[1]), amount: applied, data: { ...base.data, ...(remaining != null ? { remaining } : {}) } };
  }
  const approved = /^Your payment plan at (.+?) is approved/i.exec(subject);
  if (approved) {
    const m = new RegExp(`${MONEY} every month for (\\d+) months`, "i").exec(t);
    return { ...base, kind: "other", merchant: cleanMerchant(approved[1]), data: { ...base.data, ...(m ? { per_payment: money(m[1]) ?? undefined, payments: Number(m[2]) } : {}) } };
  }
  return { ...base, kind: "other" };
}

export type Plan = {
  loan_id: string;
  merchant: string | null;
  amount: number | null;
  total: number | null;
  finance_charge: number | null;
  schedule: Entry[];
  status: "open" | "paid" | "unknown";
  paid: number; // sum of payment emails
  remaining: number | null; // what's left to pay, as of the newest email
  next_due: string | null;
  next_amount: number | null;
  per_payment: number | null; // the usual monthly payment
  last_event: string | null;
};

const r2 = (n: number) => Math.round(n * 100) / 100;

/**
 * Events into plans. What's left: after a refund, the refund email's remaining balance less later payments; otherwise
 * the total of payments less every payment email; a payoff email makes it 0. A plan with no loan-details email (older
 * than the search) is "unknown": paid amounts are kept but no balance is guessed.
 */
// A payment counts against a refund's balance only if it came after the refund: a later day, or the same day and a
// later email (sent time when both have one, else the order the list is in). Equal dates are the common case, since
// Affirm sends both on the day the money moves.
const after = (p: AffirmEvent, r: AffirmEvent) => {
  const a = p.event_date ?? "", b = r.event_date ?? "";
  if (a !== b) return a > b;
  return p.data.at && r.data.at ? p.data.at > r.data.at : p.message_id > r.message_id;
};
export function foldPlans(events: AffirmEvent[], today: string): Plan[] {
  const by = new Map<string, AffirmEvent[]>();
  for (const e of events) if (e.loan_id && e.kind !== "other") (by.get(e.loan_id) ?? by.set(e.loan_id, []).get(e.loan_id)!).push(e);
  const plans: Plan[] = [];
  for (const [loan_id, list] of by) {
    list.sort((a, b) => (a.event_date ?? "").localeCompare(b.event_date ?? "") || a.message_id.localeCompare(b.message_id));
    const plan = list.find((e) => e.kind === "plan");
    const payments = list.filter((e) => e.kind === "payment" && e.amount != null);
    const refunds = list.filter((e) => e.kind === "refund" && e.data.remaining != null);
    const payoff = list.find((e) => e.kind === "payoff");
    const schedule = plan?.data.schedule ?? [];
    const merchant = plan?.merchant ?? list.map((e) => e.merchant).find(Boolean) ?? null;
    const paid = r2(payments.reduce((s, e) => s + (e.amount ?? 0), 0));
    let remaining: number | null = null;
    const lastRefund = refunds[refunds.length - 1];
    if (payoff) remaining = 0;
    else if (lastRefund) remaining = r2(lastRefund.data.remaining! - payments.filter((p) => after(p, lastRefund)).reduce((s, p) => s + p.amount!, 0));
    else if (plan?.data.total != null) remaining = r2(plan.data.total - paid);
    else if (plan?.amount != null && !schedule.length) remaining = r2(plan.amount - paid);
    if (remaining != null && remaining < 0.01) remaining = 0;
    // Next payment: the newest email that names one, else the first scheduled payment after the newest payment.
    const lastPay = payments[payments.length - 1]?.event_date ?? "";
    const named = [...list].reverse().find((e) => (e.kind === "payment" && e.data.next_due) || (e.kind === "autopay" && e.event_date && e.event_date >= today));
    const fromSchedule = schedule.find((s) => s.date > lastPay && s.date >= today);
    const next_due = remaining === 0 ? null : named?.kind === "payment" ? named.data.next_due ?? null : named?.event_date ?? fromSchedule?.date ?? null;
    const next_amount = remaining === 0 ? null : named?.kind === "payment" ? named.data.next_amount ?? null : named?.amount ?? fromSchedule?.amount ?? null;
    // The usual payment: the most common scheduled amount (the last one is often a few cents off).
    const counts = new Map<number, number>();
    for (const s of schedule) counts.set(s.amount, (counts.get(s.amount) ?? 0) + 1);
    const per_payment = [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? next_amount ?? null;
    plans.push({
      loan_id, merchant, amount: plan?.amount ?? null, total: plan?.data.total ?? null, finance_charge: plan?.data.finance_charge ?? null, schedule,
      status: remaining === 0 ? "paid" : remaining == null ? "unknown" : "open",
      paid, remaining, next_due, next_amount, per_payment,
      last_event: list[list.length - 1]?.event_date ?? null,
    });
  }
  return plans.sort((a, b) => (a.next_due ?? "9999").localeCompare(b.next_due ?? "9999") || a.loan_id.localeCompare(b.loan_id));
}

export type LoanAccount = { id: string; name: string; debt_payment: number | null; pay_amount: number | null; pay_match: string | null; affirm_loan_id: string | null };
export type LinkPlan =
  | { kind: "link"; loan_id: string; account_id: string }
  | { kind: "create"; loan_id: string; name: string };

/**
 * Which hand-added loan each open plan belongs to. A loan the reader already linked keeps its plan. Otherwise a loan
 * whose payment-match text says Affirm and whose monthly payment equals the plan's, one plan per loan, in plan order.
 * Plans with no such loan get a new one, named after the merchant. Paid and unknown plans never make a new loan.
 */
export function linkPlans(plans: Plan[], loans: LoanAccount[]): LinkPlan[] {
  const out: LinkPlan[] = [];
  const taken = new Set(loans.filter((l) => l.affirm_loan_id).map((l) => l.id));
  for (const p of plans) {
    const linked = loans.find((l) => l.affirm_loan_id === p.loan_id);
    if (linked) { out.push({ kind: "link", loan_id: p.loan_id, account_id: linked.id }); continue; }
    if (p.status !== "open") continue;
    const pay = p.per_payment ?? p.next_amount;
    const match = pay == null ? undefined : loans.find((l) => !taken.has(l.id) && /affirm/i.test(`${l.pay_match ?? ""} ${l.name}`)
      && [l.pay_amount, l.debt_payment].some((a) => a != null && Math.abs(a - pay) < 0.005));
    if (match) { taken.add(match.id); out.push({ kind: "link", loan_id: p.loan_id, account_id: match.id }); }
    else out.push({ kind: "create", loan_id: p.loan_id, name: `Affirm: ${p.merchant ?? p.loan_id}`.slice(0, 80) });
  }
  return out;
}
