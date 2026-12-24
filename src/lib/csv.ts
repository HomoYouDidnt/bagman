// CSV for spreadsheets: quoted when needed, and text that a spreadsheet would run as a formula (=, +, -, @, tab, CR)
// gets a leading apostrophe. Numbers stay numbers. Pure: `node src/lib/csv.test.ts` runs it.
export type Cell = string | number | boolean | null | undefined;

export function csvCell(v: Cell): string {
  if (v == null) return "";
  if (typeof v === "number") return Number.isFinite(v) ? String(v) : "";
  if (typeof v === "boolean") return v ? "yes" : "no";
  const s = /^[=+\-@\t\r]/.test(v) ? `'${v}` : v;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** A header row then the rows, CRLF line ends, with a BOM so Excel reads accents right. */
export const toCsv = (head: string[], rows: Cell[][]) => "\uFEFF" + [head, ...rows].map((r) => r.map(csvCell).join(",")).join("\r\n") + "\r\n";

export type ExportTxn = {
  date: string; amount: number; currency: string | null; name: string; merchant_name: string | null; custom_name: string | null;
  pending: boolean | null; note: string | null; tags: string[] | null; category: { label: string } | null; account: { name: string; custom_name: string | null; mask: string | null; included?: boolean | null } | null;
  splits: { amount: number; category: { label: string } | null }[] | null;
};

// Money in is positive and money out negative, the way spreadsheets and most banks' downloads have it (Bagman stores the opposite).
// Switched off: the row's account is out of your totals (Include in totals off); the export has every row, so it says which.
export const TXN_HEAD = ["Date", "Description", "Amount", "Currency", "Category", "Account", "Pending", "Note", "Tags", "Switched off"];
export function txnRow(t: ExportTxn, home: string): Cell[] {
  const split = (t.splits ?? []).length ? (t.splits ?? []).map((s) => `${s.category?.label ?? "Other"} ${Math.abs(Number(s.amount)).toFixed(2)}`).join("; ") : null;
  const acct = t.account ? `${t.account.custom_name || t.account.name}${t.account.mask ? ` ${t.account.mask}` : ""}` : "";
  return [t.date, t.custom_name || t.merchant_name || t.name, Math.round(-Number(t.amount) * 100) / 100 || 0, t.currency || home, split ?? t.category?.label ?? "", acct, !!t.pending, t.note ?? "", (t.tags ?? []).join("; "), t.account?.included === false ? "yes" : ""];
}
