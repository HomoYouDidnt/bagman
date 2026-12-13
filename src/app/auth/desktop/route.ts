import { NextResponse } from "next/server";
import { desktopLinkHash, desktopOn, desktopUser, keyOk } from "@/lib/desktop";
import { createClient } from "@/utils/supabase/server";

// The desktop app opens this on start (and whenever Bagman would show the sign-in page) to sign its user in.
// Needs the app's per-launch key, so no other program or website on this computer can use it.
export async function GET(request: Request) {
  const url = new URL(request.url);
  if (!desktopOn()) return new NextResponse("Not found", { status: 404 });
  if (!keyOk(url.searchParams.get("k"))) return new NextResponse("Forbidden", { status: 403 });
  const next = url.searchParams.get("next") ?? "/";
  // A relative address: the window stays on the host it opened (127.0.0.1), where the sign-in cookies are.
  const back = (path: string) => new NextResponse(null, { status: 303, headers: { location: path } });
  try {
    const user = await desktopUser();
    if (!user) return back(`/login?error=${encodeURIComponent("This database has more than one person in it. Set your email in the desktop app's settings.")}`);
    const supabase = await createClient();
    const { error } = await supabase.auth.verifyOtp({ type: "magiclink", token_hash: await desktopLinkHash(user) });
    if (error) return back(`/login?error=${encodeURIComponent(error.message)}`);
  } catch (e) {
    return back(`/login?error=${encodeURIComponent(e instanceof Error ? e.message : "Couldn't sign in")}`);
  }
  return back(next.startsWith("/") && !next.startsWith("//") ? next : "/");
}
