import "server-only";
import { createHash } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { htmlText } from "@/lib/affirm";
import { getFullMail, listIds } from "@/lib/gmail";
import { AMAZON_QUERY, parseAmazon, planAmazon, type AmazonMail, type AmzCharge } from "@/lib/amazon";
import { mailCopy, MAX_FILE } from "@/lib/receipts";
import { saveFile } from "@/lib/receipt-store";
import { allRows } from "@/lib/all-rows";
import { createAdminClient } from "@/utils/supabase/admin";

// Amazon's side of the receipt finder: reads Amazon's order, shipping and refund mail (same read-only Gmail sign-in,
// same pacing) and turns each charge Amazon made into a receipt that says which order and box it was. What's kept of
// a mail: the totals and order numbers lib/amazon.ts takes out, and for a box a copy of the mail on this computer with
// outside pictures off. Mail never goes to an AI.
const db = () => createAdminClient();
/** The matcher's own receipts: message_id "amz" + a hash of what they stand for (a box and its charge, or a box). */
export const ownId = (key: string) => `amz${createHash("sha256").update(key).digest("hex").slice(0, 30)}`;
type Ref = { file: string; name: string; mime: string; size: number };

/** New Amazon mail since the last read (90 days the first time, until a read gets through it all). At most `max`. */
export async function readAmazon(userId: string, f: typeof fetch, token: string, max: number, wide: boolean, admin: SupabaseClient = db()) {
  const seen = await allRows<{ message_id: string }>((a, b) => admin.from("amazon_mail").select("message_id").eq("user_id", userId).order("message_id").range(a, b));
  const known = new Set(seen.map((r) => r.message_id));
  const all = (await listIds(f, token, `${AMAZON_QUERY} newer_than:${wide ? "90d" : "30d"}`, 1000)).filter((id) => !known.has(id));
  let read = 0;
  for (const id of all.slice(0, max)) {
    const m = await getFullMail(f, token, id);
    const got: AmazonMail | null = parseAmazon(m) ?? (m.html ? parseAmazon({ ...m, text: htmlText(m.html) }) : null);
    const files: Ref[] = [];
    if (got?.kind === "ship" || got?.kind === "refund") {
      const copy = Buffer.from(mailCopy({ from: m.from, subject: m.subject, date: m.date, html: m.html, text: m.text }), "utf8");
      if (copy.length <= MAX_FILE) files.push({ file: saveFile(copy, "html"), name: `${m.subject || "Amazon"}.html`.slice(0, 120), mime: "text/html", size: copy.length });
    }
    const { id: _id, kind, day, ...data } = got ?? { id, kind: "other" as const, day: null };
    void _id;
    const { error } = await admin.from("amazon_mail").upsert({ user_id: userId, message_id: id, kind, day, data, files }, { onConflict: "user_id,message_id", ignoreDuplicates: true });
    if (error) throw error;
    read++;
  }
  return { read, more: all.length > max };
}

export type AmazonResult = { charges: number; open: number; affirm: number };

/**
 * Turns Amazon's mail into receipts, one per charge (lib/amazon.ts planAmazon). Run after every read and bank sync.
 * A receipt you matched by hand, or hid, is never changed; one the matcher made that no longer fits goes, so a box
 * waiting on the bank becomes its charges once they come in.
 */
