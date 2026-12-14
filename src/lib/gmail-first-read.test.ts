// Run: node src/lib/gmail-first-read.test.ts
// A first Gmail read of 300 made-up Affirm emails, at Bagman's real pace, on a pretend clock so it takes no real
// time: every message is read, and no minute ever asks Google for more than its per-user limit of 6,000 units.
import assert from "node:assert/strict";
import { AFFIRM_QUERY, gmailPace, listIds, readEach } from "./gmail.ts";

const GOOGLE_LIMIT = 6000; // quota units per user per minute (Gmail API quotas, May 2026)
const COST = { search: 5, read: 60 };

// The pretend clock: Date.now reads it, and each sleep waits until the clock reaches its time.
let clock = Date.UTC(2026, 0, 1);
const realNow = Date.now;
Date.now = () => clock;
const timers: { at: number; go: () => void }[] = [];
gmailPace.sleep = (ms: number) => new Promise<void>((go) => void timers.push({ at: clock + ms, go }));

// A made-up Gmail with 300 Affirm emails. Each call is stamped with the pretend time and what it costs.
const ids = Array.from({ length: 300 }, (_, i) => `m${String(i).padStart(7, "0")}`);
const spent: { at: number; units: number }[] = [];
const gmail = (async (url: string | URL) => {
  const u = new URL(String(url));
  if (/\/messages\/m\d+$/.test(u.pathname)) {
    spent.push({ at: clock, units: COST.read });
    const id = u.pathname.split("/").pop()!;
    return new Response(JSON.stringify({ id, payload: { mimeType: "text/plain", headers: [{ name: "Subject", value: "Your payment is coming up" }], body: { data: Buffer.from("Made-up reminder.").toString("base64url") } } }));
  }
  if (u.pathname.endsWith("/messages")) {
    spent.push({ at: clock, units: COST.search });
    const start = Number(u.searchParams.get("pageToken") ?? 0);
    const page = ids.slice(start, start + 100); // small pages, so the paging is counted too
    return new Response(JSON.stringify({ messages: page.map((id) => ({ id })), ...(start + 100 < ids.length ? { nextPageToken: String(start + 100) } : {}) }));
  }
  return new Response("{}", { status: 404 });
}) as typeof fetch;

let read = 0;
let done = false;
const run = (async () => {
  const found = await listIds(gmail, "made-up-token", `${AFFIRM_QUERY} newer_than:3y`);
  assert.equal(found.length, 300);
  await readEach(gmail, "made-up-token", found, () => void read++);
})().finally(() => (done = true));

// Move the clock forward to the next sleeper whenever everything else is waiting.
while (!done) {
  await new Promise((r) => setImmediate(r));
  if (done || !timers.length) continue;
  timers.sort((a, b) => a.at - b.at);
  const t = timers.shift()!;
  clock = Math.max(clock, t.at);
  t.go();
}
await run;
Date.now = realNow;

assert.equal(read, 300, "every email read");
assert.equal(spent.filter((s) => s.units === COST.read).length, 300, "each read once");
// The busiest stretch of 60 seconds anywhere in the read.
let worst = 0;
for (const s of spent) worst = Math.max(worst, spent.filter((x) => x.at >= s.at && x.at < s.at + 60000).reduce((n, x) => n + x.units, 0));
assert.ok(worst <= GOOGLE_LIMIT, `busiest minute asked for ${worst} units`);
const minutes = (spent.at(-1)!.at - spent[0].at) / 60000;
assert.ok(minutes < 5, `took ${minutes.toFixed(1)} minutes`);
console.log(`gmail first read ok (300 emails, busiest minute ${worst} units, ${minutes.toFixed(1)} minutes)`);
