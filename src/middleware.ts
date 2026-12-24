import type { NextRequest } from "next/server";
import { updateSession } from "@/utils/supabase/middleware";

export const middleware = (request: NextRequest) => updateSession(request);

// Skipped: static files, and routes that check their own caller (the desktop app's key, the AI apps' token, Google's reply).
export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico|api/agent|api/desktop|api/gmail/callback|.*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)"],
};
