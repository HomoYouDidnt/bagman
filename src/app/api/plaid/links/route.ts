import { NextResponse } from "next/server";
import { linkCount } from "@/lib/link-count";
import { createClient } from "@/utils/supabase/server";

// How many of Plaid's 10 free bank links these keys have used, and which banks were linked before.
export async function GET() {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: "Not signed in" }, { status: 401 });
  return NextResponse.json(await linkCount(supabase));
}
