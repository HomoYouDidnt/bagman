// Price hikes, overlapping services, cancel links and bill negotiation for recurring charges.
// Pure: no "@/" imports, so subscriptions.test.ts runs with plain node.
import { isInterest } from "./debt.ts";
import { AFTER, PER_MONTH } from "./freq.ts";

export type Stream = { id?: string; merchant_name: string; frequency?: string; average_amount: number; is_income?: boolean; active?: boolean; category?: { key?: string | null } | null;
  ended_on?: string | null }; // you said you cancelled it on this day
export type Charge = { merchant_name: string | null; name: string; amount: number; date: string; plaid_category?: string | null };
export type Alert =
  | { kind: "price_hike"; merchant: string; from: number; to: number; date: string }
  | { kind: "duplicate"; group: string; same: boolean; merchants: string[]; monthly: number }
  | { kind: "charged_after_cancel"; merchant: string; amount: number; date: string; ended: string };

/** Cancelled: you said it ended on or before this day. It drops out of the calendar, the forecast, totals and the
 *  active list, and its history stays. */
export const isEnded = (s: { ended_on?: string | null }, today: string) => !!s.ended_on && s.ended_on <= today;

/** You said you cancelled it, and it charged again on or after that day: worth a look, not a quiet re-detection.
 *  The newest such charge per cancelled merchant. */
export function chargedAfterCancel(streams: Stream[], txns: Charge[]): Alert[] {
  const out: Alert[] = [];
  const seen = new Set<string>();
  for (const s of streams) {
    if (!s.ended_on || s.is_income || seen.has(norm(s.merchant_name))) continue;
    seen.add(norm(s.merchant_name));
    const after = chargesFor(s, txns).filter((t) => t.date >= s.ended_on!);
    const last = after.at(-1);
    if (last) out.push({ kind: "charged_after_cancel", merchant: s.merchant_name, amount: last.amount, date: last.date, ended: s.ended_on });
  }
  return out;
}

// One table: which group a service belongs to and where to cancel it. Only links checked to resolve.
// cancel: null means no known direct page; never fill one in by guessing.
const SERVICES: { name: string; match: RegExp; group?: string; cancel: string | null }[] = [
  { name: "Spotify", match: /spotify/, group: "music", cancel: "https://www.spotify.com/account/overview/" },
  { name: "Apple Music", match: /apple music/, group: "music", cancel: "https://apps.apple.com/account/subscriptions" },
  { name: "YouTube Music", match: /youtube music/, group: "music", cancel: "https://www.youtube.com/paid_memberships" },
  { name: "Tidal", match: /tidal/, group: "music", cancel: null },
  { name: "Amazon Music", match: /amazon music/, group: "music", cancel: null },
  { name: "Netflix", match: /netflix/, group: "video", cancel: "https://www.netflix.com/cancelplan" },
  { name: "Hulu", match: /hulu/, group: "video", cancel: "https://secure.hulu.com/account" },
  { name: "Disney+", match: /disney/, group: "video", cancel: "https://www.disneyplus.com/account" },
  { name: "Max", match: /hbo|^max\b/, group: "video", cancel: "https://www.hbomax.com/account" },
  { name: "Peacock", match: /peacock/, group: "video", cancel: "https://www.peacocktv.com/account" },
  { name: "Paramount+", match: /paramount/, group: "video", cancel: "https://www.paramountplus.com/account/" },
  { name: "Prime Video", match: /prime video|amazon prime/, group: "video", cancel: "https://www.amazon.com/mc" },
  { name: "iCloud", match: /icloud/, group: "cloud storage", cancel: "https://apps.apple.com/account/subscriptions" },
  { name: "Google One", match: /google one|google storage/, group: "cloud storage", cancel: "https://play.google.com/store/account/subscriptions" },
  { name: "Dropbox", match: /dropbox/, group: "cloud storage", cancel: "https://www.dropbox.com/account/plan" },
  { name: "YouTube Premium", match: /youtube premium/, cancel: "https://www.youtube.com/paid_memberships" },
  { name: "Adobe", match: /adobe/, cancel: "https://account.adobe.com/plans" },
  { name: "Audible", match: /audible/, cancel: "https://www.audible.com/account/overview" },
];

