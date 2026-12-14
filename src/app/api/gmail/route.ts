import { NextResponse } from "next/server";
import { disconnect, loadLink, readerOn, saveClient, syncAffirm } from "@/lib/affirm-sync";
import { userTz } from "@/lib/data";
import { todayIn } from "@/lib/format";
import { authUrl, pkce, validClientId, validClientSecret } from "@/lib/gmail";
import { putPending } from "@/lib/gmail-pending";
import { sameOrigin } from "@/lib/setup";
import { createClient } from "@/utils/supabase/server";

// Settings > Banks > "Affirm from Gmail". Only the signed-in user's own reader. The client secret and tokens never
// come back out: the page sees whether they're set, the Gmail address, and the plans.
const LOOPBACK = /^(127\.0\.0\.1|localhost|\[::1\]):\d+$/;

async function me() {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  return user ? { supabase, user } : null;
}

export async function GET() {
  const m = await me();
  if (!m) return NextResponse.json({ error: "Not signed in" }, { status: 401 });
  if (!readerOn()) return NextResponse.json({ available: false });
  const link = await loadLink(m.user.id);
  const { data: plans } = await m.supabase.from("affirm_plans").select("loan_id, merchant, amount, status, remaining, next_due, next_amount, account_id").eq("user_id", m.user.id).order("next_due", { ascending: true, nullsFirst: false });
  return NextResponse.json({
    available: true,
    hasClient: !!link,
    clientId: link?.box.client_id ?? null,
    connected: !!link?.box.refresh_token,
    email: link?.row.email ?? null,
    lastSync: link?.row.last_sync_at ?? null,
    lastError: link?.row.last_error ?? null,
    lastResult: link?.row.last_result ?? null,
    plans: plans ?? [],
  });
}

export async function POST(request: Request) {
  const m = await me();
  if (!m) return NextResponse.json({ error: "Not signed in" }, { status: 401 });
  if (!readerOn()) return NextResponse.json({ error: "The Gmail reader works in the desktop app only." }, { status: 404 });
  const host = request.headers.get("host") ?? "";
  if (!sameOrigin(request) || !LOOPBACK.test(host)) return NextResponse.json({ error: "Only from Bagman on this computer." }, { status: 403 });
  const body = (await request.json().catch(() => ({}))) as { action?: string; client_id?: string; client_secret?: string };

  if (body.action === "client") {
    const id = (body.client_id ?? "").trim(), secret = (body.client_secret ?? "").trim();
    if (!validClientId(id)) return NextResponse.json({ error: "That doesn't look like a Google client ID (it ends in .apps.googleusercontent.com)." }, { status: 400 });
    if (!validClientSecret(secret)) return NextResponse.json({ error: "That doesn't look like a Google client secret." }, { status: 400 });
    await saveClient(m.user.id, id, secret);
    return NextResponse.json({ ok: true });
  }
  if (body.action === "connect") {
    const link = await loadLink(m.user.id);
    if (!link) return NextResponse.json({ error: "Add the client ID and secret first." }, { status: 400 });
    // Loopback redirect on this same server: Google sends the browser back here, to 127.0.0.1 only.
    const redirect = `http://127.0.0.1:${host.split(":").pop()}/api/gmail/callback`;
    const { verifier, challenge } = pkce();
    const state = putPending({ userId: m.user.id, verifier, redirect });
    return NextResponse.json({ url: authUrl({ clientId: link.box.client_id, redirect, state, challenge }) });
  }
  if (body.action === "sync") {
    const tz = await userTz();
    const r = await syncAffirm(m.user.id, todayIn(tz), fetch, tz);
    return NextResponse.json(r, { status: "error" in r ? 502 : 200 });
  }
  if (body.action === "disconnect") {
    await disconnect(m.user.id);
    return NextResponse.json({ ok: true });
  }
  return NextResponse.json({ error: "Unknown action" }, { status: 400 });
}
