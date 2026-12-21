// Run: node --no-warnings src/lib/signin-health.test.ts
// Dec 21 failure: Claude Code's login and the Gmail reader's Google sign-in both ran out while Bagman said nothing.
import assert from "node:assert/strict";
import { configured, type CliState } from "./llm/config.ts";
import { GmailError } from "./gmail.ts";
import { aiProblem, gmailProblem, refusal } from "./signin-health.ts";

const base: CliState = {
  claude: { installed: false, loggedIn: false },
  codex: { installed: false, loggedIn: false },
  gemini: { installed: false },
  opencode: { installed: false, models: [] },
  local: { reachable: false, models: [] },
};
const ps = (s: Partial<CliState> = {}) => configured({}, { ...base, ...s });

// 1. The Dec 21 case: Claude Code installed, its login ran out, nothing picked. Flagged, with the exact command.
let a = aiProblem(null, ps({ claude: { installed: true, loggedIn: false } }));
assert.ok(a, "an expired Claude Code login is flagged");
assert.equal(a.key, "ai");
assert.match(a.text, /claude auth login/);
assert.equal(a.path, "/settings#ai");
assert.match(a.title, /Claude/);

// 2. Signed in: nothing.
assert.equal(aiProblem(null, ps({ claude: { installed: true, loggedIn: true } })), null);
assert.equal(aiProblem("claude", ps({ claude: { installed: true, loggedIn: true } })), null);

// 3. Never installed and nothing picked: not "signed out" (someone who never set it up isn't nagged).
assert.equal(aiProblem(null, ps()), null);

// 4. You picked Claude and it isn't even installed: that's still why the assistant can't answer.
a = aiProblem("claude", ps());
assert.ok(a);
assert.match(a.text, /isn't installed/);

// 5. You picked another provider that's ready: Claude's state doesn't matter.
assert.equal(aiProblem("codex", ps({ claude: { installed: true, loggedIn: false }, codex: { installed: true, loggedIn: true } })), null);
// ...and the one you picked being signed out is what's flagged, by its own name.
a = aiProblem("codex", ps({ claude: { installed: true, loggedIn: true }, codex: { installed: true, loggedIn: false } }));
assert.ok(a);
assert.match(a.title, /ChatGPT/);
assert.match(a.text, /codex login/);

// 6. A provider with no local probe (OpenRouter, a key) is never flagged here.
assert.equal(aiProblem("openrouter", ps({ claude: { installed: true, loggedIn: false } })), null);

// 7. Text ends in one full stop, never two.
for (const s of [{ claude: { installed: true, loggedIn: false } }, {}]) {
  const t = aiProblem("claude", ps(s))!.text;
  assert.ok(t.endsWith(".") && !t.endsWith(".."), t);
}

// Gmail
const now = Date.parse("2026-12-21T16:18:00Z");
const ago = (d: number) => new Date(now - d * 864e5).toISOString();

// 8. The Dec 21 case: signed out 8 days after connecting. Says reconnect, and why it'll keep happening (Testing).
let g = gmailProblem("signed_out", ago(8), now);
assert.ok(g);
assert.equal(g.key, "gmail");
assert.match(g.text, /Connect Gmail again/);
assert.match(g.text, /8 days/);
assert.match(g.text, /Testing/);
assert.equal(g.path, "/settings#banks");

// 9. Signed out on day 2 (revoked by hand, password change): reconnect, but no Testing story.
g = gmailProblem("signed_out", ago(2), now);
assert.ok(g);
assert.doesNotMatch(g.text, /Testing/);
// ...or months later: same.
assert.doesNotMatch(gmailProblem("signed_out", ago(60), now)!.text, /Testing/);
// ...and with no connected date at all.
assert.doesNotMatch(gmailProblem("signed_out", null, now)!.text, /Testing|NaN/);
// Edge of the window: 6.5 days counts, 6.4 doesn't.
assert.match(gmailProblem("signed_out", ago(6.5), now)!.text, /Testing/);
assert.doesNotMatch(gmailProblem("signed_out", ago(6.4), now)!.text, /Testing/);

// 10. A bad client is its own problem; a fine check or a passing hiccup is none.
assert.match(gmailProblem("google_refused", ago(1), now)!.text, /client ID/);
assert.equal(gmailProblem(null, ago(8), now), null);
assert.equal(gmailProblem("busy", ago(8), now), null);
assert.equal(gmailProblem("api", ago(8), now), null);

// 11. Only a definite refusal from Google's token call counts (real GmailError objects, as lib/gmail.ts throws them).
assert.equal(refusal(new GmailError("signed_out", "invalid_grant")), "signed_out");
assert.equal(refusal(new GmailError("google_refused", "invalid_client")), "google_refused");
assert.equal(refusal(new GmailError("google_refused", "unauthorized_client")), "google_refused");
assert.equal(refusal(new GmailError("google_refused", "HTTP 503")), null, "Google down for a moment isn't your problem");
assert.equal(refusal(new GmailError("google_refused", "HTTP 500")), null);
assert.equal(refusal(new TypeError("fetch failed")), null, "offline");
assert.equal(refusal(null), null);
assert.equal(refusal(new GmailError("busy", "HTTP 429")), null);

console.log("signin-health: ok");
