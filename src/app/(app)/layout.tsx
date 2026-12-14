import { Settings } from "lucide-react";
import { AutoSync } from "@/components/AutoSync";
import { cookies, headers } from "next/headers";
import Link from "next/link";
import { redirect } from "next/navigation";
import { AssistantProvider } from "@/components/Assistant";
import { LinkAlert } from "@/components/LinkAlert";
import { PracticeBanner } from "@/components/PracticeBanner";
import { UpdateBanner } from "@/components/DesktopUpdates";
import { Logo } from "@/components/Logo";
import { MoneyProvider } from "@/components/Money";
import { Nav, PageTitle, SectionTabs, ThemeToggle, TimeZoneCookie } from "@/components/Nav";
import { countryOf } from "@/lib/countries";
import { amountsHidden, getUser, userTz } from "@/lib/data";
import { HideAmounts } from "@/components/HideAmounts";
import { fmtFor, todayIn } from "@/lib/format";
import { linkHealth, needsUser } from "@/lib/link-health";
import { modeOf } from "@/lib/privacy";
import { isSimple, SIMPLE_COOKIE } from "@/lib/simple-mode";
import { createClient } from "@/utils/supabase/server";

// Accounts made before country support are treated as US (countryOf default) and get a dashboard nudge instead.
const FIRST_RUN_SINCE = "2026-10-22";

export default async function AppLayout({ children }: { children: React.ReactNode }) {
  const [{ user }, tz, hide] = await Promise.all([getUser(), userTz(), amountsHidden()]);
  const profile = user?.user_metadata?.profile;
  // created_at isn't in the token, so only users with no country pay for the full user record.
  // If that lookup fails (a dropped call, a dev recompile), treat the user as new: the picker is harmless, skipping it is not.
  if (user && !profile?.country && ((await (await createClient()).auth.getUser()).data.user?.created_at ?? FIRST_RUN_SINCE) >= FIRST_RUN_SINCE) redirect("/welcome");
  // Onboarding left halfway resumes where it stopped. Its "Add accounts another way" link opens /accounts/add.
  if (user && profile?.onboarding && profile.onboarding !== "done" && !(await headers()).get("x-path")?.startsWith("/accounts/add")) redirect("/welcome");
  const today = todayIn(tz);
  // A bank is due a sync when it hasn't synced in 6 hours, or when its last sync came within 4 hours of linking
  // (Plaid fetches older history in the background after a link) and wasn't in the last 10 minutes.
  const { data: items } = user ? await (await createClient()).from("plaid_items").select("id, institution_name, provider, status, error, created_at, last_synced_at, consent_expires_at").eq("user_id", user.id) : { data: [] };
  const now = Date.now();
  const due = (items ?? []).some((i) => {
    const synced = i.last_synced_at ? Date.parse(i.last_synced_at) : 0;
    return now - synced > 6 * 3600e3 || (synced - Date.parse(i.created_at) < 4 * 3600e3 && now - synced > 10 * 60e3);
  });
  const cards = countryOf(profile?.country).cards;
  const simple = isSimple((await cookies()).get(SIMPLE_COOKIE)?.value);
  // Bank links that need the user, on every page but Accounts (which shows each one with its own button).
  const path = (await headers()).get("x-path") ?? "";
  const onAccounts = path.startsWith("/accounts");
  const linkIssues = onAccounts ? [] : needsUser(linkHealth(items ?? [], now));
  return (
    <MoneyProvider fmt={{ ...fmtFor(profile), tz, hide }}>
    <AssistantProvider aiMode={modeOf(user?.user_metadata)}>
      <TimeZoneCookie />
      <AutoSync due={due} />
      <aside className="md:w-60 md:h-screen md:sticky md:top-0 px-3 pt-4 md:pb-4 flex md:flex-col gap-4 md:gap-6">
        <div className="flex-1 md:flex-none flex items-center justify-between px-2">
          <Logo />
          {/* Settings lives on the gear, on the phone too (the phone bar has no room for it). */}
          <span className="flex items-center gap-3">
            <HideAmounts hidden={hide} />
            <Link href="/settings" prefetch aria-label="Settings" className="text-muted hover:text-ink"><Settings size={18} strokeWidth={1.6} /></Link>
          </span>
        </div>
        <Nav />
        <div className="hidden md:block mt-auto px-3 space-y-3">
          <ThemeToggle />
          <p className="text-[11px] text-muted leading-relaxed">Bagman is a personal project. Bank data comes from Plaid.</p>
        </div>
      </aside>
      <div className="flex-1 min-w-0 md:py-3 md:pr-3">
        <header className="px-4 md:px-6 py-4 md:pt-2"><PageTitle today={today} /></header>
        <main className="@container bg-canvas md:rounded-3xl px-4 md:px-6 pt-6 pb-24 md:pb-6 min-h-[calc(100vh-80px)]"><SectionTabs cards={cards} simple={simple} /><LinkAlert issues={linkIssues} /><UpdateBanner />{user && !path.startsWith("/settings") && <PracticeBanner userId={user.id} itemIds={(items ?? []).map((i) => i.id as string)} />}{children}</main>
      </div>
    </AssistantProvider>
    </MoneyProvider>
  );
}
