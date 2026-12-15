import { NextResponse } from "next/server";
import { matchReceipts, type FileRef } from "@/lib/receipt-sync";
import { MAX_FILE, sniff } from "@/lib/receipts";
import { saveFile } from "@/lib/receipt-store";
import { sameOrigin } from "@/lib/setup";
import { createClient } from "@/utils/supabase/server";
import { createAdminClient } from "@/utils/supabase/admin";

// Adding a receipt by hand: up to 5 photos or PDFs, each checked by its bytes (a picture or a PDF, 10 MB at most),
// kept in Bagman's data folder. A charge picked on the way in is matched by hand; otherwise the matcher tries.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

export async function POST(request: Request) {
  if (!sameOrigin(request)) return NextResponse.json({ error: "Request didn't come from this page." }, { status: 403 });
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: "Not signed in" }, { status: 401 });
  const form = await request.formData().catch(() => null);
  if (!form) return NextResponse.json({ error: "Bad request." }, { status: 400 });

  const merchant = String(form.get("merchant") ?? "").trim().slice(0, 120) || null;
  const amountRaw = String(form.get("amount") ?? "").replace(/[$,\s]/g, "");
  const amount = amountRaw ? Number(amountRaw) : null;
  if (amount != null && !(Number.isFinite(amount) && amount >= 0 && amount < 1e7)) return NextResponse.json({ error: "That amount doesn't look right." }, { status: 400 });
  const date = String(form.get("date") ?? "") || null;
  if (date && !DAY.test(date)) return NextResponse.json({ error: "That date doesn't look right." }, { status: 400 });
  const note = String(form.get("note") ?? "").trim().slice(0, 500) || null;
  const tax = form.get("tax") === "on" || form.get("tax") === "true";
  const txn = String(form.get("txn") ?? "") || null;
  if (txn && !UUID.test(txn)) return NextResponse.json({ error: "Which charge?" }, { status: 400 });
  if (txn) {
    // every account: only checks the charge is yours
    const { data: own } = await supabase.from("transactions").select("id").eq("id", txn).maybeSingle();
    if (!own) return NextResponse.json({ error: "That charge isn't yours." }, { status: 400 });
  }

  const uploads = form.getAll("file").filter((x): x is File => typeof x === "object" && x !== null && "arrayBuffer" in x);
  if (!uploads.length) return NextResponse.json({ error: "Add a photo or a PDF of the receipt." }, { status: 400 });
  if (uploads.length > 5) return NextResponse.json({ error: "Five files at most for one receipt." }, { status: 400 });
  const files: FileRef[] = [];
  for (const u of uploads) {
    if (u.size > MAX_FILE) return NextResponse.json({ error: `${u.name} is over 10 MB.` }, { status: 400 });
    const data = new Uint8Array(await u.arrayBuffer());
    const kind = sniff(data);
    if (!kind) return NextResponse.json({ error: `${u.name} isn't a photo or a PDF.` }, { status: 400 });
    files.push({ file: saveFile(data, kind.ext), name: (u.name || `receipt.${kind.ext}`).replace(/[\u0000-\u001f]/g, "").slice(0, 120), mime: kind.mime, size: data.length });
  }
  const { data: made, error } = await createAdminClient().from("receipts").insert({
    user_id: user.id, source: "upload", merchant, amount: amount == null ? null : Math.round(amount * 100) / 100, receipt_date: date, note, tax, files,
    transaction_id: txn, matched: txn ? "hand" : "none",
  }).select("id").single();
  if (error) return NextResponse.json({ error: "Couldn't save that receipt." }, { status: 500 });
  const matched = txn ? 0 : await matchReceipts(user.id);
  return NextResponse.json({ id: made.id, matched: txn ? true : matched > 0 });
}
