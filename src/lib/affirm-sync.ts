import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { foldPlans, linkPlans, parseAffirm, type AffirmEvent, type LoanAccount, type Plan } from "@/lib/affirm";
import { AFFIRM_QUERY, accessToken, GmailError, listIds, readEach, revoke, seal, unseal, type Box } from "@/lib/gmail";
import { allRows } from "@/lib/all-rows";
import { createAdminClient } from "@/utils/supabase/admin";

// The Gmail reader's database side. It runs as the server (the sign-in table has no policies), so every query here
// names the user. Raw mail is never stored or passed on: only what parseAffirm takes out of it.
const KEY = () => process.env.BAGMAN_VAULT_KEY;
export const readerOn = () => (KEY() ?? "").length >= 40;
const db = () => createAdminClient();

export type LinkRow = { box: string; email: string | null; connected_at: string | null; last_sync_at: string | null; last_error: string | null; last_result: Record<string, number> | null };

export async function loadLink(userId: string, admin: SupabaseClient = db()): Promise<{ row: LinkRow; box: Box } | null> {
  const { data } = await admin.from("gmail_link").select("box, email, connected_at, last_sync_at, last_error, last_result").eq("user_id", userId).maybeSingle();
  if (!data) return null;
  try { return { row: data as LinkRow, box: unseal(data.box, KEY()) }; } catch { return null; }
}

export async function saveClient(userId: string, client_id: string, client_secret: string) {
  // A new client means a new sign-in: any old refresh token belonged to the old client.
  const old = await loadLink(userId);
  if (old?.box.refresh_token) await revoke(fetch, old.box.refresh_token);
  const { error } = await db().from("gmail_link").upsert({ user_id: userId, box: seal({ client_id, client_secret }, KEY()), email: null, connected_at: null, last_error: null, updated_at: new Date().toISOString() });
  if (error) throw error;
}

export async function saveSignIn(userId: string, box: Box, email: string) {
  const { error } = await db().from("gmail_link").update({ box: seal(box, KEY()), email, connected_at: new Date().toISOString(), last_error: null, last_result: null, updated_at: new Date().toISOString() }).eq("user_id", userId);
  if (error) throw error;
}

/** Signs out at Google and forgets the sign-in; the client ID stays for a later Connect. Plans and linked loans stay. */
export async function disconnect(userId: string) {
  const link = await loadLink(userId);
  if (!link) return;
  if (link.box.refresh_token) await revoke(fetch, link.box.refresh_token);
  const box: Box = { client_id: link.box.client_id, client_secret: link.box.client_secret };
  await db().from("gmail_link").update({ box: seal(box, KEY()), email: null, connected_at: null, last_error: null, updated_at: new Date().toISOString() }).eq("user_id", userId);
}

const ERRORS: Record<string, string> = {
  signed_out: "Google signed Bagman out. Connect again.",
  google_refused: "Google turned the sign-in down. Check the client ID and secret, then connect again.",
  metadata_only: "Google gave Bagman metadata-only access, which can't search mail. Remove Bagman from your Google account's third-party connections, then connect again.",
  api_off: "The Gmail API is off in the Google Cloud project that owns your client. Turn it on there, then press Read now.",
  busy: "Gmail is busy right now. Bagman tries again later.",
  api: "Gmail didn't answer. Bagman tries again later.",
};

export type SyncResult = { read: number; new_events: number; plans_open: number; plans_paid: number; loans_linked: number; loans_created: number };

/**
 * Reads new Affirm mail, saves what it says, and brings the plans and their hand-added loans up to date.
 * The first read goes back three years; later ones look at the last 30 days and skip mail already read.
 */
export async function syncAffirm(userId: string, today: string, f: typeof fetch = fetch, tz?: string | null): Promise<SyncResult | { error: string }> {
  const admin = db();
  const link = await loadLink(userId, admin);
  if (!link?.box.refresh_token) return { error: "Gmail isn't connected." };
  const stamp = (patch: Record<string, unknown>) => admin.from("gmail_link").update({ ...patch, last_sync_at: new Date().toISOString() }).eq("user_id", userId);
  try {
    const token = await accessToken(f, link.box);
    const seen = await allRows<{ message_id: string }>((a, b) => admin.from("affirm_events").select("message_id").eq("user_id", userId).order("message_id").range(a, b));
    const known = new Set(seen.map((r) => r.message_id));
    // The whole 3 years until one read has finished; after that, the last 30 days. Mail already saved is skipped, so a
    // read that stopped halfway carries on where it left off.
    const ids = (await listIds(f, token, `${AFFIRM_QUERY} newer_than:${link.row.last_result ? "30d" : "3y"}`)).filter((id) => !known.has(id));
    const events: AffirmEvent[] = [];
    let saved = 0;
    const save = async () => {
      const batch = events.slice(saved);
      for (let i = 0; i < batch.length; i += 200) {
        const { error } = await admin.from("affirm_events").upsert(batch.slice(i, i + 200).map((e) => ({ user_id: userId, ...e })), { onConflict: "user_id,message_id", ignoreDuplicates: true });
        if (error) throw error;
      }
      saved = events.length;
    };
    await readEach(f, token, ids, async (m) => {
      events.push(parseAffirm(m, tz) ?? { message_id: m.id, kind: "other", loan_id: null, merchant: null, amount: null, event_date: null, data: {} });
      if (events.length - saved >= 40) await save();
    });
    await save();
    const result = { read: ids.length, new_events: events.filter((e) => e.kind !== "other").length, ...(await applyPlans(admin, userId, today)) };
    await stamp({ last_error: null, last_result: result });
    return result;
  } catch (e) {
    const code = e instanceof GmailError ? e.code : "api";
    // GmailError's message is "code: HTTP status reasons", never a token or mail text.
    console.error("[bagman] gmail reader:", e instanceof GmailError ? e.message : (e as Error).message);
    await stamp({ last_error: ERRORS[code] ?? ERRORS.api });
    return { error: ERRORS[code] ?? ERRORS.api };
  }
}

