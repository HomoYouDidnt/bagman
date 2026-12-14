import { redirect } from "next/navigation";
import { MoneyProvider } from "@/components/Money";
import { Onboarding } from "@/components/Onboarding";
import { WELCOME_STEPS as STEPS, type WelcomeStep as Step } from "@/lib/setup-steps";
import { COUNTRIES, countryOf } from "@/lib/countries";
import { getUser, today as userToday, userTz } from "@/lib/data";
import { fmtFor, ymd } from "@/lib/format";
import { addChoices } from "@/lib/providers";
import { currentEnv } from "@/lib/setup";
import { billsToCheck, payFound, practiceItems } from "@/lib/setup-progress";

// The setup assistant (Onboarding.tsx). The app layout sends new users here until it's done (profile.onboarding).
// No country yet starts at the country picker; otherwise it resumes at the saved step. ?step= reopens a step later,
// from Settings' "Setup guide", Home's setup card, the practice banner and the add-a-bank pages.
export default async function WelcomePage({ searchParams }: { searchParams: Promise<{ step?: string }> }) {
  const [{ supabase, user }, tz, sp] = await Promise.all([getUser(), userTz(), searchParams]);
  if (!user) redirect("/login");
  const profile = user.user_metadata?.profile ?? {};
  const finished = !profile.onboarding || profile.onboarding === "done";
  const asked = STEPS.includes(sp.step as Step) && sp.step !== "country" && sp.step !== "result" ? (sp.step as Step) : null;
  if (profile.country && finished && !asked) redirect("/");
  const reopened = !!(profile.country && finished && asked);
  const step = (!profile.country ? "country" : asked ?? profile.onboarding) as Step;
  // Setup step 3 already asked where they live. Onboarding uses that instead of asking again. "Somewhere else" still asks, for the currency.
  const env = currentEnv();
  const setupCountry = COUNTRIES.some((c) => c.code === env.BAGMAN_COUNTRY) ? env.BAGMAN_COUNTRY : undefined;
  const choices = addChoices(countryOf(profile.country ?? setupCountry).code);
  const day = ymd(await userToday());
  const notPay = (user.user_metadata?.not_pay as string[] | undefined) ?? [];
  const wantsMoney = !!profile.country;
  const [practice, pay, bills] = await Promise.all([
    practiceItems(user.id).catch(() => []),
    wantsMoney ? payFound(supabase, user.id, day, notPay).catch(() => null) : null,
    wantsMoney ? billsToCheck(supabase, user.id, day).catch(() => []) : [],
  ]);
  const plaidLive = choices.bank === "plaid" && !choices.plaidMissing && env.PLAID_ENV === "production";
  return (
    <MoneyProvider fmt={{ ...fmtFor(profile), tz }}>
      <main className="min-h-screen bg-canvas px-4 py-10 md:py-16 flex justify-center">
        <Onboarding profile={profile} start={step} setupCountry={setupCountry} choices={choices} setup={{ plaidLive, practice, pay, bills, reopened }} />
      </main>
    </MoneyProvider>
  );
}
