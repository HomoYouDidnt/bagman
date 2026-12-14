import { NextResponse } from "next/server";
import { userTz } from "@/lib/data";
import { todayIn } from "@/lib/format";
import { syncAllForUser } from "@/lib/sync-user";
import { createClient } from "@/utils/supabase/server";

// "Sync now". The desktop app also syncs in the background (api/desktop/tick). Add Plaid's SYNC_UPDATES_AVAILABLE
// webhook once the app is deployed.
export async function POST() {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: "Not signed in" }, { status: 401 });
  return NextResponse.json({ ok: true, results: await syncAllForUser(user.id, todayIn(await userTz())) });
}
