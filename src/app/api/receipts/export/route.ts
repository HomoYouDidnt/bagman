import { accountName, allRows } from "@/lib/data";
import { csv, safeName } from "@/lib/receipts";
import { readStored } from "@/lib/receipt-store";
import type { FileRef } from "@/lib/receipt-sync";
import { zip } from "@/lib/zip";
import { createClient } from "@/utils/supabase/server";

// The tax export: one .zip with receipts.csv (a row per receipt, with the charge it paid for and its category) and
// every receipt's files, named by day, store and amount. ?from=YYYY-MM-DD&to=YYYY-MM-DD, &tax=1 for the ones marked
// for taxes only. Hidden ("not a receipt") ones are left out.
const DAY = /^\d{4}-\d{2}-\d{2}$/;

type Row = {
  receipt_date: string | null; merchant: string | null; amount: number | null; tax: boolean; note: string | null; source: string; order_ref: string | null; files: FileRef[];
  transaction: { date: string; amount: number; name: string; merchant_name: string | null; custom_name: string | null; category: { label: string } | null; account: { name: string; custom_name: string | null; mask: string | null } | null } | null;
};

export async function GET(request: Request) {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return new Response("Not signed in", { status: 401 });
  const sp = new URL(request.url).searchParams;
  const from = DAY.test(sp.get("from") ?? "") ? sp.get("from")! : null;
  const to = DAY.test(sp.get("to") ?? "") ? sp.get("to")! : null;
  // Every receipt in the dates, page by page (0.5.1 asked for 5,000 and PostgREST sent 1,000).
  const rows = await allRows<Row>((a, b) => {
    let q = supabase.from("receipts")
      .select("receipt_date, merchant, amount, tax, note, source, order_ref, files, transaction:transactions(date, amount, name, merchant_name, custom_name, category:categories(label), account:accounts(name, custom_name, mask))")
      .eq("hidden", false);
    if (from) q = q.gte("receipt_date", from);
    if (to) q = q.lte("receipt_date", to);
    if (sp.get("tax") === "1") q = q.eq("tax", true);
    return q.order("receipt_date", { ascending: true, nullsFirst: true }).order("id").range(a, b);
  }).catch(() => null);
  if (!rows) return new Response("Couldn't read your receipts.", { status: 500 });

  const out: { name: string; data: Uint8Array }[] = [];
  const used = new Set<string>();
  const table: unknown[][] = [["Date", "Store", "Amount", "For taxes", "Category", "Paid from", "Bank description", "Charge date", "Charge amount", "Order", "Note", "Found in", "Files"]];
  let missing = 0;
  for (const r of rows) {
    const names: string[] = [];
    for (const f of r.files ?? []) {
      const bytes = readStored(f.file);
      if (!bytes) { missing++; continue; }
      const ext = f.file.split(".").pop();
      const base = safeName(`${r.receipt_date ?? "no date"} ${r.merchant ?? "receipt"} ${r.amount != null ? r.amount.toFixed(2) : ""}`.trim(), 80);
      let name = `receipts/${base}.${ext}`;
      for (let i = 2; used.has(name.toLowerCase()); i++) name = `receipts/${base} (${i}).${ext}`;
      used.add(name.toLowerCase());
      out.push({ name, data: bytes });
      names.push(name);
    }
    const t = r.transaction;
    table.push([
      r.receipt_date ?? "", r.merchant ?? "", r.amount != null ? Number(r.amount).toFixed(2) : "", r.tax ? "Yes" : "", t?.category?.label ?? "",
      t?.account ? `${accountName(t.account)}${t.account.mask ? ` ··${t.account.mask}` : ""}` : "", t ? (t.custom_name ?? t.merchant_name ?? t.name) : "",
      t?.date ?? "", t ? Number(t.amount).toFixed(2) : "", r.order_ref ?? "", r.note ?? "", r.source === "email" ? "Email" : "Added by you", names.join("; "),
    ]);
  }
  const total = rows.reduce((s, r) => s + (r.amount != null ? Number(r.amount) : 0), 0);
  table.push([], ["Total", "", total.toFixed(2)]);
  if (missing) table.push([`${missing} file(s) weren't on this computer any more and are left out.`]);
  out.unshift({ name: "receipts.csv", data: new TextEncoder().encode("﻿" + csv(table)) }); // the mark makes Excel read it as UTF-8
  const label = `Bagman receipts ${from ?? "start"} to ${to ?? new Date().toISOString().slice(0, 10)}${sp.get("tax") === "1" ? " (taxes)" : ""}`;
  return new Response(new Uint8Array(zip(out)), {
    headers: {
      "content-type": "application/zip",
      "content-disposition": `attachment; filename="${label}.zip"`,
      "cache-control": "private, no-store",
      "x-content-type-options": "nosniff",
    },
  });
}
