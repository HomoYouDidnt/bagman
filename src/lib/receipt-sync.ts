import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { loadLink } from "@/lib/affirm-sync";
import { htmlText } from "@/lib/affirm";
import { accessToken, getAttachment, getFullMail, GmailError, listIds } from "@/lib/gmail";
import { bestMatch, mailCopy, MAX_FILE, parseReceipt, RECEIPT_QUERY, sameOrder, sniff, type Charge, type Found } from "@/lib/receipts";
import { saveFile } from "@/lib/receipt-store";
import { matchAmazon, readAmazon, type AmazonResult } from "@/lib/amazon-sync";
import { allRows } from "@/lib/all-rows";
import { createAdminClient } from "@/utils/supabase/admin";

// The receipt finder and the matcher. Runs as the server, so every query names the user. Mail is read with the same
// read-only Gmail sign-in as the Affirm reader and paced the same way (lib/gmail.ts). What's kept of a receipt email:
// the store, total, day and order number, and a copy of the email on this computer with outside pictures turned off.
// Mail never goes to an AI.
const db = () => createAdminClient();

/** Emails one read looks at, at most: about 45 seconds of Google's per-minute allowance. */
export const PER_READ = 60;
/** Amazon mails one read looks at, besides: they're short, and a busy month is a hundred of them. */
export const AMAZON_PER_READ = 40;

export type FileRef = { file: string; name: string; mime: string; size: number };
/** amazon: Amazon charges tied to their order and box, boxes no charge fits yet, boxes Affirm paid (lib/amazon.ts). */
export type ReceiptsResult = { looked: number; found: number; same_order: number; matched: number; more: boolean; amazon?: AmazonResult & { more: boolean } };

const ERRORS: Record<string, string> = {
  signed_out: "Google signed Bagman out. Connect Gmail again in Settings.",
  busy: "Gmail is busy right now. Bagman tries again later.",
  api_off: "The Gmail API is off in your Google Cloud project. Turn it on there.",
};

export async function setFinder(userId: string, on: boolean) {
  const { error } = await db().from("gmail_link").update({ receipts_on: on, receipts_error: null }).eq("user_id", userId);
  if (error) throw error;
}

export async function finderState(userId: string) {
  const { data } = await db().from("gmail_link").select("receipts_on, receipts_sync_at, receipts_error, receipts_result, email").eq("user_id", userId).maybeSingle();
  return data as { receipts_on: boolean; receipts_sync_at: string | null; receipts_error: string | null; receipts_result: ReceiptsResult | null; email: string | null } | null;
}

/**
 * Looks through new store mail for receipts. Reads go back 90 days until one gets through all of it; after that,
 * the last 30. Mail already looked at is skipped, so a read that stopped (or hit `max`) carries on next time.
 */
export async function syncReceipts(userId: string, f: typeof fetch = fetch, max = PER_READ): Promise<ReceiptsResult | { error: string }> {
  const admin = db();
  const link = await loadLink(userId, admin);
  if (!link?.box.refresh_token) return { error: "Gmail isn't connected." };
  const { data: st } = await admin.from("gmail_link").select("receipts_on, receipts_result").eq("user_id", userId).maybeSingle();
  if (!st?.receipts_on) return { error: "The receipt finder is off." };
  const stamp = (patch: Record<string, unknown>) => admin.from("gmail_link").update({ ...patch, receipts_sync_at: new Date().toISOString() }).eq("user_id", userId);
  try {
    const token = await accessToken(f, link.box);
    const seen = await allRows<{ message_id: string }>((a, b) => admin.from("receipt_mail").select("message_id").eq("user_id", userId).order("message_id").range(a, b));
    const known = new Set(seen.map((r) => r.message_id));
    // 90 days until a read gets through everything (a read stops at `max`), then the last 30.
    const before = st.receipts_result as ReceiptsResult | null;
    const wide = !before || before.more;
    const all = (await listIds(f, token, `${RECEIPT_QUERY} newer_than:${wide ? "90d" : "30d"}`, 1000)).filter((id) => !known.has(id));
    const ids = all.slice(0, max);
    const recent = await allRows<{ merchant: string | null; amount: number | null; receipt_date: string | null }>((a, b) => admin.from("receipts").select("merchant, amount, receipt_date").eq("user_id", userId).eq("source", "email")
      .gte("receipt_date", new Date(Date.now() - 120 * 864e5).toISOString().slice(0, 10)).order("id").range(a, b));
    const have = recent.map((r) => ({ merchant: r.merchant as string | null, amount: r.amount == null ? null : Number(r.amount), receipt_date: r.receipt_date as string | null }));
    let found = 0, same = 0;
    for (const id of ids) {
      const m = await getFullMail(f, token, id);
      const got: Found | null = parseReceipt(m) ?? (m.html ? parseReceipt({ ...m, text: htmlText(m.html) }) : null);
      let kind: "receipt" | "not" | "same_order" = got ? "receipt" : "not";
      if (got && have.some((h) => sameOrder(h, got))) kind = "same_order";
      if (kind === "receipt" && got) {
        const files: FileRef[] = [];
        const copy = Buffer.from(mailCopy({ from: m.from, subject: m.subject, date: m.date, html: m.html, text: m.text }), "utf8");
        if (copy.length <= MAX_FILE) files.push({ file: saveFile(copy, "html"), name: `${m.subject || "Receipt"}.html`.slice(0, 120), mime: "text/html", size: copy.length });
        for (const a of m.pdfs.slice(0, 3)) {
          if (a.size > MAX_FILE) continue;
          const data = await getAttachment(f, token, id, a.id);
          if (data.length > MAX_FILE || sniff(data)?.ext !== "pdf") continue; // only real PDFs
          files.push({ file: saveFile(data, "pdf"), name: a.name.slice(0, 120), mime: "application/pdf", size: data.length });
        }
        const { error } = await admin.from("receipts").upsert({
          user_id: userId, source: "email", message_id: id, merchant: got.merchant.slice(0, 120), amount: got.amount, charged: got.charged, receipt_date: got.date,
          order_ref: got.order?.slice(0, 40) ?? null, files,
        }, { onConflict: "user_id,message_id", ignoreDuplicates: true });
        if (error) throw error;
        have.push({ merchant: got.merchant, amount: got.amount, receipt_date: got.date });
        found++;
      } else if (kind === "same_order") same++;
      const { error } = await admin.from("receipt_mail").upsert({ user_id: userId, message_id: id, kind }, { onConflict: "user_id,message_id", ignoreDuplicates: true });
      if (error) throw error;
    }
    // Amazon's own mail: read apart, because one order there is often several charges (lib/amazon.ts).
    const amz = await readAmazon(userId, f, token, AMAZON_PER_READ, !before?.amazon || before.amazon.more, admin);
    const found_ = await matchAmazon(userId, new Date().toISOString().slice(0, 10), admin);
    const matched = await matchReceipts(userId, admin, false);
    const amazon = { ...found_, more: amz.more };
    const prev = before ?? { looked: 0, found: 0, same_order: 0, matched: 0, more: false };
    const result: ReceiptsResult = { looked: prev.looked + ids.length + amz.read, found: prev.found + found, same_order: prev.same_order + same, matched, more: all.length > ids.length || amz.more, amazon };
    await stamp({ receipts_error: null, receipts_result: result });
    return result;
  } catch (e) {
    const code = e instanceof GmailError ? e.code : "api";
    console.error("[bagman] receipt finder:", e instanceof GmailError ? e.message : (e as Error).message);
    const msg = ERRORS[code] ?? "Gmail didn't answer. Bagman tries again later.";
    await stamp({ receipts_error: msg });
    return { error: msg };
  }
}

