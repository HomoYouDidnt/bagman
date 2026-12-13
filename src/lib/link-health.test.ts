// node src/lib/link-health.test.ts
import assert from "node:assert/strict";
import { linkHealth, needsUser, type LinkRow } from "./link-health.ts";

const now = Date.parse("2026-12-13T22:00:00Z");
const ago = (d: number) => new Date(now - d * 864e5).toISOString();
const ahead = (d: number) => new Date(now + d * 864e5).toISOString();
const row = (x: Partial<LinkRow>): LinkRow => ({ id: "i1", institution_name: "First Example Bank", status: "ok", last_synced_at: ago(0.1), ...x });

assert.deepEqual(linkHealth([row({})], now), [], "a healthy link isn't listed");

const [signin] = linkHealth([row({ status: "ITEM_LOGIN_REQUIRED" })], now);
assert.equal(signin.kind, "signin");
assert.ok(signin.fix, "Plaid links get a sign-in button");
assert.match(signin.text, /Sign in to First Example Bank again/);

const [soon] = linkHealth([row({ status: "PENDING_EXPIRATION" })], now);
assert.equal(soon.kind, "signin");
assert.match(soon.text, /about to stop/);

// A short outage is said once, asks nothing, and isn't a notification. Two days on, it is.
const [down] = linkHealth([row({ status: "INSTITUTION_NOT_RESPONDING", last_synced_at: ago(1) })], now);
assert.equal(down.kind, "waiting");
assert.ok(!down.fix);
assert.deepEqual(needsUser([down]), []);
const [longDown] = linkHealth([row({ status: "INSTITUTION_NOT_RESPONDING", last_synced_at: ago(3) })], now);
assert.equal(longDown.kind, "broken");
assert.match(longDown.text, /3 days ago/);

// An unknown code passes on the bank's words, cut short, and still offers the sign-in (often what fixes it).
const [odd] = linkHealth([row({ status: "SOMETHING_NEW", error: "  The   bank\nsaid no.  " })], now);
assert.equal(odd.kind, "broken");
assert.match(odd.text, /The bank says: The bank said no\.$/);
assert.ok(odd.fix);

// Consent that ends within a week is a heads-up; ended consent is a sign-in.
const [exp] = linkHealth([row({ consent_expires_at: ahead(3.2) })], now);
assert.equal(exp.kind, "expiring");
assert.match(exp.text, /ends in 4 days/);
assert.match(linkHealth([row({ consent_expires_at: ahead(0.5) })], now)[0].text, /ends tomorrow/);
assert.deepEqual(linkHealth([row({ consent_expires_at: ahead(30) })], now), [], "a month out is no news");
assert.equal(linkHealth([row({ consent_expires_at: ago(1) })], now)[0].kind, "signin");

// Fine on paper but silent for days.
const [stale] = linkHealth([row({ last_synced_at: ago(5) })], now);
assert.equal(stale.kind, "stale");
assert.match(stale.text, /hasn't synced in 5 days/);
assert.deepEqual(linkHealth([row({ last_synced_at: null })], now), [], "never synced yet is the first sync's job");

// Another service (an imported feed) can't use Plaid's sign-in.
assert.ok(!linkHealth([row({ provider: "akahu", status: "ITEM_LOGIN_REQUIRED" })], now)[0].fix);

// Worst first, then by name; a nameless bank still reads as a sentence.
const order = linkHealth([
  row({ id: "a", institution_name: "Zeta", last_synced_at: ago(9) }),
  row({ id: "b", institution_name: "Alpha", status: "ITEM_LOGIN_REQUIRED" }),
  row({ id: "c", institution_name: null, status: "ITEM_LOCKED" }),
], now);
assert.deepEqual(order.map((i) => i.id), ["c", "b", "a"]);
assert.equal(order[0].text, "A bank stopped syncing. Sign in to your bank again to start it back up.");

console.log("link-health ok");
