// Run: node src/lib/gmail.test.ts
// The Gmail reader's sign-in and mail reading, against a fake Google. Everything here is made up.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { accessToken, apiError, gmailPace, AFFIRM_QUERY, authUrl, exchangeCode, getMail, GmailError, listIds, pkce, seal, SCOPE, toMail, unseal, validClientId, validClientSecret } from "./gmail.ts";
import { putPending, takePending } from "./gmail-pending.ts";
const slept: number[] = [];
Object.assign(gmailPace, { unitsPerMinute: 1e12, sleep: async (ms: number) => { slept.push(ms); } });

const key = randomBytes(32).toString("base64url");
const box = { client_id: "123456789-abcdefgh.apps.googleusercontent.com", client_secret: "GOCSPX-made_up_secret", refresh_token: "1//made-up" };

// Sealing: round trip, a different key or a changed byte fails, no key at all refuses.
const sealed = seal(box, key);
assert.deepEqual(unseal(sealed, key), box);
assert.ok(!sealed.includes("made-up") && !sealed.includes("GOCSPX"));
assert.notEqual(seal(box, key), sealed, "a fresh IV every time");
assert.throws(() => unseal(sealed, randomBytes(32).toString("base64url")));
const parts = sealed.split(".");
const flipped = Buffer.from(parts[3], "base64url"); flipped[0] ^= 1;
assert.throws(() => unseal([...parts.slice(0, 3), flipped.toString("base64url")].join("."), key));
assert.throws(() => seal(box, undefined), /desktop app/);
assert.throws(() => seal(box, "short"), /desktop app/);

assert.equal(validClientId(box.client_id), true);
assert.equal(validClientId("123.apps.googleusercontent.com.evil.net"), false);
assert.equal(validClientSecret(box.client_secret), true);
assert.equal(validClientSecret("has spaces in it!"), false);

// The sign-in link: read-only scope, PKCE, offline, the loopback redirect.
const { verifier, challenge } = pkce();
assert.ok(verifier.length >= 43 && challenge.length === 43);
const u = new URL(authUrl({ clientId: box.client_id, redirect: "http://127.0.0.1:3210/api/gmail/callback", state: "st", challenge }));
assert.equal(u.origin, "https://accounts.google.com");
assert.equal(u.searchParams.get("scope"), SCOPE);
assert.equal(SCOPE, "https://www.googleapis.com/auth/gmail.readonly");
assert.equal(u.searchParams.get("code_challenge_method"), "S256");
assert.equal(u.searchParams.get("access_type"), "offline");
assert.equal(u.searchParams.get("redirect_uri"), "http://127.0.0.1:3210/api/gmail/callback");

// A fake Google token endpoint.
type Call = { url: string; body: URLSearchParams; auth?: string };
const calls: Call[] = [];
const fake = (answer: (c: Call) => [number, unknown]): typeof fetch => (async (url: string | URL, init?: RequestInit) => {
  const c = { url: String(url), body: new URLSearchParams(String(init?.body ?? "")), auth: (init?.headers as Record<string, string> | undefined)?.authorization };
  calls.push(c);
  const [status, json] = answer(c);
  return new Response(JSON.stringify(json), { status });
}) as typeof fetch;

const ok = await exchangeCode(fake(() => [200, { access_token: "at", refresh_token: "rt", scope: SCOPE }]), { box, code: "c", verifier, redirect: "r" });
assert.deepEqual(ok, { access: "at", refresh: "rt" });
assert.equal(calls[0].body.get("code_verifier"), verifier);
assert.equal(calls[0].url, "https://oauth2.googleapis.com/token");
// More than reading, or not reading at all, or no refresh token: refused, nothing kept.
for (const [scope, code] of [[`${SCOPE} https://www.googleapis.com/auth/gmail.metadata`, "metadata_only"], [`${SCOPE} https://mail.google.com/`, "too_much_access"], [`${SCOPE} https://www.googleapis.com/auth/gmail.send`, "too_much_access"], ["openid email", "no_read_access"]] as const)
  await assert.rejects(exchangeCode(fake(() => [200, { access_token: "at", refresh_token: "rt", scope }]), { box, code: "c", verifier, redirect: "r" }), (e: GmailError) => e.code === code);
