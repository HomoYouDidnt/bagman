// How Bagman words its nudges: the big-purchase alert, the taper's lines, "saved so far" and the weekly check-in.
// Same facts and the same numbers in every tone; only the words change. Saved in user_metadata.tone.
// Pure, no "@/" imports, so the tests run it under node.
//
// Blunt is honest and dry. It talks about the money and the numbers, never the person: no insults, nothing about
// anyone's worth, no swearing, nothing about weight, bodies or food choices. tone.test.ts checks every line for those.

export type Tone = "plain" | "gentle" | "blunt";
export const TONES: Tone[] = ["gentle", "plain", "blunt"];
export const DEFAULT_TONE: Tone = "plain";
export const TONE_LABEL: Record<Tone, string> = { gentle: "Gentle", plain: "Plain", blunt: "Blunt" };
export const TONE_WHAT: Record<Tone, string> = {
  gentle: "Kind and encouraging.",
  plain: "Just the facts.",
  blunt: "Straight to the point. About the money, never about you.",
};

/** The tone in a saved setting, or Plain for anything else (an old account, a typo, a value from a newer version). */
export const toneOf = (v: unknown): Tone => (v === "gentle" || v === "blunt" || v === "plain" ? v : DEFAULT_TONE);

/** One wording per tone. */
export type Words = Record<Tone, string>;
export const say = (w: Words, t: Tone | null | undefined) => w[toneOf(t)];

/** The weekly check-in's tone, added to the AI's instructions. The facts rules before it hold in every tone. */
export function checkinTone(t: Tone | null | undefined): string {
  return say({
    plain: "",
    gentle: "Tone: warm and encouraging. Say what went well first when the facts show it, and put problems as things that can be fixed.",
    blunt: "Tone: blunt and dry. Put the biggest problem first and don't soften it. Talk about the money, never the person: no insults, nothing about their worth, no swearing, nothing about weight, bodies or food choices.",
  }, t);
}