const norm = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();
const service = (merchant: string) => SERVICES.find((s) => s.match.test(norm(merchant)));
export const cancelUrl = (merchant: string) => service(merchant)?.cancel ?? null;

// Pay-over-time lenders and loan servicers. Each loan is its own repeating charge with its own amount and due day,
// so several from one lender are several loans, never a duplicate subscription to cancel.
const LENDER = /\b(affirm|klarna|afterpay|sezzle|zip ?pay|quadpay|uplift|katapult|splitit|paypal (pay in|credit)|apple pay later|navient|nelnet|mohela|aidvantage|edfinancial|sallie mae|great lakes ed|lendingclub|upstart|best egg|prosper funding|onemain|avant)\b|\b(loan|loans|mortgage|financing|installment|instalment|lease pmt|car payment)\b/;

/** A loan or installment payment (car loan, Affirm, mortgage): a debt payment, not a subscription. By Bagman's
 *  category first, then the bank's category on most of its charges, then the lender's name. */
export function isInstallment(s: Stream, txns: Charge[] = []) {
  const key = s.category?.key ?? "";
  if (key === "LOAN_PAYMENTS" || key === "CREDIT_CARD_PAYMENT") return true;
  if (LENDER.test(norm(s.merchant_name))) return true;
  const c = chargesFor(s, txns);
  return c.length > 0 && c.filter((t) => /^(LOAN_PAYMENTS|CREDIT_CARD_PAYMENT)/.test(t.plaid_category ?? "")).length * 2 > c.length;
}

/** What a repeating charge is. Only a "subscription" is something you bought from a merchant and could cancel, so
 *  only it gets Cancel, card offers and subscription alerts. Interest and fees are the cost of a debt or an account,
 *  loan and card payments are debts, transfers are your own money moving. Decided once, here, for every page. */
export type StreamKind = "subscription" | "bill" | "debt" | "interest" | "fee" | "transfer" | "income";
// Categories that are never a purchase from a merchant. Everything else (shopping, entertainment, services, the
// Subscriptions category) is a purchase and can be a subscription.
const NOT_A_PURCHASE: Record<string, StreamKind> = {
  BANK_FEES: "fee", LOAN_PAYMENTS: "debt", CREDIT_CARD_PAYMENT: "debt", TRANSFER_IN: "transfer", TRANSFER_OUT: "transfer",
  INCOME: "transfer", RENT_AND_UTILITIES: "bill", GOVERNMENT_AND_NON_PROFIT: "bill",
};
export const NOT_A_PURCHASE_KEYS = Object.keys(NOT_A_PURCHASE);
export function streamKind(s: Stream, txns: Charge[] = []): StreamKind {
  if (s.is_income) return "income";
  const key = s.category?.key ?? "";
  const c = chargesFor(s, txns);
  // Most of its own charges filed as a bank fee (Plaid's detailed category), whatever the stream itself says.
  const fees = c.length > 0 && c.filter((t) => (t.plaid_category ?? "").startsWith("BANK_FEES")).length * 2 > c.length;
  if (key === "BANK_FEES" || fees || isInterest({ name: s.merchant_name })) {
    const interest = isInterest({ name: s.merchant_name }) || (c.length > 0 && c.filter((t) => isInterest(t)).length * 2 > c.length);
    return interest ? "interest" : "fee";
  }
  if (isInstallment(s, txns)) return "debt";
  // Insurance, phone and internet are bills you keep, worth a call to lower, never a subscription to cancel.
  return NOT_A_PURCHASE[key] ?? (negotiable(s.merchant_name, c.at(-1)?.plaid_category) ? "bill" : "subscription");
}