await assert.rejects(exchangeCode(fake(() => [200, { access_token: "at", scope: SCOPE }]), { box, code: "c", verifier, redirect: "r" }), (e: GmailError) => e.code === "no_refresh_token");
// A revoked sign-in reads as signed out; Google's own words aren't passed on.
await assert.rejects(accessToken(fake(() => [400, { error: "invalid_grant", error_description: "Token has been expired or revoked for someone@example.com" }]), box),
  (e: GmailError) => e.code === "signed_out" && !e.message.includes("example.com"));
await assert.rejects(accessToken(fake(() => [200, {}]), { ...box, refresh_token: undefined }), (e: GmailError) => e.code === "signed_out");

// Listing: pages followed, the query passed as is, the cap kept.
calls.length = 0;
const lister = fake((c) => {
  const p = new URL(c.url).searchParams;
  return p.get("pageToken") ? [200, { messages: [{ id: "c3" }] }] : [200, { messages: [{ id: "a1" }, { id: "b2" }], nextPageToken: "n" }];
});
assert.deepEqual(await listIds(lister, "at", AFFIRM_QUERY), ["a1", "b2", "c3"]);
assert.equal(new URL(calls[0].url).searchParams.get("q"), AFFIRM_QUERY);
assert.equal(calls[0].auth, "Bearer at");
assert.deepEqual(await listIds(lister, "at", "x", 2), ["a1", "b2"]);
await assert.rejects(listIds(fake(() => [401, {}]), "at", "x"), (e: GmailError) => e.code === "signed_out");
await assert.rejects(getMail(fake(() => [200, {}]), "at", "../../drafts"), /odd message id/);

// A message: plain text preferred, HTML turned to text otherwise; only the topmost Authentication-Results is kept.
const enc = (s: string) => Buffer.from(s).toString("base64url");
const headers = [
  { name: "Authentication-Results", value: "mx.google.com; dkim=pass header.i=@affirm.com" },
  { name: "Subject", value: "Your loan details" }, { name: "From", value: "Affirm <affirm-cards@affirm.com>" }, { name: "Date", value: "Thu, 10 Dec 2026 12:00:00 +0000" },
  { name: "Authentication-Results", value: "forged; dkim=pass header.i=@affirm.com" },
];
const both = toMail({ id: "m1", payload: { mimeType: "multipart/alternative", headers, parts: [{ mimeType: "text/html", body: { data: enc("<p>html</p>") } }, { mimeType: "text/plain", body: { data: enc("plain text") } }] } });
assert.equal(both.text, "plain text");
assert.equal(both.auth, "mx.google.com; dkim=pass header.i=@affirm.com");
assert.equal(both.subject, "Your loan details");
const htmlOnly = toMail({ id: "m2", payload: { mimeType: "multipart/mixed", headers, parts: [{ mimeType: "multipart/alternative", parts: [{ mimeType: "text/html", body: { data: enc("<div>Refund&nbsp;details</div><div>$5.00</div>") } }] }] } });
assert.equal(htmlOnly.text.replace(/\s+/g, " ").trim(), "Refund details $5.00");

// Waiting sign-ins: used once, ten minutes, one per user.
const st = putPending({ userId: "u1", verifier: "v", redirect: "r" }, 1000);
assert.equal(takePending(st, 2000)?.userId, "u1");
assert.equal(takePending(st, 2000), null, "used once");
const late = putPending({ userId: "u1", verifier: "v", redirect: "r" }, 1000);
assert.equal(takePending(late, 1000 + 11 * 60 * 1000), null, "expired");
const a = putPending({ userId: "u2", verifier: "v1", redirect: "r" }, 1000);
const b = putPending({ userId: "u2", verifier: "v2", redirect: "r" }, 1000);
assert.equal(takePending(a, 1000), null, "replaced by the newer Connect");
assert.equal(takePending(b, 1000)?.verifier, "v2");
assert.equal(takePending(null), null);
console.log("gmail ok");

