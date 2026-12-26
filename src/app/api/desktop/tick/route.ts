import { NextResponse } from "next/server";
import { loadLink, readerOn, syncAffirm } from "@/lib/affirm-sync";
import { finderState, matchReceipts, syncReceipts } from "@/lib/receipt-sync";
import { shiftMonth, type CalEvent } from "@/lib/bills-calendar";
import { loadCalendar } from "@/lib/bills-calendar-load";
import { loadBigAlert } from "@/lib/big-alert-load";
import { desktopClient, desktopOn, keyOk } from "@/lib/desktop";
import { dayIn } from "@/lib/format";
import { loadLeft } from "@/lib/left-this-month-load";
import { linkHealth, needsUser } from "@/lib/link-health";
import { loadQuiet } from "@/lib/quiet-bank-load";
import { loadSignins } from "@/lib/signin-health-load";
import { runningSync, startSync } from "@/lib/refresh-job";
import { syncAllForUser } from "@/lib/sync-user";

// The desktop app's background work, while its window is closed: sync the banks, then say what's due tomorrow and
// what's left this month (the same number as Home, loadLeft), for its reminders. Only the app's own process has the key. Sends back names and amounts,
// never tokens.
export async function POST(request: Request) {
  if (!desktopOn()) return new NextResponse("Not found", { status: 404 });
  if (!keyOk(request.headers.get("x-bagman-desktop-key"))) return new NextResponse("Forbidden", { status: 403 });
  const body = (await request.json().catch(() => ({}))) as { sync?: boolean; tz?: string; refresh?: boolean };
  const me = await desktopClient();
  if (!me) return NextResponse.json({ error: "No one is signed up yet" }, { status: 409 });
  const { supabase, user } = me;

  const today = dayIn(body.tz).toISOString().slice(0, 10);
  let synced: { added: number; errors: number } | null = null;
  if (body.sync !== false) {
    // The background sync never asks the banks (Plaid checks them 1 to 4 times a day itself, and on a paid plan each
    // ask is billed). Only the tray's "Sync banks now", a person pressing it, sends refresh, and it's Sync now's own
    // run (src/lib/refresh-job.ts). A Sync now already running is joined, not run twice.
    const running = runningSync(user.id);
    const results = body.refresh === true ? (await startSync(user, today).job.promise).results
      : running ? (await running.promise.catch(() => null))?.results ?? await syncAllForUser(user.id, today)
      : await syncAllForUser(user.id, today);
    synced = { added: results.reduce((s, r) => s + r.added, 0), errors: results.filter((r) => r.error).length };
  }

  // Affirm mail, every six hours or so, when the user connected Gmail. A failure is saved for Settings, never thrown.
  let affirm: { read: number; new_events: number } | { error: string } | null = null;
  if (body.sync !== false && readerOn()) {
    const link = await loadLink(user.id);
    const last = link?.row.last_sync_at ? Date.parse(link.row.last_sync_at) : 0;
    if (link?.box.refresh_token && Date.now() - last > 5.5 * 3600 * 1000) {
      const r = await syncAffirm(user.id, today, fetch, body.tz).catch(() => ({ error: "failed" }));
      affirm = "error" in r ? { error: r.error } : { read: r.read, new_events: r.new_events };
    }
  }
  // Receipts: new store mail every six hours or so when the user turned the finder on (40 emails a time, so the tick
  // stays well inside its time), and a new bank charge may be the one a waiting receipt paid for.
  let receipts: { found: number; matched: number } | { error: string } | null = null;
  if (body.sync !== false) {
    const st = readerOn() ? await finderState(user.id).catch(() => null) : null;
    const last = st?.receipts_sync_at ? Date.parse(st.receipts_sync_at) : 0;
    if (st?.receipts_on && st.email && Date.now() - last > 5.5 * 3600 * 1000) {
      const r = await syncReceipts(user.id, fetch, 40).catch(() => ({ error: "failed" }));
      receipts = "error" in r ? { error: r.error } : { found: r.found, matched: r.matched };
    } else if (synced) {
      // every sync: a charge that came in may be the one a waiting receipt or an Amazon box paid for
      receipts = { found: 0, matched: await matchReceipts(user.id).catch(() => 0) };
    }
  }
  const tomorrow = new Date(Date.parse(today) + 864e5).toISOString().slice(0, 10);
  const month = today.slice(0, 7);
  const [{ cal, left: l }, nextCal] = await Promise.all([
    loadLeft(supabase, user.id, today),
    tomorrow.slice(0, 7) !== month ? loadCalendar(supabase, user.id, shiftMonth(month, 1), today) : null,
  ]);
  const due = [...cal.events, ...(nextCal?.events ?? [])].filter((e: CalEvent) => e.date === tomorrow && e.kind !== "income")
    .map((e) => ({ key: e.key, name: e.name, amount: e.amount, kind: e.kind, note: e.note ?? null }));
  // Bank connections that need him (sign in again, permission ending, stopped syncing): id, name and words only.
  const { data: items } = await supabase.from("plaid_items").select("id, institution_name, provider, status, error, created_at, last_synced_at, consent_expires_at");
  const links = needsUser(linkHealth(items ?? [], Date.now())).map(({ id, name, kind, text }) => ({ id, name, kind, text }));
  // Big purchases (your red flag): the charges this sync brought in that you'd want to hear about, with what's left
  // after them. A failure here never stops the rest of the tick.
  const big = await loadBigAlert(supabase, user.id, user.user_metadata, today, l).catch(() => null);
  // Sign-ins that lapse quietly (the assistant's CLI login, Google's sign-in for the Gmail reader): key, title, words.
  const signins = await loadSignins(user.id, user.user_metadata).catch(() => []);
  // Banks that went quiet (quiet-bank.ts): the link says it's fine but an account stopped showing anything new, judged
  // by its own rhythm against the day it last synced. Right after this tick's sync nothing is still running (settled).
  const quiet = (await loadQuiet(supabase, user.id, user.user_metadata, body.tz, { settled: !!synced }).catch(() => []))
    .map(({ key, kind, bank, account, days, title, text, path }) => ({ key, kind, bank, account, days, title, text, path }));
  return NextResponse.json({ today, tomorrow, synced, affirm, receipts, due, links, big, signins, quiet, left: l ? { left: l.left, perDay: l.perDay, daysLeft: l.daysLeft, bills: l.bills, cards: l.cards, income: l.income } : null });
}