// What adds up to "per month" on Recurring: charges that cost money, not money moving between your own accounts,
// and not a card's payment, whose statement is the other charges again.
export const perMonthCharges = <S extends Stream>(streams: S[], kindOf: (s: S) => StreamKind) =>
  streams.filter((s) => !s.is_income && kindOf(s) !== "transfer" && s.category?.key !== "CREDIT_CARD_PAYMENT");

const perMonth = (s: Stream) => s.average_amount * (PER_MONTH[s.frequency ?? ""] ?? 1);
// The same price: within 2%, or 50 cents for small ones.
const sameAmount = (a: number, b: number) => Math.abs(a - b) <= Math.max(0.5, Math.max(Math.abs(a), Math.abs(b)) * 0.02);

// Charges from this stream's merchant, oldest first.
const chargesFor = (s: Stream, txns: Charge[]) => {
  const m = norm(s.merchant_name);
  return txns
    .filter((t) => t.amount > 0 && (norm(t.merchant_name ?? "") === m || norm(t.name).includes(m)))
    .sort((a, b) => a.date.localeCompare(b.date));
};

// A hike: at least 2 earlier charges at a steady price (within 2%), then a last charge 2% and $0.50 higher.
export function priceHike(s: Stream, txns: Charge[]) {
  const c = chargesFor(s, txns);
  if (c.length < 3) return null;
  const last = c[c.length - 1], prev = c.slice(-4, -1).map((t) => t.amount);
  const before = prev[prev.length - 1];
  if (prev.some((a) => Math.abs(a - before) > before * 0.02)) return null;
  return last.amount > before * 1.02 && last.amount - before >= 0.5 ? { from: before, to: last.amount, date: last.date } : null;
}

export function subscriptionAlerts(streams: Stream[], txns: Charge[]): Alert[] {
  // Only subscriptions: loans, interest, fees and transfers have their own schedules, never a price hike or a duplicate.
  const ended = new Set(streams.filter((s) => s.ended_on).map((s) => norm(s.merchant_name)));
  const live = streams.filter((s) => s.active !== false && !s.ended_on && !ended.has(norm(s.merchant_name)) && streamKind(s, txns) === "subscription");
  const alerts: Alert[] = chargedAfterCancel(streams, txns);
  const byName = new Map<string, Stream[]>();
  for (const s of live) byName.set(norm(s.merchant_name), [...(byName.get(norm(s.merchant_name)) ?? []), s]);
  for (const s of live) {
    // Two plans from one merchant share its charges, so a cheaper one next to a dearer one isn't a price rise.
    if ((byName.get(norm(s.merchant_name))?.length ?? 0) > 1) continue;
    const h = priceHike(s, txns);
    if (h) alerts.push({ kind: "price_hike", merchant: s.merchant_name, ...h });
  }
  // Two services that do the same job (two music apps): different merchants in one group of SERVICES.
  const groups = new Map<string, Stream[]>();
  for (const s of live) {
    const g = service(s.merchant_name)?.group;
    if (g) groups.set(g, [...(groups.get(g) ?? []), s]);
  }
  for (const [group, list] of groups) {
    if (new Set(list.map((s) => norm(s.merchant_name))).size < 2) continue;
    alerts.push({ kind: "duplicate", group, same: false, merchants: list.map((s) => s.merchant_name), monthly: Math.round(list.reduce((t, s) => t + perMonth(s), 0) * 100) / 100 });
  }
  // The same thing paid twice: one merchant, the same price, the same cadence. One name alone isn't enough: a gym
  // and its personal training, or two different plans, repeat under one name and are both real.
  for (const [, list] of byName) {
    const twins: Stream[][] = [];
    for (const s of list) {
      const set = twins.find((t) => (t[0].frequency ?? "") === (s.frequency ?? "") && sameAmount(t[0].average_amount, s.average_amount));
      if (set) set.push(s);
      else twins.push([s]);
    }
    for (const t of twins.filter((t) => t.length > 1))
      alerts.push({ kind: "duplicate", group: t[0].merchant_name, same: true, merchants: t.map((s) => s.merchant_name), monthly: Math.round(t.reduce((n, s) => n + perMonth(s), 0) * 100) / 100 });
  }
  return alerts;
}

