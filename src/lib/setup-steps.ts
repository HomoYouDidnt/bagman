// Home's "Finish setting up" card: what's left after the setup assistant, in the order it's worth doing.
// Pure: `node src/lib/setup-steps.test.ts` runs it.

// The setup assistant's steps (Onboarding.tsx), in order. Here, not in that client file, so /welcome can read them.
export const WELCOME_STEPS = ["country", "start", "simplefin", "keys", "bank", "money", "goal", "result"] as const;
export type WelcomeStep = (typeof WELCOME_STEPS)[number];

export type SetupFacts = { realBank: boolean; practice: number; payKnown: boolean; billsLeft: number; goals: number };
export type SetupStep = { key: string; label: string; done: boolean; href: string };

export function setupSteps(f: SetupFacts): SetupStep[] {
  return [
    { key: "bank", label: "Connect your real bank", done: f.realBank, href: "/welcome?step=start" },
    { key: "practice", label: f.practice === 1 ? "Clear the practice bank" : "Clear the practice banks", done: f.practice === 0, href: "/settings#banks" },
    { key: "pay", label: "Check your pay", done: f.payKnown, href: "/" },
    { key: "bills", label: f.billsLeft ? `Check ${f.billsLeft} ${f.billsLeft === 1 ? "bill" : "bills"} Bagman found` : "Check your bills", done: f.realBank && f.billsLeft === 0, href: "/calendar" },
    { key: "goal", label: "Pick what you're working toward", done: f.goals > 0, href: "/welcome?step=goal" },
  ];
}

/** "3 of 5 done", or null once everything is done. */
export function setupLeft(steps: SetupStep[]): string | null {
  const done = steps.filter((s) => s.done).length;
  return done === steps.length ? null : `${done} of ${steps.length} done`;
}
