// Amazon: one order can reach the bank as several charges, and one charge can be part of a box that held two orders.
// What Amazon's own mail shows (checked against real orders and bank charges, Dec 2026):
//   - The "Ordered" mail gives each order's Grand Total. One mail can hold two orders (two sellers), each with its own.
//   - Each "Shipped" mail gives that box's Total. The bank charge is one order's share of one box: an order sent in two
//     boxes is two charges, and a box with two orders is two charges, one per order.
//   - A box's mail names only one of its orders; another can sit in the Track package link, or nowhere.
//   - Shipped totals carry float noise (a box of $12.34 can read "12.339999999999998 USD"), the order number a hidden U+202B in front.
//   - An order paid with Affirm makes no card charge (the plan's payments are Affirm's own rows).
// So: each box is matched to the charges that add up to its total, and each charge is told which order and box it was.
// Nothing here guesses: a box no charge adds up to is left for you to pick, with why. No "@/" imports, so
// amazon.test.ts runs it with plain node.
import { flatten } from "./affirm.ts";
import { mailDay } from "./receipts.ts";

export type AmazonMailIn = { id: string; subject: string; from: string; date: string; text: string };
export type AmazonMail =
  | { id: string; kind: "order"; day: string; orders: { order: string; total: number }[]; label: string | null }
  | { id: string; kind: "ship"; day: string; total: number; orders: string[]; label: string | null }
  | { id: string; kind: "refund"; day: string; total: number; orders: string[]; label: string | null; affirm: boolean };

/** Only Amazon's own order, shipping and payment senders. A look-alike name with another address is never read. */
export const AMAZON_SENDERS = ["auto-confirm@amazon.com", "shipment-tracking@amazon.com", "payments-messages@amazon.com"];
export const AMAZON_QUERY = `from:(${AMAZON_SENDERS.join(" OR ")})`;
const addressOf = (from: string) => (/<([^>]+)>/.exec(from)?.[1] ?? from).trim().toLowerCase();

const ORDER = /\b(\d{3}-\d{7}-\d{7})\b/g;
const cents = (s: string) => Math.round(Number(s.replace(/,/g, "")) * 100);
// "40.10 USD", "12.339999999999998 USD", "$61.05": the amount right after a label, rounded to the cent.
const amountAfter = (label: string) => new RegExp(`${label}\\s*:?\\s*(?:\\$\\s?)?(\\d{1,3}(?:,\\d{3})*(?:\\.\\d+)?|\\d+(?:\\.\\d+)?)(?:\\s*usd)?`, "gi");

/** The order numbers in a mail: the ones shown and the ones inside links (orderId=…, also URL-encoded twice). */
function ordersIn(text: string): string[] {
  let t = text.replace(/\u202b|\u202c|\u200e|\u200f/g, "");
  for (let i = 0; i < 2 && /%25|%2D|%3D/i.test(t); i++) { try { t = decodeURIComponent(t); } catch { break; } }
  return [...new Set([...t.matchAll(ORDER)].map((m) => m[1]))];
}
/** What the subject says it was: "Shipped 2 items: Drinkware, Blankets & Throws" → "Drinkware, Blankets & Throws". */
const labelOf = (subject: string) => /^\s*(?:ordered|shipped)\s+\d+\s+items?\s*:\s*(.+?)\s*$/i.exec(subject)?.[1]?.slice(0, 120) ?? null;