// Bills worth a retention call: internet/cable, phone, insurance. By name first, then Plaid's detailed category.
const NEGOTIABLE: [RegExp, Negotiable][] = [
  [/comcast|xfinity|spectrum|charter comm|\bcox\b|optimum|altice|frontier comm|centurylink|windstream|mediacom|astound|\brcn\b|google fiber|dish network|directv|\bsling\b|internet|broadband|\bcable\b/, "internet"],
  [/at&t|\batt\b|verizon|t-mobile|tmobile|sprint|us cellular|cricket wireless|metro by|boost mobile|mint mobile|wireless|cellular|\bmobile\b|telecom/, "phone"],
  [/geico|progressive|state farm|allstate|liberty mutual|farmers ins|nationwide|usaa|travelers ins|esurance|lemonade ins|insurance/, "insurance"],
];
const NEGOTIABLE_CATEGORY: Record<string, Negotiable> = {
  RENT_AND_UTILITIES_INTERNET_AND_CABLE: "internet",
  RENT_AND_UTILITIES_TELEPHONE: "phone",
  GENERAL_SERVICES_INSURANCE: "insurance",
};
export type Negotiable = "internet" | "phone" | "insurance";
export function negotiable(merchant: string, plaidCategory?: string | null): Negotiable | null {
  const m = norm(merchant);
  return NEGOTIABLE.find(([re]) => re.test(m))?.[1] ?? (plaidCategory ? NEGOTIABLE_CATEGORY[plaidCategory] ?? null : null);
}
export const categoryOf = (s: Stream, txns: Charge[]) => chargesFor(s, txns).at(-1)?.plaid_category ?? null;

const usd = (n: number) => `$${n.toFixed(2)}`;
const per = (s: Stream) => `${usd(s.average_amount)} ${AFTER[s.frequency ?? ""] ?? "per charge"}`;

export function cancelPrompt(s: Stream) {
  const url = cancelUrl(s.merchant_name);
  return [
    `Write my cancellation message for ${s.merchant_name}. I pay ${per(s)}.`,
    "Give me two versions: a short email, and a script to paste into their support chat.",
    "Use placeholders for my details: [Your name], [Account email], [Phone], [Last 4 digits of card].",
    "Ask them to cancel now, stop all future charges, not renew, and confirm the cancellation in writing.",
    url ? `Their account page for cancelling is ${url}. Mention it as the fastest way.` : "Do not give a cancel link, support address or phone number unless you are sure it is real.",
    "No intro. Just the two messages.",
  ].join(" ");
}

const ASK: Record<Negotiable, string> = {
  internet: "a lower promo rate, a retention discount, dropping unused add-ons or equipment rental, or a cheaper speed tier",
  phone: "a loyalty discount, a cheaper plan that fits my usage, removing unused lines or insurance add-ons, and autopay or paperless credits",
  insurance: "a re-quote with every discount I qualify for (bundling, safe driver, paperless, autopay, paid in full) and what a higher deductible would save",
};
export function negotiatePrompt(s: Stream, kind: Negotiable, state?: string) {
  return [
    `Help me lower my ${s.merchant_name} ${kind} bill. I pay ${per(s)}.`,
    state ? `I live in ${state}.` : "My state is not set in my money profile.",
    `Write the exact script I read to their ${kind === "insurance" ? "agent or customer service line" : "retention (cancellation) line"}: the opening line, then ask for ${ASK[kind]}.`,
    "Add what to say if they say no, and a clear walk-away point: the price at which I accept, and when I actually cancel and switch.",
    "Do not invent competitor prices, offers or phone numbers. Tell me what to look up before I call.",
    "Keep it short.",
  ].join(" ");
}
