import { NextResponse } from "next/server";
import { sameOrigin } from "@/lib/setup";
import { createClient } from "@/utils/supabase/server";

// The user's answer on a repeat payment Bagman found: add it to the calendar, or say it isn't one. Runs as the user,
// so row security decides whose it is. A stream's shown/hidden moves with the answer (migration 0040 checks that).
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
type Item = { kind?: string; id?: string };

export async function POST(request: Request) {
  if (!sameOrigin(request)) return NextResponse.json({ error: "Request didn't come from this page." }, { status: 403 });
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: "Not signed in" }, { status: 401 });
  const b = (await request.json().catch(() => ({}))) as { add?: boolean; items?: Item[] };
  const items = Array.isArray(b.items) ? b.items.slice(0, 200) : [];
  if (!items.length || typeof b.add !== "boolean") return NextResponse.json({ error: "Which one?" }, { status: 400 });
  if (items.some((i) => !UUID.test(i.id ?? "") || (i.kind !== "stream" && i.kind !== "loan"))) return NextResponse.json({ error: "Which one?" }, { status: 400 });
  const review = b.add ? "yes" : "no";
  const streams = items.filter((i) => i.kind === "stream").map((i) => i.id!);
  const loans = items.filter((i) => i.kind === "loan").map((i) => i.id!);
  let done = 0;
  if (streams.length) {
    // Only ones still waiting: an answer given elsewhere (the Recurring page) isn't overwritten by a stale page.
    const { data, error } = await supabase.from("recurring").update({ cal_review: review, active: b.add }).in("id", streams).eq("cal_review", "new").select("id");
    if (error) return NextResponse.json({ error: "Couldn't save that." }, { status: 400 });
    done += data?.length ?? 0;
  }
  if (loans.length) {
    const { data, error } = await supabase.from("accounts").update({ cal_review: review }).in("id", loans).eq("type", "loan").eq("cal_review", "new").select("id");
    if (error) return NextResponse.json({ error: "Couldn't save that." }, { status: 400 });
    done += data?.length ?? 0;
  }
  return NextResponse.json({ ok: true, done });
}