/** Plans from every saved email; each open plan on a hand-added loan, which then shows what the emails say is owed. */
export async function applyPlans(admin: SupabaseClient, userId: string, today: string) {
  const rows = await allRows<AffirmEvent & { amount: number | null }>((a, b) =>
    admin.from("affirm_events").select("message_id, kind, loan_id, merchant, amount, event_date, data").eq("user_id", userId).neq("kind", "other").order("message_id").range(a, b));
  const plans = foldPlans(rows.map((r) => ({ ...r, amount: r.amount == null ? null : Number(r.amount) })) as AffirmEvent[], today);
  const { data: loans } = await admin.from("accounts").select("id, name, debt_payment, pay_amount, pay_match, affirm_loan_id, pay_by_hand").eq("user_id", userId).eq("manual", true).eq("type", "loan");
  const steps = linkPlans(plans, ((loans ?? []) as LoanAccount[]).map((l) => ({ ...l, debt_payment: l.debt_payment == null ? null : Number(l.debt_payment), pay_amount: l.pay_amount == null ? null : Number(l.pay_amount) })));
  const accountOf = new Map<string, string>();
  let loans_linked = 0, loans_created = 0;
  for (const s of steps) {
    const p = plans.find((x) => x.loan_id === s.loan_id)!;
    const before = s.kind === "link" ? (loans ?? []).find((l) => l.id === s.account_id) : undefined;
    const fields = loanFields(p, today, !!before?.pay_by_hand);
    if (s.kind === "link") {
      if (!before?.affirm_loan_id) loans_linked++;
      const { error: e } = await admin.from("accounts").update({ affirm_loan_id: p.loan_id, ...fields }).eq("id", s.account_id).eq("user_id", userId);
      if (e) throw e;
      accountOf.set(p.loan_id, s.account_id);
    } else {
      const { data: made, error: e } = await admin.from("accounts").insert({
        user_id: userId, name: s.name, type: "loan", subtype: "bnpl", manual: true, included: true, pay_match: "affirm", affirm_loan_id: p.loan_id, cal_review: "new", ...fields,
      }).select("id").single();
      if (e) throw e;
      loans_created++;
      accountOf.set(p.loan_id, made.id as string);
    }
  }
  const now = new Date().toISOString();
  if (plans.length) {
    const { error: e } = await admin.from("affirm_plans").upsert(plans.map((p) => ({
      user_id: userId, loan_id: p.loan_id, merchant: p.merchant, amount: p.amount, total: p.total, finance_charge: p.finance_charge, schedule: p.schedule,
      status: p.status, paid: p.paid, remaining: p.remaining, next_due: p.next_due, next_amount: p.next_amount, per_payment: p.per_payment,
      account_id: accountOf.get(p.loan_id) ?? null, updated_at: now,
    })), { onConflict: "user_id,loan_id" });
    if (e) throw e;
  }
  return { plans_open: plans.filter((p) => p.status === "open").length, plans_paid: plans.filter((p) => p.status === "paid").length, loans_linked, loans_created };
}

// What a linked loan shows. Only what the emails know; a plan with no balance yet leaves the loan's own numbers alone.
// byHand: you set this loan's payment, day or next date yourself (pay_by_hand, migration 0046): the emails still
// update what's owed, never those.
export function loanFields(p: Plan, today: string, byHand = false) {
  if (p.remaining == null) return {};
  if (byHand) return { current_balance: p.remaining, owed_as_of: today, ...(p.amount != null ? { original_amount: p.amount } : {}) };
  return {
    current_balance: p.remaining, owed_as_of: today,
    ...(p.per_payment != null ? { debt_payment: p.per_payment } : {}),
    ...(p.amount != null ? { original_amount: p.amount } : {}),
    // The next payment's date, not just its day: a plan whose first payment is months away puts nothing on the
    // calendar before it.
    ...(p.next_due ? { pay_day: Number(p.next_due.slice(8, 10)), pay_next: p.next_due } : {}),
  };
}
