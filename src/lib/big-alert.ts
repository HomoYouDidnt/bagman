// The big-purchase alert: a charge over the amount you set (your red flag), or well over what you usually spend at
// that store, gets a desktop notification when the bank sync brings it in, with what's left this month after it.
// Charges you expect never fire: your repeat charges (same store, about the same amount), loan and card payments,
// Affirm payments, transfers, and the categories and stores you exempt. No "@/" imports, so the test runs under node.
import { affirmPieces, isAffirmPayment, isFixed, storeOf, type Fixed, type TAffirm } from "./taper.ts";
import { say, type Tone } from "./tone.ts";

/** Saved in user_metadata.bigAlert. since: the day it was turned on, so turning it on never flags old history. */
export type BigSetting = {
  on: boolean;
  amount: number | null; // your red-flag amount; null: amount check off (the "usual" check can still run)
  usual?: boolean; // also flag a charge well over what you usually spend at that store
  skipCats?: string[]; // category ids you never want flagged
  skipStores?: string[]; // words: a store whose name holds one is never flagged
  since?: string | null;
};
export const SUGGESTED_AMOUNT = 200; // shown as a starting point in the card, never applied on its own

/** One charge as the tick reads it (whole, not split: a $300 charge split two ways is still a $300 charge). */
export type BigTxn = {
  id: string; date: string; amount: number; name: string; custom_name?: string | null; merchant_name?: string | null;
  account_id: string | null; account_type: string | null; category_id: string | null; plaid_category?: string | null;
  ignored?: boolean; pending?: boolean; loan_paid?: boolean;
};
export type BigCat = { id: string; key: string; kind: string };
export type BigHit = {
  id: string; date: string; name: string; store: string; account: string | null; amount: number;
  why: "amount" | "usual"; usual?: number; pending?: boolean; affirm?: boolean;
};

const DAY = 864e5;
const shift = (iso: string, d: number) => new Date(Date.parse(`${iso}T00:00:00Z`) + d * DAY).toISOString().slice(0, 10);
const r2 = (n: number) => Math.round(n * 100) / 100;
export const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[s.length >> 1] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};
/** Twice the store's usual (the middle of at least 3 earlier charges) and at least $25 more: the weekly check-in's rule. */
export function wellOverUsual(amount: number, before: number[]): number | null {
  if (before.length < 3) return null;
  const usual = median(before);
  return amount >= 2 * usual && amount - usual >= 25 ? r2(usual) : null;
}
export const cleanWord = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();

/** Cleans a setting from the card or the AI: amounts positive and rounded to cents, words trimmed, no duplicates. */
export function normalSetting(s: Partial<BigSetting> | null | undefined, today: string, prev?: BigSetting | null): BigSetting {
  const amount = s?.amount == null || !(Number(s.amount) > 0) ? null : r2(Number(s.amount));
  const on = !!s?.on && (amount != null || !!s?.usual);
  const words = [...new Set((s?.skipStores ?? []).map(cleanWord).filter(Boolean))].slice(0, 50);
  const cats = [...new Set((s?.skipCats ?? []).filter((c) => typeof c === "string" && c))].slice(0, 100);
  // Turning it on (or back on) starts from today; changing the amount while on keeps the old start.
  const since = on ? (prev?.on && prev.since ? prev.since : today) : null;
  return { on, amount, usual: !!s?.usual, skipCats: cats, skipStores: words, since };
}

/** Why a charge can never be a surprise purchase, or null when it can. */
export function notAPurchase(t: BigTxn, cats: Map<string, BigCat>, fixed: Fixed[]): string | null {
  if (t.ignored) return "ignored";
  if (!(t.amount > 0)) return "money in";
  if (t.account_type === "loan" || t.account_type === "investment") return "loan or investment account";
  if (t.loan_paid) return "loan payment";
  const c = t.category_id ? cats.get(t.category_id) : undefined;
  if (c && c.kind !== "spend") return "transfer or income";
  if (c?.key === "LOAN_PAYMENTS" || /^(LOAN_PAYMENTS|TRANSFER)/i.test(t.plaid_category ?? "")) return "loan or card payment";
  const piece = { date: t.date, amount: t.amount, name: t.custom_name || t.name, merchant_name: t.merchant_name, account_type: t.account_type, category_id: t.category_id };
  if (isAffirmPayment(piece)) return "Affirm payment";
  if (isFixed(piece, fixed)) return "repeat charge";
  return null;
}

/** The charges to flag, newest first. history: the same reads back ~100 days, for "usual at this store". Rows dated in
 * the last 5 days only (a pending row can post days later), and never before the day the alert was turned on. */
