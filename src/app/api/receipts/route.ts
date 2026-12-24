import { NextResponse } from "next/server";
import { readerOn } from "@/lib/affirm-sync";
import { allRows } from "@/lib/all-rows";
import { dropUnused } from "@/lib/receipt-store";
import { matchReceipts, setFinder, syncReceipts, type FileRef } from "@/lib/receipt-sync";
import { sameOrigin } from "@/lib/setup";
import { createClient } from "@/utils/supabase/server";
import { createAdminClient } from "@/utils/supabase/admin";

// Receipts page actions, for the signed-in user's own receipts only. Edits go through the user's own client, so row
// security decides; the finder's switch and the read itself run as the server (the Gmail sign-in has no policies).
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

type Body = {
  action?: string; id?: string; txn?: string | null; on?: boolean;
  merchant?: string | null; amount?: number | null; date?: string | null; note?: string | null; tax?: boolean; hidden?: boolean;
};

export async function POST(request: Request) {
  if (!sameOrigin(request)) return NextResponse.json({ error: "Request didn't come from this page." }, { status: 403 });
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: "Not signed in" }, { status: 401 });
  const b = (await request.json().catch(() => ({}))) as Body;

  if (b.action === "finder") {
    if (!readerOn()) return NextResponse.json({ error: "The receipt finder works in the desktop app only." }, { status: 404 });
    await setFinder(user.id, !!b.on);
    return NextResponse.json({ ok: true });
  }
  if (b.action === "find") {
    if (!readerOn()) return NextResponse.json({ error: "The receipt finder works in the desktop app only." }, { status: 404 });
    const r = await syncReceipts(user.id);
    return NextResponse.json(r, { status: "error" in r ? 502 : 200 });
  }
  if (b.action === "match_all") return NextResponse.json({ matched: await matchReceipts(user.id) });

  if (!UUID.test(b.id ?? "")) return NextResponse.json({ error: "Which receipt?" }, { status: 400 });
  const one = () => supabase.from("receipts").select("id, files").eq("id", b.id!).maybeSingle();

  if (b.action === "match") {
    // A charge picked by hand, or none ("not this one"): either way the matcher leaves this receipt alone after.
    if (b.txn != null && !UUID.test(b.txn)) return NextResponse.json({ error: "Which charge?" }, { status: 400 });
    const { data, error } = await supabase.from("receipts").update({ transaction_id: b.txn ?? null, matched: "hand" }).eq("id", b.id!).select("id");
    if (error || !data?.length) return NextResponse.json({ error: "Couldn't match that." }, { status: 400 });
    return NextResponse.json({ ok: true });
  }
  if (b.action === "edit") {
    const patch: Record<string, unknown> = {};
    if (b.merchant !== undefined) patch.merchant = b.merchant?.trim().slice(0, 120) || null;
    if (b.amount !== undefined) {
      if (b.amount != null && !(Number.isFinite(b.amount) && b.amount >= 0 && b.amount < 1e7)) return NextResponse.json({ error: "That amount doesn't look right." }, { status: 400 });
      patch.amount = b.amount == null ? null : Math.round(b.amount * 100) / 100;
    }
    if (b.date !== undefined) {
      if (b.date != null && !DAY.test(b.date)) return NextResponse.json({ error: "That date doesn't look right." }, { status: 400 });
      patch.receipt_date = b.date;
    }
    if (b.note !== undefined) patch.note = b.note?.trim().slice(0, 500) || null;
    if (b.tax !== undefined) patch.tax = !!b.tax;
    if (b.hidden !== undefined) patch.hidden = !!b.hidden;
    if ("amount" in patch) {
      // A new total makes the card's share (total less store credit) unknown.
      const { data: was } = await supabase.from("receipts").select("amount").eq("id", b.id!).maybeSingle();
      if (was && (was.amount == null ? null : Number(was.amount)) !== patch.amount) patch.charged = null;
    }
    const { data, error } = await supabase.from("receipts").update(patch).eq("id", b.id!).select("id");
    if (error || !data?.length) return NextResponse.json({ error: "Couldn't save that." }, { status: 400 });
    // A new amount or day can make a match plain.
    if ("amount" in patch || "receipt_date" in patch) await matchReceipts(user.id);
    return NextResponse.json({ ok: true });
  }
  if (b.action === "delete") {
    const { data: r } = await one();
    if (!r) return NextResponse.json({ error: "That receipt isn't there." }, { status: 404 });
    const { data, error } = await supabase.from("receipts").delete().eq("id", b.id!).select("id");
    if (error || !data?.length) return NextResponse.json({ error: "Couldn't delete that." }, { status: 400 });
    // Its files go too, unless another receipt has the same file.
    // Every other receipt, page by page: past 1,000 a file still in use would read as unused and be deleted.
    const rest = await allRows<{ files: unknown }>((a, b) => createAdminClient().from("receipts").select("files").eq("user_id", user.id).order("id").range(a, b));
    const inUse = new Set(rest.flatMap((x) => ((x.files ?? []) as FileRef[]).map((f) => f.file)));
    dropUnused(((r.files ?? []) as FileRef[]).map((f) => f.file), inUse);
    return NextResponse.json({ ok: true });
  }
  return NextResponse.json({ error: "Unknown action" }, { status: 400 });
}
