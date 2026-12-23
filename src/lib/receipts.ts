// Receipts: reading one out of a store's email, checking what a file is, matching a receipt to the bank charge it
// paid for, and the tax export. No "@/" imports, so receipts.test.ts runs it with plain node.
import { flatten } from "./affirm.ts";

/**
 * Store mail worth a look: Gmail's Purchases tab, or a subject that says receipt, invoice or order. Never Affirm (the
 * Affirm reader has its own), never Amazon's order and shipping mail (amazon.ts splits those into their charges), never
 * Promotions (sales and carts left behind), never chats.
 */
export const RECEIPT_QUERY =
  '(category:purchases OR subject:(receipt OR invoice OR "order confirmation" OR "order confirmed" OR "your order" OR "thanks for your order" OR "thank you for your order" OR "purchase confirmation" OR "payment confirmation" OR "payment received")) -category:promotions -from:affirm.com -from:(auto-confirm@amazon.com OR shipment-tracking@amazon.com OR payments-messages@amazon.com) -in:chats';

export type MailIn = { id: string; subject: string; from: string; date: string; text: string };
/** amount is the order's total; charged is what reached the card when store credit or a gift card paid part of it. */
export type Found = { merchant: string; amount: number; charged: number | null; date: string; order: string | null };

const MONTHS: Record<string, string> = { jan: "01", feb: "02", mar: "03", apr: "04", may: "05", jun: "06", jul: "07", aug: "08", sep: "09", oct: "10", nov: "11", dec: "12" };

/** The day an email was sent, as its own Date line says it (its own time zone), "Sat, 13 Dec 2026 14:02:11 -0500" → 2026-12-13. */
export function mailDay(date: string): string | null {
  const m = /(\d{1,2}) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]* (\d{4})/i.exec(date);
  if (m) return `${m[3]}-${MONTHS[m[2].slice(0, 3).toLowerCase()]}-${m[1].padStart(2, "0")}`;
  const t = Date.parse(date);
  return Number.isFinite(t) ? new Date(t).toISOString().slice(0, 10) : null;
}

/** Who sent it, as a name to show: the From line's name, or the sender's domain when there's no name. */
export function senderName(from: string): string {
  const name = /^\s*"?([^"<]*?)"?\s*</.exec(from)?.[1]?.trim();
  if (name && !/@/.test(name)) return name.replace(/\s+/g, " ").slice(0, 80);
  const domain = /@([a-z0-9.-]+)/i.exec(from)?.[1]?.toLowerCase() ?? "";
  const parts = domain.split(".").filter(Boolean);
  // mail.target.com → Target; email.order.example.co.uk is rare enough to show as it is.
  const base = parts.length >= 2 ? parts[parts.length - 2] : parts[0] ?? "";
  return base ? base[0].toUpperCase() + base.slice(1) : "Unknown store";
}

// What a store calls what you paid, best first. Subtotals, savings, "before tax" and per-item totals never count.
const LABELS: RegExp[] = [
  /\b(?:order|grand|purchase|payment|transaction|invoice) total\b/,
  /\btotal (?:charged|paid|billed|amount|due)\b|\bamount (?:charged|paid|billed)\b|\bcharged to\b|\byou paid\b|\btotall?ing\b/,
  /(?<!sub)(?<!sub-)(?<!sub )\btotal\b(?! (?:savings|saved|before|items|discount|tax\b|quantity|qty|weight|points|rewards))/,
];
const AMT = String.raw`(\d{1,3}(?:,\d{3})*(?:\.\d{2})?|\d+(?:\.\d{2})?)(?![\d.,]\d)`;
// "$18.01", "-$5.00", or "18.01 USD" (Amazon writes it that way).
const MONEY_AFTER = String.raw`[^$]{0,40}?(-)?(?:\$\s?${AMT}|(?<![\d.,])${AMT}\s?usd\b)`;
// Store credit, gift cards and points pay part of a total; the bank only sees the rest.
const NOT_FROM_CARD = /\b(?:store credit|gift ?card(?: balance)?|reward(?:s)? (?:balance|dollars|applied|cash)|points applied|promo(?:tional)? credit|account credit)\b/;

const money = (m: RegExpMatchArray) => (m[2] ?? m[3]) ? Math.round(Number((m[2] ?? m[3]).replace(/,/g, "")) * 100) / 100 : NaN;

function totalAt(t: string): { n: number; end: number } | null {
  for (const label of LABELS) {
    const re = new RegExp(`(?:${label.source})` + MONEY_AFTER, "g");
    let last: { n: number; end: number } | null = null;
    for (const m of t.matchAll(re)) {
      if (m[1]) continue; // a minus sign is a discount or a refund
      const n = money(m);
      if (Number.isFinite(n) && n > 0 && n < 1e7) last = { n, end: (m.index ?? 0) + m[0].length };
    }
    // The last one: a receipt that names a total twice puts the final one at the bottom.
    if (last) return last;
  }
  return null;
}

