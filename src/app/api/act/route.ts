import { NextResponse } from "next/server";
import { sameOrigin } from "@/lib/setup";
import { createClient } from "@/utils/supabase/server";
import { today as userToday } from "@/lib/data";
import { ymd } from "@/lib/format";
import { runAction } from "@/lib/actions/act";

// Runs one of Bagman's actions (lib/actions/catalog.ts) for the person signed in on this page: the app's own buttons,
// and Ask Bagman's offers once the person presses Apply on them. Only a page of this app with its sign-in cookie gets
// here: no agent token, no other site, no AI tool. A "typed" action (deleting) needs its word typed in.
export async function POST(request: Request) {
  if (!sameOrigin(request) || request.headers.get("authorization")) return NextResponse.json({ error: "Request didn't come from this page." }, { status: 403 });
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: "Not signed in" }, { status: 401 });
  const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
  const r = await runAction(supabase, user.id, ymd(await userToday()), body);
  return r.ok ? NextResponse.json(r) : NextResponse.json({ error: r.error }, { status: r.status });
}