/** One of Amazon's mails, or null when it isn't an order, a box or a refund (deliveries, reviews, ads). */
export function parseAmazon(m: AmazonMailIn): AmazonMail | null {
  const from = addressOf(m.from);
  if (!AMAZON_SENDERS.includes(from)) return null;
  const day = mailDay(m.date);
  if (!day) return null;
  const text = m.text.replace(/\u202b|\u202c|\u200e|\u200f/g, "");
  const subject = m.subject.trim();
  if (/^ordered\b/i.test(subject) && from === "auto-confirm@amazon.com") {
    // Walk the mail in order: each Grand Total belongs to the order numbers shown since the last one.
    const orders: { order: string; total: number }[] = [];
    let since: string[] = [];
    const re = /(\b\d{3}-\d{7}-\d{7}\b)|grand total\s*:?\s*(?:\$\s?)?(\d{1,3}(?:,\d{3})*(?:\.\d+)?|\d+(?:\.\d+)?)/gi;
    for (const x of text.replace(/orderID=\S+/gi, " ").matchAll(re)) {
      if (x[1]) { if (!since.includes(x[1]) && !orders.some((o) => o.order === x[1])) since.push(x[1]); continue; }
      const total = cents(x[2]);
      // Two orders before one total can't be split: such a mail is left out rather than guessed at.
      if (since.length === 1 && total > 0) orders.push({ order: since[0], total });
      since = [];
    }
    return orders.length ? { id: m.id, kind: "order", day, orders, label: labelOf(subject) } : null;
  }
  if (/^shipped\b/i.test(subject) && from === "shipment-tracking@amazon.com") {
    const t = [...new Set([...flatten(text).matchAll(amountAfter("\\btotal"))].map((x) => cents(x[1])).filter((n) => n > 0))];
    if (t.length !== 1) return null; // no total, or two that disagree: not a box this can read
    const orders = ordersIn(text);
    return orders.length ? { id: m.id, kind: "ship", day, total: t[0], orders, label: labelOf(subject) } : null;
  }
  if (/^refund on order\b/i.test(subject) && from === "payments-messages@amazon.com") {
    const r = /refund of\s*\$\s?(\d{1,3}(?:,\d{3})*(?:\.\d+)?|\d+(?:\.\d+)?)/i.exec(flatten(text));
    if (!r) return null;
    return { id: m.id, kind: "refund", day, total: cents(r[1]), orders: ordersIn(`${subject} ${text}`).slice(0, 3), label: null, affirm: /\binstallment\s*:/i.test(text) };
  }
  return null;
}

// ---------- matching ----------

/** A bank row. amount: positive = money out (a charge), negative = money back. */
export type AmzCharge = { id: string; date: string; amount: number; name: string; merchant_name: string | null; custom_name?: string | null };
/** Amazon store charges only: Prime, Kindle, Audible, Prime Video, AWS and the like never come in a box. */
export function isAmazonCharge(c: AmzCharge): boolean {
  const s = `${c.merchant_name ?? ""} ${c.name} ${c.custom_name ?? ""}`;
  return /\b(amazon|amzn)\b|amazon\.com|amzn\.com/i.test(s) && !/prime|digit|kindle|audible|music|video|aws|web services|subscri/i.test(s);
}

export type AmzLink = { key: string; charge: string; amount: number; day: string; mail: string; orders: string[]; note: string; refund?: boolean };
export type AmzOpen = { key: string; amount: number; day: string; mail: string; orders: string[]; note: string; options: string[] };
export type AmzPlan = { links: AmzLink[]; open: AmzOpen[]; affirm: number };

const dollars = (c: number) => `$${(c / 100).toFixed(2)}`;
const dayNum = (d: string) => Math.round(Date.parse(`${d}T00:00:00Z`) / 864e5);
const what = (label: string | null) => (label ? `Amazon: ${label}.` : "Amazon order.");

/**
 * Ties each box (and refund) to the charges it made. mails: parsed Amazon mail. charges: bank rows (any account) that
 * look like Amazon. taken: charges already linked to something else (a receipt, a hand match), never reused.
 * done: keys already settled by hand, left alone. affirmDays: days Affirm approved an Amazon plan (from the Affirm
 * reader); an order placed that day with no charge is said to be Affirm's, not missing.
 * A box is linked only when exactly one set of charges adds up to its total, to the cent. Two charges of the same
 * amount on the same days are the one case where either fits; the nearer date wins, and the note says it was one of two.
 */
