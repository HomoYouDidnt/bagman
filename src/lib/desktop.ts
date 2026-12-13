import "server-only";
import { timingSafeEqual } from "node:crypto";
import { createClient as createPlain, type SupabaseClient, type User } from "@supabase/supabase-js";
import { createAdminClient } from "@/utils/supabase/admin";

// The desktop app (desktop/main.cjs) starts this server with BAGMAN_DESKTOP_KEY: a random secret made fresh on every
// launch and known only to the app's own process. With it, the app signs its one user in without an email code and
// asks for background syncs. Without it (a normal browser copy of Bagman) every desktop route is a 404.
const KEY = () => process.env.BAGMAN_DESKTOP_KEY ?? "";
export const desktopOn = () => KEY().length >= 32;

export function keyOk(given: string | null | undefined): boolean {
  const want = Buffer.from(KEY()), got = Buffer.from(given ?? "");
  return desktopOn() && want.length === got.length && timingSafeEqual(want, got);
}

// The desktop app is for one person: the email the app was set up with, else the only user there is. A brand-new
// database gets that user made here, so there's no sign-up step.
export async function desktopUser(): Promise<User | null> {
  const admin = createAdminClient();
  const email = process.env.BAGMAN_DESKTOP_EMAIL?.trim().toLowerCase();
  const { data } = await admin.auth.admin.listUsers({ perPage: 50 });
  const users = data?.users ?? [];
  const found = email ? users.find((u) => u.email?.toLowerCase() === email) : users.length === 1 ? users[0] : undefined;
  if (found) return found;
  if (users.length) return null; // several people and no email set: don't guess whose money to show
  const { data: made, error } = await admin.auth.admin.createUser({ email: email || "me@bagman.local", email_confirm: true });
  if (error) throw error;
  return made.user;
}

// A one-time sign-in for the desktop user: the magic-link hash the server then trades for a session.
export async function desktopLinkHash(user: User): Promise<string> {
  const { data, error } = await createAdminClient().auth.admin.generateLink({ type: "magiclink", email: user.email! });
  if (error) throw error;
  return data.properties.hashed_token;
}

// A Supabase client signed in as the desktop user (row-level security applies), for work with no browser attached.
export async function desktopClient(): Promise<{ supabase: SupabaseClient; user: User } | null> {
  const user = await desktopUser();
  if (!user?.email) return null;
  const supabase = createPlain(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!, { auth: { persistSession: false, autoRefreshToken: false } });
  const { data, error } = await supabase.auth.verifyOtp({ type: "magiclink", token_hash: await desktopLinkHash(user) });
  if (error || !data.user) return null;
  return { supabase, user: data.user };
}