// A failed Gmail call is named from Google's codes; the detail keeps only status and reason words.
{
  const meta = apiError(403, { error: { code: 403, message: "Metadata scope does not support 'q' parameter", errors: [{ reason: "forbidden" }], status: "PERMISSION_DENIED" } } as never);
  assert.equal(meta.code, "metadata_only");
  assert.equal(meta.message, "metadata_only: HTTP 403 forbidden,PERMISSION_DENIED");
  const off = apiError(403, { error: { message: "Gmail API has not been used in project 123456 before or it is disabled.", errors: [{ reason: "accessNotConfigured" }], details: [{ reason: "SERVICE_DISABLED" }], status: "PERMISSION_DENIED" } } as never);
  assert.equal(off.code, "api_off");
  assert.ok(!off.message.includes("123456"));
  assert.equal(apiError(429, { error: { errors: [{ reason: "rateLimitExceeded" }] } } as never).code, "busy");
  assert.equal(apiError(503, null).code, "busy");
  const other = apiError(400, { error: { errors: [{ reason: "failedPrecondition" }], status: "FAILED_PRECONDITION" } } as never);
  assert.equal(other.code, "api");
  assert.equal(other.message, "api: HTTP 400 failedPrecondition,FAILED_PRECONDITION");
  // Through a real list call: the body is read and named.
  await assert.rejects(listIds(fake(() => [403, { error: { message: "Metadata scope does not support 'q' parameter", errors: [{ reason: "forbidden" }] } }]), "at", AFFIRM_QUERY), (e: GmailError) => e.code === "metadata_only");
}
console.log("gmail api errors ok");

// Rate limits: retried after a growing pause, then a clear "busy" once the tries run out; Retry-After is honoured.
{
  slept.length = 0;
  let n = 0;
  const limited = { error: { code: 403, message: "Quota exceeded for quota metric 'Queries' and limit 'Queries per minute per user'", errors: [{ reason: "rateLimitExceeded" }], details: [{ reason: "RATE_LIMIT_EXCEEDED", metadata: { quota_limit: "QueriesPerMinutePerUser", quota_metric: "gmail.googleapis.com/default" } }], status: "PERMISSION_DENIED" } };
  const flaky = fake(() => (++n <= 2 ? [403, limited] : [200, { messages: [{ id: "a1" }] }]));
  assert.deepEqual(await listIds(flaky, "at", AFFIRM_QUERY), ["a1"]);
  assert.equal(n, 3);
  assert.equal(slept.length, 2);
  assert.ok(slept[0] >= 5000 && slept[0] < 5250 && slept[1] >= 10000 && slept[1] < 10250);
  slept.length = 0; n = 0;
  await assert.rejects(listIds(fake(() => { n++; return [429, limited]; }), "at", AFFIRM_QUERY),
    (e: GmailError) => e.code === "busy" && e.message === "busy: HTTP 429 rateLimitExceeded,RATE_LIMIT_EXCEEDED,PERMISSION_DENIED quota QueriesPerMinutePerUser on search");
  assert.equal(n, gmailPace.tries);
  // A server error isn't a rate limit: no retry.
  n = 0;
  await assert.rejects(getMail(fake(() => { n++; return [503, null]; }), "at", "abcdef12"), (e: GmailError) => e.code === "busy" && e.message.endsWith("on read"));
  assert.equal(n, 1);
  // Retry-After in seconds wins over the pause Bagman would pick.
  slept.length = 0; n = 0;
  const withHeader = (async () => { n++; return n === 1 ? new Response(JSON.stringify(limited), { status: 429, headers: { "retry-after": "7" } }) : new Response(JSON.stringify({ emailAddress: "x@example.com" }), { status: 200 }); }) as typeof fetch;
  const { profile } = await import("./gmail.ts");
  assert.equal((await profile(withHeader, "at")).emailAddress, "x@example.com");
  assert.deepEqual(slept, [7000]);
}
console.log("gmail rate limits ok");

// Pacing: at the real budget a full read takes its 60 units' share of a minute (~720 ms) before the next one starts.
{
  slept.length = 0;
  Object.assign(gmailPace, { unitsPerMinute: 5000 });
  const okMail = fake(() => [200, { id: "abcdef12", payload: { headers: [], mimeType: "text/plain", body: { data: "" } } }]);
  for (let i = 0; i < 3; i++) await getMail(okMail, "at", "abcdef12");
  const waits = slept.filter((ms) => ms > 0);
  assert.ok(waits.length >= 1 && waits.every((ms) => ms > 600 && ms <= 1440), JSON.stringify(waits));
  // Retry-After over a minute is held to the cap.
  slept.length = 0;
  Object.assign(gmailPace, { unitsPerMinute: 1e12 });
  let k = 0;
  const longWait = (async () => { k++; return k === 1 ? new Response("{}", { status: 429, headers: { "retry-after": "600" } }) : new Response(JSON.stringify({ emailAddress: "x@example.com" }), { status: 200 }); }) as typeof fetch;
  const { profile } = await import("./gmail.ts");
  await profile(longWait, "at");
  assert.ok(slept.includes(60000) && Math.max(...slept) === 60000, JSON.stringify(slept));
}
console.log("gmail pacing ok");
