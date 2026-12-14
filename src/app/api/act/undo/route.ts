import { NextResponse } from "next/server";
import { sameOrigin } from "@/lib/setup";
import { createClient } from "@/utils/supabase/server";
import { undoAction } from "@/lib/actions/act";

// Puts back one change from the activity log (Undo on a toast, or on More > Activity).
export async function POST(request: Request) {
  if (!sameOrigin(request) || request.headers.get("authorization")) return NextResponse.json({ error: "Request didn't come from this page." }, { status: 403 });
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: "Not signed in" }, { status: 401 });
  const { id } = (await request.json().catch(() => ({}))) as { id?: unknown };
  if (typeof id !== "string" || !/^[0-9a-f-]{36}$/i.test(id)) return NextResponse.json({ error: "Which one?" }, { status: 400 });
  const r = await undoAction(supabase, id);
  return r.ok ? NextResponse.json(r) : NextResponse.json({ error: r.error }, { status: r.status });
}