export function bigPurchases(i: {
  setting: BigSetting | null | undefined; today: string; txns: BigTxn[]; cats: BigCat[]; fixed: Fixed[]; affirm?: TAffirm[];
}): BigHit[] {
  const s = i.setting;
  if (!s?.on) return [];
  const from = [shift(i.today, -5), s.since ?? i.today].sort()[1];
  const cats = new Map(i.cats.map((c) => [c.id, c]));
  const skipCats = new Set(s.skipCats ?? []);
  const words = (s.skipStores ?? []).map(cleanWord).filter(Boolean);
  const skipped = (store: string, name: string) => words.some((w) => store.includes(w) || cleanWord(name).includes(w));
  const hits: BigHit[] = [];
  for (const t of i.txns) {
    if (t.date < from || t.date > shift(i.today, 1)) continue;
    if (notAPurchase(t, cats, i.fixed)) continue;
    if (t.category_id && skipCats.has(t.category_id)) continue;
    const name = t.custom_name || t.name;
    const store = storeOf({ name, merchant_name: t.merchant_name });
    if (skipped(store, name)) continue;
    const base = { id: t.id, date: t.date, name: t.merchant_name || name, store, account: t.account_id, amount: r2(t.amount), ...(t.pending ? { pending: true } : {}) };
    if (s.amount != null && t.amount >= s.amount) { hits.push({ ...base, why: "amount" }); continue; }
    if (s.usual) {
      const before = i.txns.filter((p) => p.date < t.date && p.id !== t.id && !p.pending && !p.ignored && p.amount > 0
        && storeOf({ name: p.custom_name || p.name, merchant_name: p.merchant_name }) === store).map((p) => p.amount);
      const usual = wellOverUsual(t.amount, before);
      if (usual != null) hits.push({ ...base, why: "usual", usual });
    }
  }
  // An Affirm buy is a purchase on the day you made it, at its full price, even though the bank only sees payments.
  if (s.amount != null)
    for (const a of affirmPieces(i.affirm ?? [])) {
      if (a.date < from || a.amount < s.amount) continue;
      const store = storeOf(a);
      if (skipped(store, a.name)) continue;
      hits.push({ id: `affirm:${a.name}:${a.date}:${a.amount}`, date: a.date, name: a.name, store, account: "affirm", amount: r2(a.amount), why: "amount", affirm: true });
    }
  return hits.sort((a, b) => b.date.localeCompare(a.date) || b.amount - a.amount);
}

const usd = (n: number, cents = true) => {
  const v = Math.abs(n).toLocaleString("en-US", { minimumFractionDigits: cents ? 2 : 0, maximumFractionDigits: cents ? 2 : 0 });
  return `${n < 0 ? "-" : ""}$${v}`;
};

/** "Can your budget take it?": what's left this month after it (the number on Home), and the optional-spending
 * allowance when the taper is on. The charge is already in both, since the sync brought it in. tone: Settings, Alerts. */
export function budgetLine(left: { left: number; perDay?: number | null; daysLeft?: number | null } | null | undefined, allowance?: { left: number | null } | null, tone?: Tone | null): string {
  const parts: string[] = [];
  if (left && typeof left.left === "number") {
    const over = usd(-left.left, false), rest = usd(left.left, false);
    const perDay = left.daysLeft && left.perDay != null ? usd(left.perDay, false) : null;
    if (left.left < 0) parts.push(say({
      plain: `That puts you ${over} past what's left this month.`,
      gentle: `That takes you ${over} past what's left this month. There's still time to make it up.`,
      blunt: `You're now ${over} past what's left this month.`,
    }, tone));
    else parts.push(say({
      plain: `Left this month after it: ${rest}${perDay ? `, about ${perDay} a day` : ""}.`,
      gentle: `You still have ${rest} left this month after it${perDay ? `, about ${perDay} a day` : ""}.`,
      blunt: `${rest} left this month after it.${perDay ? ` That's ${perDay} a day.` : ""}`,
    }, tone));
  }
  if (allowance && typeof allowance.left === "number") {
    const n = usd(Math.abs(allowance.left), false);
    parts.push(allowance.left < 0 ? say({
      plain: `Your spending allowance is ${n} over.`,
      gentle: `Your spending allowance is ${n} over, so go easy for a bit.`,
      blunt: `Spending allowance: ${n} over.`,
    }, tone) : say({
      plain: `Spending allowance left: ${n}.`,
      gentle: `You have ${n} of your spending allowance left.`,
      blunt: `Spending allowance left: ${n}. Make it last.`,
    }, tone));
  }
  return parts.join(" ");
}

/** The notification for one charge. path opens Transactions on that store. tone: Settings, Alerts. */
export function hitText(h: BigHit, s: BigSetting, tone?: Tone | null): { title: string; body: string; path: string } {
  const title = `${usd(h.amount)} at ${h.name}${h.pending ? " (pending)" : ""}`;
  const flag = h.why === "amount" || h.affirm ? usd(s.amount!, false) : "";
  const times = h.usual ? `${Math.round(h.amount / h.usual)}x` : "", usual = h.usual ? usd(h.usual) : "";
  const why = h.affirm ? say({
    plain: `An Affirm buy over your ${flag} flag.`,
    gentle: `Heads up: an Affirm buy over the ${flag} flag you set.`,
    blunt: `An Affirm buy over your ${flag} flag. Paying later is still paying.`,
  }, tone) : h.why === "amount" ? say({
    plain: `Over your ${flag} flag.`,
    gentle: `Heads up: this is over the ${flag} flag you set.`,
    blunt: `Over your ${flag} flag. You set that line for a reason.`,
  }, tone) : say({
    plain: `About ${times} what you usually spend there (${usual}).`,
    gentle: `That's about ${times} what you usually spend there (${usual}). Worth a second look.`,
    blunt: `About ${times} your usual there (${usual}). Was that the plan?`,
  }, tone);
  return { title, body: why, path: h.affirm ? "/calendar" : `/transactions?q=${encodeURIComponent(h.name)}` };
}