/** What you paid, from a receipt's text: the best-named total in US dollars. Null when no total is named. */
export function totalOf(text: string): number | null {
  return totalAt(flatten(text).toLowerCase())?.n ?? null;
}

/** What reached the card: the total less store credit, gift cards or points named after it. Null when nothing else paid. */
export function chargedOf(text: string): number | null {
  const t = flatten(text).toLowerCase();
  const at = totalAt(t);
  if (!at) return null;
  const rest = t.slice(at.end, at.end + 1500);
  let off = 0;
  for (const m of rest.matchAll(new RegExp(`(?:${NOT_FROM_CARD.source})` + MONEY_AFTER, "g"))) {
    const n = money(m);
    if (Number.isFinite(n) && n > 0) off += n;
  }
  const left = Math.round((at.n - off) * 100) / 100;
  return off > 0 && left > 0 ? left : null;
}

const NOT_A_RECEIPT = /\b(refund|returned|return (?:received|processed|started)|cancel+ed|cancellation|has shipped|out for delivery|delivered|on its way|tracking|left in your cart|still in your cart|price drop|back in stock|% off|sale ends|error|failed|declined|unsuccessful|renews? soon|will renew|upcoming (?:renewal|payment|charge)|renewal reminder|payment reminder)\b/i;

/** A receipt out of a store's email, or null when the mail isn't one (no total, a refund, a shipping note, an ad). */
export function parseReceipt(mail: MailIn): Found | null {
  if (NOT_A_RECEIPT.test(mail.subject)) return null;
  const amount = totalOf(`${mail.text}`);
  const date = mailDay(mail.date);
  if (amount == null || !date) return null;
  const order = /\b(?:order|invoice|receipt|confirmation)\s*(?:number|no\.?|#|id)?\s*[:#]?\s*([A-Z0-9][A-Z0-9-]{4,30})\b/i.exec(`${mail.subject} ${flatten(mail.text).slice(0, 4000)}`)?.[1] ?? null;
  return { merchant: senderName(mail.from), amount, charged: chargedOf(mail.text), date, order: order && /\d/.test(order) ? order : null };
}

// ---------- files ----------

export type FileKind = { ext: "pdf" | "jpg" | "png" | "webp" | "heic" | "html"; mime: string };
export const MAX_FILE = 10 * 1024 * 1024;

/** What a file really is, from its first bytes, never from its name. Null for anything that isn't a picture or a PDF. */
export function sniff(b: Uint8Array): FileKind | null {
  const at = (i: number, ...xs: number[]) => xs.every((x, k) => b[i + k] === x);
  const ascii = (i: number, n: number) => String.fromCharCode(...b.subarray(i, i + n));
  if (at(0, 0x25, 0x50, 0x44, 0x46, 0x2d)) return { ext: "pdf", mime: "application/pdf" };
  if (at(0, 0xff, 0xd8, 0xff)) return { ext: "jpg", mime: "image/jpeg" };
  if (at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return { ext: "png", mime: "image/png" };
  if (ascii(0, 4) === "RIFF" && ascii(8, 4) === "WEBP") return { ext: "webp", mime: "image/webp" };
  if (ascii(4, 4) === "ftyp" && /^(heic|heix|hevc|heim|heis|mif1|msf1)$/.test(ascii(8, 4))) return { ext: "heic", mime: "image/heic" };
  return null;
}
export const MIME: Record<FileKind["ext"], string> = { pdf: "application/pdf", jpg: "image/jpeg", png: "image/png", webp: "image/webp", heic: "image/heic", html: "text/html" };
/** A stored file's name: its SHA-256 and its kind. Nothing else is ever read from or written to the receipts folder. */
export const FILE_NAME = /^[0-9a-f]{64}\.(pdf|jpg|png|webp|heic|html)$/;

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/**
 * The copy of a receipt email Bagman keeps: who, when, what, then the store's own HTML (or its text). Shown only with
 * scripts, forms and outside pictures turned off (see the file route), so no tracking picture ever loads.
 */
/** A store's HTML with everything that runs, loads or goes somewhere taken out: scripts, frames, forms, links, outside pictures. */
export function tame(html: string): string {
  return html
    .replace(/<(script|style\b(?=[^>]*\bimport)|iframe|frame|object|embed|form|noscript|template|svg|math)\b[\s\S]*?<\/\1\s*>/gi, "")
    .replace(/<\/?(script|iframe|frame|frameset|object|embed|base|meta|link|form|input|button|select|textarea|svg|math)\b[^>]*>/gi, "")
    .replace(/\s(href|src|srcset|action|formaction|background|poster|xlink:href|ping)\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, (all, attr: string, v: string) =>
      attr.toLowerCase() === "src" && /^["']?data:image\/(png|jpe?g|gif|webp);/i.test(v) ? all : ` data-off-${attr.toLowerCase().replace(":", "-")}=${v}`)
    .replace(/\son[a-z]+\s*=/gi, " data-off-on=");
}

export function mailCopy(m: { from: string; subject: string; date: string; html: string | null; text: string }): string {
  const body = m.html != null ? tame(m.html) : `<pre style="white-space:pre-wrap;font:14px/1.5 system-ui">${esc(m.text)}</pre>`;
  return `<!doctype html><meta charset="utf-8"><title>${esc(m.subject)}</title>
<div style="font:13px/1.5 system-ui;border-bottom:1px solid #ccc;padding:8px 12px;margin-bottom:12px;background:#f6f6f6;color:#222">
<div><b>From:</b> ${esc(m.from)}</div><div><b>Date:</b> ${esc(m.date)}</div><div><b>Subject:</b> ${esc(m.subject)}</div>
<div style="color:#666">Saved by Bagman from your email. Outside pictures and links are turned off in this copy.</div></div>
${body}`;
}

// ---------- matching ----------

export type Charge = { id: string; date: string; amount: number; name: string; merchant_name: string | null; custom_name: string | null };
export type ReceiptIn = { id: string; amount: number | null; charged?: number | null; receipt_date: string | null; merchant: string | null };

const STOP = new Set(["inc", "llc", "ltd", "the", "com", "www", "store", "shop", "online", "order", "orders", "pos", "purchase", "debit", "card", "payment", "mail", "email", "noreply", "corp", "co", "usa", "us", "and"]);
export const tokens = (s: string | null | undefined) =>
  new Set((s ?? "").toLowerCase().replace(/[^a-z0-9 ]+/g, " ").split(/\s+/).filter((w) => w.length >= 3 && !STOP.has(w) && !/^\d+$/.test(w)));
const daysBetween = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / 864e5);

/** How well a charge fits a receipt, or null when it can't be the one: same amount, charged 3 days before to 7 after. */
export function fit(r: ReceiptIn, c: Charge): number | null {
  if (r.amount == null || !r.receipt_date || c.amount <= 0) return null;
  if (Math.abs(c.amount - r.amount) > 0.005 && (r.charged == null || Math.abs(c.amount - r.charged) > 0.005)) return null;
  const d = daysBetween(r.receipt_date, c.date);
  if (d < -3 || d > 7) return null;
  const mine = tokens(r.merchant);
  const theirs = tokens(`${c.merchant_name ?? ""} ${c.name} ${c.custom_name ?? ""}`);
  const shared = [...mine].some((w) => theirs.has(w) || [...theirs].some((x) => x.length >= 4 && (x.startsWith(w) || w.startsWith(x))));
  return (shared ? 100 : 0) - Math.abs(d);
}

export type Match = { kind: "auto"; charge: string } | { kind: "pick"; charges: string[] } | { kind: "none" };

/**
 * The charge a receipt paid for. Linked by itself only when it's plain: one charge fits, or one fits by name and the
 * others don't. Charges another receipt already has come last. Anything else is left for the user to pick.
 */
export function bestMatch(r: ReceiptIn, charges: Charge[], taken: Set<string> = new Set()): Match {
  const fits = charges.map((c) => ({ c, s: fit(r, c) })).filter((x): x is { c: Charge; s: number } => x.s != null)
    .sort((a, b) => Number(taken.has(a.c.id)) - Number(taken.has(b.c.id)) || b.s - a.s);
  if (!fits.length) return { kind: "none" };
  const free = fits.filter((x) => !taken.has(x.c.id));
  if (free.length === 1) return { kind: "auto", charge: free[0].c.id };
  const named = free.filter((x) => x.s > 50);
  if (named.length === 1) return { kind: "auto", charge: named[0].c.id };
  return { kind: "pick", charges: fits.slice(0, 5).map((x) => x.c.id) };
}

/** Two emails about one order (the order and its confirmation, say): same store, same amount, within two weeks. */
export const sameOrder = (a: { merchant: string | null; amount: number | null; receipt_date: string | null }, b: Found) =>
  a.amount === b.amount && !!a.receipt_date && Math.abs(daysBetween(a.receipt_date, b.date)) <= 14 && (a.merchant ?? "").toLowerCase() === b.merchant.toLowerCase();

// ---------- export ----------

/** One CSV cell. A cell a spreadsheet would run as a formula (= + - @ and tab or return first) gets a ' in front. */
export function cell(v: unknown): string {
  let s = v == null ? "" : String(v);
  if (/^[=+\-@\t\r]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
export const csv = (rows: unknown[][]) => rows.map((r) => r.map(cell).join(",")).join("\r\n") + "\r\n";

/** A file name that's safe on Windows, macOS and Linux. */
export function safeName(s: string, max = 60): string {
  const t = s.replace(/[\u0000-\u001f<>:"/\\|?*]+/g, " ").replace(/\s+/g, " ").replace(/^[ .]+|[ .]+$/g, "").slice(0, max).trim();
  return /^(con|prn|aux|nul|com\d|lpt\d)$/i.test(t) || !t ? `_${t}` : t;
}