export function planAmazon(mails: AmazonMail[], charges: AmzCharge[], o: { taken?: Set<string>; done?: Set<string>; affirmDays?: Set<string>; today?: string } = {}): AmzPlan {
  const taken = new Set(o.taken ?? []);
  const done = o.done ?? new Set<string>();
  const amz = charges.filter(isAmazonCharge).map((c) => ({ ...c, cents: Math.round(Number(c.amount) * 100) }));
  const orders = new Map<string, { total: number; day: string; label: string | null }>();
  for (const m of mails) if (m.kind === "order") for (const x of m.orders) orders.set(x.order, { total: x.total, day: m.day, label: m.label });
  const boxes = mails.filter((m): m is Extract<AmazonMail, { kind: "ship" }> => m.kind === "ship").sort((a, b) => a.day.localeCompare(b.day) || a.id.localeCompare(b.id));
  const links: AmzLink[] = [];
  const open: AmzOpen[] = [];
  const paid = new Map<string, number>(); // order -> cents charged so far, for "the rest of an order"
  const shipped = new Set<string>();
  for (const b of boxes) for (const x of b.orders) shipped.add(x);
  // A box (one row per box) the charges couldn't explain yet; filled after the plain ones.
  const later: typeof boxes = [];
  let affirm = 0; // boxes Affirm paid for, so no card charge was looked for
  const near = (c: { date: string }, day: string, lo = -1, hi = 5) => { const d = dayNum(c.date) - dayNum(day); return d >= lo && d <= hi; };
  const free = (day: string) => amz.filter((c) => c.cents > 0 && !taken.has(c.id) && near(c, day));

  const orderLine = (order: string) => { const x = orders.get(order); return x ? `order ${order} (${dollars(x.total)})` : `order ${order}`; };
  const link = (b: (typeof boxes)[number], c: (typeof amz)[number], order: string[], note: string, twin: boolean) => {
    taken.add(c.id);
    for (const x of order) paid.set(x, (paid.get(x) ?? 0) + c.cents);
    links.push({ key: `${b.id}:${c.id}`, charge: c.id, amount: c.cents / 100, day: b.day, mail: b.id, orders: order, note: twin ? `${note} One of two Amazon charges of ${dollars(c.cents)} near that day.` : note });
  };

  // 1. A box whose total is one charge: that charge is the box.
  for (const b of boxes) {
    if (done.has(b.id)) continue;
    const one = free(b.day).filter((c) => c.cents === b.total).sort((x, y) => Math.abs(dayNum(x.date) - dayNum(b.day)) - Math.abs(dayNum(y.date) - dayNum(b.day)) || x.date.localeCompare(y.date) || x.id.localeCompare(y.id));
    if (!one.length) { later.push(b); continue; }
    const twin = one.length > 1 && Math.abs(dayNum(one[0].date) - dayNum(b.day)) === Math.abs(dayNum(one[1].date) - dayNum(b.day));
    const own = b.orders.filter((x) => orders.has(x));
    const whole = own.length === 1 && orders.get(own[0])!.total === b.total;
    const part = own.length === 1 && !whole ? ` Part of ${orderLine(own[0])}, sent in more than one box.`
      : own.length > 1 ? ` One charge for ${own.map(orderLine).join(" and ")}.` : "";
    link(b, one[0], own.length ? own : b.orders.slice(0, 1), `${what(b.label)}${whole ? ` ${orderLine(own[0])[0].toUpperCase()}${orderLine(own[0]).slice(1)}.` : part}`, twin);
  }

  // 2. A box several charges add up to (one per order in it): only when exactly one set fits, and each charge in it
  //    is one order's whole total or what's left of it. An order the box's mail didn't name may be in it: one placed
  //    within two days, not shipped in any other box.
  for (const b of later) {
    const cands = free(b.day).filter((c) => c.cents < b.total).slice(0, 18);
    const known = b.orders.filter((x) => orders.has(x));
    const extra = [...orders.entries()].filter(([id, x]) => !shipped.has(id) && Math.abs(dayNum(x.day) - dayNum(b.day)) <= 2).map(([id]) => id);
    const pool = [...new Set([...known, ...extra])];
    const want = (id: string) => orders.get(id)!.total - (paid.get(id) ?? 0);
    const sets: { cs: typeof cands; owners: string[] }[] = [];
    const pick = (i: number, left: number, cs: typeof cands) => {
      if (left === 0 && cs.length >= 2) {
        // Each charge must be one order's whole or remaining total, each order used once, every order the mail named
        // among them. Every way of handing out the orders counts: two that use different orders are two answers.
        const give = (k: number, owners: string[]) => {
          if (k === cs.length) { if (known.every((x) => owners.includes(x))) sets.push({ cs: [...cs], owners: [...owners] }); return; }
          for (const id of pool) if (!owners.includes(id) && want(id) === cs[k].cents) give(k + 1, [...owners, id]);
        };
        give(0, []);
        return;
      }
      if (cs.length >= 4 || i >= cands.length || left < 0) return;
      pick(i + 1, left - cands[i].cents, [...cs, cands[i]]);
      pick(i + 1, left, cs);
    };
    pick(0, b.total, []);
    // Sets that differ only by which of two same-amount charges: the same answer; keep the nearer dates.
    const shape = (s: (typeof sets)[number]) => s.cs.map((c) => c.cents).sort((x, y) => x - y).join(",") + "|" + [...s.owners].sort().join(",");
    const shapes = new Set(sets.map(shape));
    if (sets.length && shapes.size === 1) {
      const best = sets.sort((x, y) => x.cs.reduce((s, c) => s + Math.abs(dayNum(c.date) - dayNum(b.day)), 0) - y.cs.reduce((s, c) => s + Math.abs(dayNum(c.date) - dayNum(b.day)), 0))[0];
      const twin = sets.length > 1;
      best.cs.forEach((c, k) => {
        const id = best.owners[k];
        const whole = orders.get(id)!.total === c.cents;
        link(b, c, [id], `${what(b.label)} ${whole ? `This charge is ${orderLine(id)}` : `Part of ${orderLine(id)}`}; the box held ${best.cs.length} orders (${dollars(b.total)}).`, twin);
      });
      continue;
    }
    // 3. Nothing adds up, or more than one way does: say which, never pick.
    const own = b.orders.filter((x) => orders.has(x));
    if (own.length && o.affirmDays && own.every((x) => o.affirmDays!.has(orders.get(x)!.day))) { affirm++; continue; } // Affirm paid: no card charge to find
    const options = free(b.day).filter((c) => c.cents <= b.total).sort((x, y) => y.cents - x.cents).slice(0, 5).map((c) => c.id);
    const young = o.today ? dayNum(o.today) - dayNum(b.day) <= 5 : false;
    const why = shapes.size > 1
      ? `More than one set of Amazon charges adds up to ${dollars(b.total)}; pick the one that paid for it.`
      : young ? `No Amazon charge adds up to ${dollars(b.total)} yet; the bank may not have it.`
        : `No Amazon charge adds up to ${dollars(b.total)}. A gift card, points, another card or Affirm may have paid for some or all of it.`;
    open.push({ key: b.id, amount: b.total / 100, day: b.day, mail: b.id, orders: b.orders, note: `${what(b.label)} Shipped ${dollars(b.total)}${b.orders.length ? ` (${b.orders.map(orderLine).join(", ")})` : ""}. ${why}`, options });
  }

  // Refunds: money back of the same amount within ten days. One that went back to an Affirm plan has none to find.
  for (const r of mails) {
    if (r.kind !== "refund" || done.has(r.id)) continue;
    if (r.affirm) continue;
    const back = amz.filter((c) => c.cents === -r.total && !taken.has(c.id) && near(c, r.day, -2, 10)).sort((x, y) => x.date.localeCompare(y.date));
    const line = `Amazon refund${r.orders.length ? ` on ${r.orders.map(orderLine).join(", ")}` : ""}.`;
    if (back.length) {
      taken.add(back[0].id);
      links.push({ key: `${r.id}:${back[0].id}`, charge: back[0].id, amount: r.total / 100, day: r.day, mail: r.id, orders: r.orders, note: line, refund: true });
    } else if (!o.today || dayNum(o.today) - dayNum(r.day) > 10) {
      open.push({ key: r.id, amount: r.total / 100, day: r.day, mail: r.id, orders: r.orders, note: `${line} No money back of ${dollars(r.total)} has reached your accounts.`, options: [] });
    }
  }
  return { links, open, affirm };
}
