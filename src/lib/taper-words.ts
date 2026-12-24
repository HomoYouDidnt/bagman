// The taper card's nudge lines and "saved so far", in the tone you picked (tone.ts). Code builds every number; the
// tone only changes the words around them. Pure, no "@/" imports, so `node src/lib/tone.test.ts` runs it.
import type { SavedSoFar } from "./saved-so-far.ts";
import { say, type Tone } from "./tone.ts";

type Money = (n: number) => string;
type View = { pace: "under" | "ahead" | "over" | null; perWeek: number | null; daysLeft: number; held: boolean; atFloor: boolean };

/** Under the allowance: how much a week keeps you inside it. Over: that it's over (the card shows by how much). */
export function paceLine(v: View, tone: Tone | null | undefined, $: Money): string | null {
  if (v.pace == null) return null;
  if (v.pace === "over") return say({
    plain: "Over this month's allowance.",
    gentle: "You've gone past this month's allowance. A new month starts the count again.",
    blunt: "Over this month's allowance. Everything from here adds to it.",
  }, tone);
  const week = $(v.perWeek ?? 0), d = v.daysLeft, ahead = v.pace === "ahead";
  return say({
    plain: `About ${week} a week keeps you inside it for the ${d} days left${ahead ? ", a little ahead of pace so far" : ""}.`,
    gentle: `Around ${week} a week keeps you inside it for the ${d} days left.${ahead ? " You're a little ahead of pace, nothing to worry about yet." : ""}`,
    blunt: `${week} a week, at most, for the ${d} days left.${ahead ? " You're already ahead of pace." : ""}`,
  }, tone);
}

export function heldLine(tone: Tone | null | undefined): string {
  return say({
    plain: "Last month went well over, so this month keeps last month's allowance instead of cutting again.",
    gentle: "Last month went well over, so this month keeps last month's allowance. No cut until you're back on track.",
    blunt: "Last month went well over, so no cut this month. Same allowance, second try.",
  }, tone);
}

export function floorLine(tone: Tone | null | undefined): string {
  return say({
    plain: "At the floor: the allowance stops coming down here.",
    gentle: "You've reached the floor, so the allowance stays here from now on. Nice work.",
    blunt: "At the floor. It goes no lower, so this is the number to hold.",
  }, tone);
}

/** "Saved so far" in one or two sentences, or null while Bagman is still learning your usual month. */
export function savedLine(s: SavedSoFar, tone: Tone | null | undefined, $: Money): string | null {
  if (s.state === "learning") return null;
  if (s.state === "even") return say({
    plain: "Right on your usual pace this month, so nothing saved yet.",
    gentle: "You're right on your usual pace this month.",
    blunt: "Right on your usual pace. Nothing saved yet.",
  }, tone);
  if (s.state === "over") {
    const o = $(s.over);
    return say({
      plain: `${o} over your usual pace this month, so nothing saved yet.`,
      gentle: `You're ${o} over your usual pace this month. A few quiet days would bring it back.`,
      blunt: `${o} over your usual pace this month. Nothing saved.`,
    }, tone);
  }
  const saved = $(s.saved), year = s.year != null ? $(s.year) : null;
  return say({
    plain: `${saved} under your usual pace this month.${year ? ` At this pace, about ${year} a year.` : ""}`,
    gentle: `You're ${saved} under your usual pace this month.${year ? ` Keep it up and that's about ${year} a year.` : ""}`,
    blunt: `${saved} under your usual pace this month.${year ? ` Hold it and that's ${year} a year.` : ""}`,
  }, tone);
}