/**
 * Matches unmatched receipts to charges, where it's plain which one (lib/receipts.ts bestMatch). Run after every
 * receipt read, upload and bank sync. Returns how many it matched.
 */
export async function matchReceipts(userId: string, admin: SupabaseClient = db(), amazon = true): Promise<number> {
  // Amazon first: its charges are worked out per box, and the receipts it makes are its own (message_id "amz…").
  if (amazon) await matchAmazon(userId, new Date().toISOString().slice(0, 10), admin).catch((e) => console.error("[bagman] amazon matcher:", e instanceof Error ? e.message : e));
  const since = new Date(Date.now() - 400 * 864e5).toISOString().slice(0, 10);
  const { data: open } = await admin.from("receipts").select("id, amount, charged, receipt_date, merchant").eq("user_id", userId).is("transaction_id", null)
    .eq("hidden", false).in("matched", ["none", "auto"]).not("amount", "is", null).gte("receipt_date", since)
    .or("message_id.is.null,message_id.not.like.amz*").limit(500);
  if (!open?.length) return 0;
  const dates = open.map((r) => r.receipt_date as string).sort();
  const lo = new Date(Date.parse(dates[0]) - 3 * 864e5).toISOString().slice(0, 10);
  const hi = new Date(Date.parse(dates[dates.length - 1]) + 7 * 864e5).toISOString().slice(0, 10);
  // A receipt matches a charge on an account you count, never a switched-off one (it isn't your money); you can still
  // pick one by hand on Receipts. Every row, page by page: 0.5.1 asked for 5,000 and got the newest 1,000.
  const rows = await allRows<Charge>((a, b) => admin.from("transactions").select("id, date, amount, name, merchant_name, custom_name").eq("user_id", userId).eq("tracked", true)
    .gt("amount", 0).gte("date", lo).lte("date", hi).order("id").range(a, b));
  const charges = rows.map((c) => ({ ...c, amount: Number(c.amount) }));
  const linked = await allRows<{ transaction_id: string }>((a, b) => admin.from("receipts").select("transaction_id").eq("user_id", userId).not("transaction_id", "is", null).order("id").range(a, b));
  const taken = new Set(linked.map((r) => r.transaction_id));
  let n = 0;
  for (const r of open) {
    const m = bestMatch({ id: r.id, amount: Number(r.amount), charged: r.charged == null ? null : Number(r.charged), receipt_date: r.receipt_date, merchant: r.merchant }, charges, taken);
    if (m.kind !== "auto") continue;
    const { error } = await admin.from("receipts").update({ transaction_id: m.charge, matched: "auto" }).eq("id", r.id).eq("user_id", userId).is("transaction_id", null);
    if (error) throw error;
    taken.add(m.charge);
    n++;
  }
  return n;
}
