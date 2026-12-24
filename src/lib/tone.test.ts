// Run: node --no-warnings src/lib/tone.test.ts
// Gentle, Plain and Blunt say the same facts: every line keeps the same numbers in every tone, and Blunt stays about
// the money, never the person. Sample data only.
import assert from "node:assert/strict";
import { budgetLine, hitText, type BigHit, type BigSetting } from "./big-alert.ts";
import { savedSoFar } from "./saved-so-far.ts";
import { floorLine, heldLine, paceLine, savedLine } from "./taper-words.ts";
import { checkinTone, DEFAULT_TONE, TONES, toneOf, type Tone } from "./tone.ts";

const $ = (n: number) => `$${Math.round(n).toLocaleString("en-US")}`;
// Every number in a line, as written ($1,204, 3x, 11 days), in order.
const numbers = (s: string | null) => (s ?? "").match(/\$?\d[\d,.]*x?/g)?.map((n) => n.replace(/[.,]$/, "")) ?? [];
// Things Blunt (or any tone) must never say: insults, worth, swearing, bodies and food shaming.
const NEVER = /\b(stupid|idiot|dumb|lazy|pathetic|loser|useless|worthless|failure|irresponsible|ashamed|shame|disgrac\w*|embarrass\w*|damn|hell|crap|shit|fuck\w*|fat|weight|diet|calorie\w*|greedy|careless|childish|grow up)\b/i;

/** Builds a line in each tone and checks they carry the same numbers and none says what it mustn't. */
function sameFacts(what: string, line: (t: Tone) => string | null) {
  const out = TONES.map((t) => [t, line(t)] as const);
  const plain = numbers(line("plain"));
  for (const [t, s] of out) {
    assert.deepEqual(numbers(s), plain, `${what}: ${t} changed the numbers: "${s}" vs "${line("plain")}"`);
    assert.ok(!NEVER.test(s ?? ""), `${what}: ${t} says something it mustn't: "${s}"`);
    assert.ok(!/—/.test(s ?? ""), `${what}: no em dashes`);
  }
  // The tones really differ (except where a tone has nothing to add).
  assert.ok(new Set(out.map(([, s]) => s)).size >= 2, `${what}: every tone reads the same`);
  return Object.fromEntries(out) as Record<Tone, string | null>;
}

// 1. Unknown or missing settings read as Plain; Plain is the default.
assert.equal(DEFAULT_TONE, "plain");
for (const v of [undefined, null, "", "BLUNT", "rude", 3, {}]) assert.equal(toneOf(v), "plain", String(v));
assert.equal(toneOf("blunt"), "blunt");
assert.equal(toneOf("gentle"), "gentle");

// 2. The big-purchase alert: each reason, in each tone.
const s: BigSetting = { on: true, amount: 200, usual: true };
const hit = (o: Partial<BigHit>): BigHit => ({ id: "t1", date: "2026-12-20", name: "Lantern Outfitters", store: "lantern outfitters", account: "a1", amount: 342.1, why: "amount", ...o });
for (const [what, h] of [["amount", hit({})], ["usual", hit({ why: "usual", usual: 41.25, amount: 129.99 })], ["affirm", hit({ affirm: true, account: "affirm" })]] as const) {
  const lines = sameFacts(`alert ${what}`, (t) => hitText(h, s, t).body);
  for (const t of TONES) {
    assert.equal(hitText(h, s, t).title, hitText(h, s).title, "the title is the same in every tone");
    assert.equal(hitText(h, s, t).path, hitText(h, s).path);
  }
  assert.equal(hitText(h, s).body, lines.plain, "no tone means Plain");
}
// Plain is word for word what the alert said before tones.
assert.equal(hitText(hit({}), s, "plain").body, "Over your $200 flag.");
assert.equal(hitText(hit({ why: "usual", usual: 41.25, amount: 129.99 }), s, "plain").body, "About 3x what you usually spend there ($41.25).");

// 3. "Can your budget take it?", every combination.
for (const [left, allowance] of [
  [{ left: 412.4, perDay: 37.49, daysLeft: 11 }, null], [{ left: -88 }, null], [{ left: 100 }, { left: -20 }], [null, { left: 55 }],
  [{ left: 1204, perDay: 109.45, daysLeft: 11 }, { left: 310 }],
] as const) sameFacts(`budget ${JSON.stringify([left, allowance])}`, (t) => budgetLine(left, allowance, t));
assert.equal(budgetLine({ left: 412.4, perDay: 37.49, daysLeft: 11 }, null, "plain"), "Left this month after it: $412, about $37 a day.");
assert.equal(budgetLine(null, null, "blunt"), "", "nothing to say is nothing in every tone");

// 4. The taper's nudges.
const view = { pace: "under" as const, perWeek: 142.6, daysLeft: 8, held: false, atFloor: false };
sameFacts("pace under", (t) => paceLine(view, t, $));
sameFacts("pace ahead", (t) => paceLine({ ...view, pace: "ahead" }, t, $));
sameFacts("pace over", (t) => paceLine({ ...view, pace: "over" }, t, $));
assert.equal(paceLine({ ...view, pace: null }, "blunt", $), null);
assert.equal(paceLine({ ...view, pace: "ahead" }, "plain", $), "About $143 a week keeps you inside it for the 8 days left, a little ahead of pace so far.");
sameFacts("held", (t) => heldLine(t));
sameFacts("floor", (t) => floorLine(t));

// 5. Saved so far: under (with and without a year), even, over.
for (const [what, i] of [
  ["under", { baseline: 930, today: "2026-12-10", spent: 200 }], ["under, too early for a year", { baseline: 930, today: "2026-12-03", spent: 40 }],
  ["even", { baseline: 930, today: "2026-12-10", spent: 300 }], ["over", { baseline: 930, today: "2026-12-20", spent: 1100 }],
] as const) sameFacts(`saved ${what}`, (t) => savedLine(savedSoFar(i), t, $));
assert.equal(savedLine(savedSoFar({ baseline: 930, today: "2026-12-10", spent: 200 }), "plain", $), "$100 under your usual pace this month. At this pace, about $3,653 a year.");
assert.equal(savedLine({ state: "learning" }, "blunt", $), null);

// 6. The weekly check-in's instruction: Plain adds nothing, Blunt carries its limits with it.
assert.equal(checkinTone("plain"), "");
assert.equal(checkinTone(undefined), "");
assert.match(checkinTone("blunt"), /never the person/);
assert.match(checkinTone("blunt"), /no swearing/);
assert.match(checkinTone("blunt"), /weight/);
assert.match(checkinTone("gentle"), /encouraging/);

console.log("tone ok");
