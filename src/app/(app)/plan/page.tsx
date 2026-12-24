import { Contributions } from "@/components/Contributions";
import { EmptyBank } from "@/components/EmptyBank";
import { MoneyPlan, type PlanState } from "@/components/MoneyPlan";
import { PlanChat } from "@/components/PlanChat";
import { PlanContext } from "@/components/PlanContext";
import { ProfileForm, type Profile } from "@/components/ProfileForm";
import { planQuestions } from "@/lib/advice";
import { getUser, today, typicalMonthly } from "@/lib/data";
import { money0, ymd } from "@/lib/format";
import { loadPlan } from "@/lib/plan-facts";

export default async function Plan() {
  const { supabase, user } = await getUser();
  const now = await today(); // the tz cookie, no database call
  const [state, { count }, typical] = await Promise.all([
    loadPlan(supabase, user!.id),
    // every account: only whether anything is linked yet
    supabase.from("accounts").select("id", { count: "exact", head: true }).eq("user_id", user!.id),
    typicalMonthly(supabase, user!.id, ymd(now)),
  ]);
  const meta = user!.user_metadata ?? {};
  const profile = (meta.profile ?? {}) as Profile;
  // The money profile and this year's contributions (from the old Optimize page). Settings links here as /plan#profile.
  // Contributions has the box for money put in outside a linked account, which the plan's room moves count.
  const profileCards = (
    <div className="grid grid-cols-1 gap-6 @5xl:grid-cols-[1.6fr_1fr] items-start">
      <ProfileForm initial={profile} />
      <Contributions profile={profile} />
    </div>
  );
  if (!count)
    return (
      <div className="space-y-6">
        <EmptyBank title="Your money plan" body="Link a bank and Bagman AI audits your bills, subscriptions, cards and cash for moves that save or earn money." />
        {profileCards}
      </div>
    );
  // The name drafts sign off with: the account's own name, else the start of the email ("sam.k@" -> "Sam").
  const word = (user!.email ?? "").split("@")[0].match(/[a-z]+/i)?.[0] ?? "";
  const name = (meta.full_name || meta.name || (word && word[0].toUpperCase() + word.slice(1)) || "[Your name]") as string;
  // The savings rate, from the old For you page: the one thing on it the plan didn't already say.
  const rate = typical && typical.income > 0 ? (typical.income - typical.spend) / typical.income : null;
  return (
    <>
      {rate != null && (
        <p className="text-sm text-muted mb-5 max-w-3xl">
          In a typical month {money0(typical!.income)} comes in and {money0(typical!.spend)} goes out.{" "}
          {rate >= 0 ? <>You save {Math.round(rate * 100)}% of it.</> : <span className="text-bad">That&apos;s {money0(typical!.spend - typical!.income)} more out than in.</span>}
        </p>
      )}
      {/* The plan, written by your AI from your accounts, then a place to talk it through, then what it's built on. */}
      <div className="space-y-6">
        <MoneyPlan initial={JSON.parse(JSON.stringify(state)) as PlanState} today={ymd(now)} name={name} />
        <PlanContext initial={typeof profile.notes === "string" ? profile.notes : ""} />
        <PlanChat topics={planQuestions(profile.country)} />
        {profileCards}
      </div>
    </>
  );
}
