import { NextResponse } from "next/server";
import { linkSimplefin } from "@/lib/sync";
import { createClient } from "@/utils/supabase/server";

// Connects SimpleFIN from a pasted setup token. The answer is the test: accounts and banks it brought in, or plain words
// for what's wrong (a used token, a web address pasted, an unpaid subscription). The token and the access URL it turns
// into are never logged or sent back.
export async function POST(request: Request) {
  const { data: { user } } = await (await createClient()).auth.getUser();
  if (!user) return NextResponse.json({ error: "Not signed in" }, { status: 401 });
  const body = (await request.json().catch(() => ({}))) as { token?: unknown };
  const token = typeof body.token === "string" ? body.token.slice(0, 4000) : "";
  try {
    const r = await linkSimplefin(user.id, token);
    return NextResponse.json({ ok: true, accounts: r.accounts, banks: r.banks, added: r.added, notices: r.notices ?? [], waited: !!r.waited, handover: r.handover });
  } catch (e) {
    const code = (e as { code?: unknown })?.code;
    const mine = typeof code === "string" && code.startsWith("SFIN_");
    console.error("[bagman] simplefin link:", mine ? code : e instanceof Error ? e.name : "error"); // never the token or the URL
    return NextResponse.json({ error: mine && e instanceof Error ? e.message : "Bagman couldn't connect SimpleFIN. Try again in a moment." }, { status: mine ? 400 : 500 });
  }
}