export async function matchAmazon(userId: string, today: string, admin: SupabaseClient = db()): Promise<AmazonResult> {
  const since = new Date(Date.parse(today) - 150 * 864e5).toISOString().slice(0, 10);
  const rows = await allRows<{ message_id: string; kind: string; day: string; data: unknown; files: unknown }>((a, b) =>
    admin.from("amazon_mail").select("message_id, kind, day, data, files").eq("user_id", userId).neq("kind", "other").gte("day", since).order("message_id").range(a, b));
  if (!rows.length) return { charges: 0, open: 0, affirm: 0 };
  const mails = rows.map((r) => ({ ...(r.data as object), id: r.message_id, kind: r.kind, day: r.day })) as AmazonMail[];
  const filesOf = new Map(rows.map((r) => [r.message_id as string, (r.files ?? []) as Ref[]]));
  const days = rows.map((r) => r.day as string).sort();
  const lo = new Date(Date.parse(days[0]) - 3 * 864e5).toISOString().slice(0, 10);
  const hi = new Date(Date.parse(days[days.length - 1]) + 12 * 864e5).toISOString().slice(0, 10);
  // Any card or account you count can pay an Amazon order; never a switched-off one (it isn't your money). Every row,
  // page by page: 0.5.1 asked for 5,000 and PostgREST sent the newest 1,000, so an older charge could just be missing.
  const txns = await allRows<AmzCharge>((a, b) => admin.from("transactions").select("id, date, amount, name, merchant_name, custom_name").eq("user_id", userId).eq("tracked", true)
    .gte("date", lo).lte("date", hi).order("id").range(a, b));
  const charges = txns.map((c) => ({ ...c, amount: Number(c.amount) }));
  const rec = await allRows<{ message_id: string | null; transaction_id: string | null; matched: string; hidden: boolean }>((a, b) =>
    admin.from("receipts").select("message_id, transaction_id, matched, hidden").eq("user_id", userId).order("id").range(a, b));
  const mine = rec.filter((r) => typeof r.message_id === "string" && r.message_id.startsWith("amz"));
  // Charges another receipt has, or one of ours you settled by hand: never reused.
  const taken = new Set(rec.filter((r) => r.transaction_id && (!String(r.message_id ?? "").startsWith("amz") || r.matched === "hand")).map((r) => r.transaction_id as string));
  const kept = new Set(mine.filter((r) => r.matched === "hand" || r.hidden).map((r) => r.message_id as string));
  const done = new Set(mails.filter((m) => kept.has(ownId(m.id))).map((m) => m.id));
  const aff = await allRows<{ event_date: string; merchant: string | null }>((a, b) =>
    admin.from("affirm_events").select("event_date, merchant").eq("user_id", userId).eq("kind", "plan").gte("event_date", since).order("message_id").range(a, b));
  const affirmDays = new Set(aff.filter((a) => /amazon/i.test(String(a.merchant ?? ""))).map((a) => String(a.event_date)));
  const plan = planAmazon(mails, charges, { taken, done, affirmDays, today });

  const want = [
    ...plan.links.map((l) => ({ message_id: ownId(l.key), amount: l.amount, receipt_date: l.day, order_ref: l.orders[0] ?? null, note: l.note, transaction_id: l.charge, matched: "auto", files: filesOf.get(l.mail) ?? [] })),
    ...plan.open.map((o) => ({ message_id: ownId(o.key), amount: o.amount, receipt_date: o.day, order_ref: o.orders[0] ?? null, note: o.note, transaction_id: null, matched: "none", files: filesOf.get(o.mail) ?? [] })),
  ].filter((w) => !kept.has(w.message_id));
  const ids = new Set(want.map((w) => w.message_id));
  const stale = mine.filter((r) => !kept.has(r.message_id as string) && !ids.has(r.message_id as string)).map((r) => r.message_id as string);
  for (let i = 0; i < stale.length; i += 200) {
    const { error: e } = await admin.from("receipts").delete().eq("user_id", userId).in("message_id", stale.slice(i, i + 200)).neq("matched", "hand").eq("hidden", false);
    if (e) throw e;
  }
  for (let i = 0; i < want.length; i += 200) {
    // A receipt already there keeps your words and its match; a new one goes in.
    const { error: e } = await admin.from("receipts").upsert(want.slice(i, i + 200).map((w) => ({ user_id: userId, source: "email", merchant: "Amazon", ...w, note: w.note.slice(0, 500) })), { onConflict: "user_id,message_id", ignoreDuplicates: true });
    if (e) throw e;
  }
  // A box still waiting: its words follow what's known now ("yet" becomes "a gift card may have paid").
  for (const o of want.filter((w) => w.matched === "none")) {
    const { error: e } = await admin.from("receipts").update({ note: o.note.slice(0, 500) }).eq("user_id", userId).eq("message_id", o.message_id).eq("matched", "none").is("transaction_id", null);
    if (e) throw e;
  }
  return { charges: plan.links.length, open: plan.open.length, affirm: plan.affirm };
}
