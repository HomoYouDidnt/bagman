import { NextResponse } from "next/server";
import { createClient } from "@/utils/supabase/server";

export async function GET(request: Request) {
  const { searchParams, origin } = new URL(request.url);
  const code = searchParams.get("code");
  if (code) {
    const supabase = await createClient();
    const { error } = await supabase.auth.exchangeCodeForSession(code);
    if (!error) return home(origin);
    console.error("[bagman] sign-in link:", error.message);
  }
  return NextResponse.redirect(`${origin}/login?error=link`);
}

async function home(origin: string) {
  return NextResponse.redirect(`${origin}/`);
}
