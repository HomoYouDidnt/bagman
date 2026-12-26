const { test } = require("node:test");
const assert = require("node:assert/strict");
const { callTick, newReminders, reminderText, leftLine, money, syncNote, newLinkAlerts, linkAlertText, newBigAlerts, bigAlertText, newSigninAlerts, signinAlertText, newQuietAlerts, quietAlertText, quietLine, offGap, offNote } = require("../lib/tick.cjs");

const result = {
  today: "2026-12-09",
  tomorrow: "2026-12-10",
  due: [
    { key: "r1", name: "Affirm: Amazon", amount: 42.15, kind: "bill", note: "from checking" },
    { key: "pay", name: "Paycheck", amount: 1500, kind: "income" },
  ],
};

test("each bill warns once, pay doesn't warn", () => {
  const a = newReminders(result, {}, "2026-12-09");
  assert.deepEqual(a.fresh.map((d) => d.key), ["r1"]);
  const b = newReminders(result, a.notified, "2026-12-09");
  assert.equal(b.fresh.length, 0);
});

test("reminder wording", () => {
  assert.deepEqual(reminderText([result.due[0]]), { title: "Affirm: Amazon is due tomorrow", body: "$42.15, from checking." });
  const many = reminderText([1, 2, 3, 4].map((i) => ({ name: `Bill ${i}`, amount: 10 })));
  assert.equal(many.title, "4 bills are due tomorrow");
  assert.equal(many.body, "$40.00 in all: Bill 1, Bill 2, Bill 3 and 1 more.");
  assert.equal(reminderText([]), null);
});

test("tray line and money", () => {
  assert.equal(money(1234.5), "$1,234.50");
  assert.equal(money(-3), "-$3.00");
  assert.equal(leftLine({ left: 812.4, perDay: 36.93, daysLeft: 22 }), "Left this month: $812.40 (safe to spend $36.93 a day)");
  assert.equal(leftLine({ left: -50, perDay: 0, daysLeft: 22 }), "Bills and card payments due are $50.00 more than your checking");
  assert.equal(leftLine(null), null);
  assert.equal(syncNote({ synced: { added: 3, errors: 1 } }), "1 bank needs you to sign in again");
  assert.equal(syncNote({ synced: { added: 3, errors: 0 } }), null);
});

test("bank link problems: shown once, again only after they're fixed and come back", () => {
  const a = { id: "i1", name: "Sample Bank", kind: "signin", text: "Sample Bank stopped syncing. Sign in to Sample Bank again to start it back up." };
  const b = { id: "i2", name: "Demo Credit Union", kind: "expiring", text: "Demo Credit Union's permission to share ends in 3 days." };
  let r = newLinkAlerts({ links: [a] }, {}, "2026-01-02");
  assert.deepEqual(r.fresh, [a]);
  r = newLinkAlerts({ links: [a] }, r.told, "2026-01-02");
  assert.deepEqual(r.fresh, []);
  r = newLinkAlerts({ links: [a, b] }, r.told, "2026-01-03");
  assert.deepEqual(r.fresh, [b]);
  r = newLinkAlerts({ links: [b] }, r.told, "2026-01-04"); // a was fixed
  assert.deepEqual(Object.keys(r.told), ["i2:expiring"]);
  r = newLinkAlerts({ links: [a, b] }, r.told, "2026-01-05"); // a broke again
  assert.deepEqual(r.fresh, [a]);
  assert.deepEqual(newLinkAlerts({}, { "i1:signin": "x" }, "d").fresh, []);
  assert.equal(linkAlertText([]), null);
  assert.equal(linkAlertText([a]).title, "A bank needs you");
  assert.equal(linkAlertText([b]).title, "A bank connection is ending soon");
  assert.match(linkAlertText([a, b]).title, /^2 bank connections/);
  assert.equal(syncNote({ links: [] , synced: { errors: 2 } }), null);
  assert.equal(syncNote({ links: [a] }), a.text);
  assert.equal(syncNote({ links: [a, b] }), "2 bank connections need you");
});

// Big-purchase alerts (0.4.9). Sample stores and amounts only.
const hit = (o) => ({ key: "t1", account: "chk", store: "lantern outfitters", amount: 250, date: "2026-12-09", title: "$250.00 at Lantern Outfitters", body: "Over your $200 flag.", path: "/transactions?q=Lantern%20Outfitters", ...o });
const big = (...hits) => ({ big: { hits, budget: "Left this month after it: $400." } });

test("big purchase: shown once, and a pending charge that posts isn't shown again", () => {
  const a = newBigAlerts(big(hit({ key: "p1", pending: true })), [], "2026-12-09");
  assert.equal(a.fresh.length, 1);
  // Next tick: still pending, same row.
  assert.equal(newBigAlerts(big(hit({ key: "p1", pending: true })), a.told, "2026-12-09").fresh.length, 0);
  // It posts a day later as a new row with a tip and the bank's other name for the store.
  const b = newBigAlerts(big(hit({ key: "t9", amount: 262.5, store: "sq *lantern outf", date: "2026-12-10" })), a.told, "2026-12-10");
  assert.equal(b.fresh.length, 0);
  // And stays quiet after that.
  assert.equal(newBigAlerts(big(hit({ key: "t9", amount: 262.5, store: "sq *lantern outf", date: "2026-12-10" })), b.told, "2026-12-11").fresh.length, 0);
});

test("big purchase: a second real purchase still gets its own alert", () => {
  // Two pending purchases of about the same amount on one card: both are news.
  const two = newBigAlerts(big(hit({ key: "p1", pending: true }), hit({ key: "p2", pending: true, store: "cedar grill" })), [], "2026-12-09");
  assert.equal(two.fresh.length, 2);
  // Once a pending one has been matched to its posting, a later purchase at that store is new.
  const a = newBigAlerts(big(hit({ key: "p1", pending: true })), [], "2026-12-09");
  const b = newBigAlerts(big(hit({ key: "t2" })), a.told, "2026-12-10");
  assert.equal(b.fresh.length, 0);
  assert.equal(newBigAlerts(big(hit({ key: "t3", amount: 255 })), b.told, "2026-12-11").fresh.length, 1);
  // An already-posted purchase at the same store and amount is its own charge, not a repeat.
  const c = newBigAlerts(big(hit({ key: "t4" })), [], "2026-12-09");
  assert.equal(newBigAlerts(big(hit({ key: "t5" })), c.told, "2026-12-09").fresh.length, 1);
  // A different account, or a very different amount, never matches a pending one.
  const p = newBigAlerts(big(hit({ key: "p5", pending: true })), [], "2026-12-09").told;
  assert.equal(newBigAlerts(big(hit({ key: "t6", account: "card2" })), p, "2026-12-10").fresh.length, 1);
  assert.equal(newBigAlerts(big(hit({ key: "t7", amount: 600 })), p, "2026-12-10").fresh.length, 1);
  // A posted charge dated before the pending one can't be its posting: when the store differs, it's a different purchase.
  const q = newBigAlerts(big(hit({ key: "p6", pending: true, date: "2026-12-12" })), [], "2026-12-12").told;
  assert.equal(newBigAlerts(big(hit({ key: "t8", store: "pebble books", date: "2026-12-08" })), q, "2026-12-12").fresh.length, 1);
});

test("big purchase: memory is kept 10 days, nothing to show is nothing", () => {
  const a = newBigAlerts(big(hit({})), [], "2026-12-01");
  assert.equal(newBigAlerts(big(), a.told, "2026-12-11").told.length, 1);
  assert.equal(newBigAlerts(big(), a.told, "2026-12-12").told.length, 0);
  assert.deepEqual(newBigAlerts({}, undefined, "2026-12-12"), { fresh: [], told: [] });
  assert.deepEqual(newBigAlerts({ big: null }, "junk", "2026-12-12"), { fresh: [], told: [] });
  assert.equal(bigAlertText([], "x"), null);
});

test("big purchase wording: one says whether the budget can take it, several add up", () => {
  assert.deepEqual(bigAlertText([hit({})], "Left this month after it: $400."),
    { title: "$250.00 at Lantern Outfitters", body: "Over your $200 flag. Left this month after it: $400.", path: "/transactions?q=Lantern%20Outfitters" });
  assert.equal(bigAlertText([hit({})], null).body, "Over your $200 flag.");
  const many = bigAlertText([hit({}), hit({ key: "t2", amount: 300, title: "$300.00 at Cedar Grill" })], "That puts you $50 past what's left this month.");
  assert.equal(many.title, "2 big purchases, $550.00 in all");
  assert.equal(many.body, "$250.00 at Lantern Outfitters; $300.00 at Cedar Grill. That puts you $50 past what's left this month.");
  assert.equal(many.path, "/transactions");
});

// Dec 21: Claude Code's login and Gmail's Google sign-in both lapsed and Bagman never said a word.
test("a lapsed sign-in is shown once per drop, and again if it drops again after being fixed", () => {
  const ai = { key: "ai", title: "Bagman's assistant can't reach Claude", text: "Claude Code is signed out on this computer. Run `claude auth login` in a terminal to sign in again.", path: "/settings#ai" };
  const gmail = { key: "gmail", title: "Google signed Bagman out of Gmail", text: "Affirm plans and receipts stopped updating.", path: "/settings#banks" };
  let r = newSigninAlerts({ signins: [ai] }, {}, "2026-12-21");
  assert.deepEqual(r.fresh.map((x) => x.key), ["ai"]);
  r = newSigninAlerts({ signins: [ai, gmail] }, r.told, "2026-12-21");
  assert.deepEqual(r.fresh.map((x) => x.key), ["gmail"], "the one already shown isn't repeated");
  r = newSigninAlerts({ signins: [ai, gmail] }, r.told, "2026-12-22");
  assert.equal(r.fresh.length, 0, "nothing again the next sync");
  r = newSigninAlerts({ signins: [gmail] }, r.told, "2026-12-22");
  assert.deepEqual(Object.keys(r.told), ["gmail"], "fixed: dropped from what was shown");
  r = newSigninAlerts({ signins: [ai, gmail] }, r.told, "2026-12-29");
  assert.deepEqual(r.fresh.map((x) => x.key), ["ai"], "a second drop is shown again");
  // An older server sends no list: nothing shown, nothing forgotten.
  const kept = newSigninAlerts({}, { ai: "2026-12-21" }, "2026-12-22");
  assert.deepEqual(kept, { fresh: [], told: { ai: "2026-12-21" } });
  // No told yet (a settings file from before 0.5.0).
  assert.equal(newSigninAlerts({ signins: [] }, undefined, "2026-12-21").fresh.length, 0);
});

test("a sign-in alert says what to do, one or several", () => {
  const ai = { key: "ai", title: "Bagman's assistant can't reach Claude", text: "Run `claude auth login`.", path: "/settings#ai" };
  const gmail = { key: "gmail", title: "Google signed Bagman out of Gmail", text: "Connect Gmail again.", path: "/settings#banks" };
  assert.equal(signinAlertText([]), null);
  assert.deepEqual(signinAlertText([ai]), { title: ai.title, body: ai.text, path: "/settings#ai" });
  const two = signinAlertText([ai, gmail]);
  assert.equal(two.title, "2 sign-ins need you");
  assert.match(two.body, /Claude; Google signed/);
});

test("closed long enough to miss syncs: the Dec 16 to Dec 21 gap counts; a night off doesn't", () => {
  const now = Date.parse("2026-12-21T16:17:30Z");
  assert.ok(offGap("2026-12-16T23:25:08Z", now, 4) > 4 * 864e5, "the real five-day gap");
  assert.equal(offGap("2026-12-21T08:00:00Z", now, 4), null, "closed overnight");
  assert.equal(offGap("2026-12-20T06:00:00Z", now, 4), null, "34 hours: under a day and a half");
  assert.ok(offGap("2026-12-20T04:00:00Z", now, 4), "36 hours and more counts");
  // A long sync gap stretches it: syncing every 16 hours, 40 hours off is normal; at 4 hours it isn't.
  assert.ok(offGap("2026-12-20T00:00:00Z", now, 4));
  assert.equal(offGap("2026-12-20T00:00:00Z", now, 16), null);
  assert.ok(offGap("2026-12-19T12:00:00Z", now, 16));
  // Never synced, or a broken date: nothing to say.
  assert.equal(offGap(null, now, 4), null);
  assert.equal(offGap("not a date", now, 4), null);
  // A clock that went backwards isn't a gap.
  assert.equal(offGap("2026-12-25T00:00:00Z", now, 4), null);
});

test("the catch-up note says how long, and the start-at-sign-in tip only when it's off", () => {
  const off = offNote(4.7 * 864e5, "2026-12-16T17:00:00Z", false);
  assert.equal(off.title, "Bagman has caught up");
  assert.match(off.body, /closed for 5 days \(last sync Dec 16\)/);
  assert.match(off.body, /Start Bagman when I sign in to Windows/);
  assert.doesNotMatch(offNote(4.7 * 864e5, "2026-12-16T17:00:00Z", true).body, /sign in to Windows/);
  assert.match(offNote(1.6 * 864e5, "2026-12-19T17:00:00Z", true).body, /more than a day/);
});

// A bank that went quiet (src/lib/quiet-bank.ts): the link said it was fine and the account stopped showing anything.
test("a quiet bank is shown once per quiet spell, and again for the next spell", () => {
  const chk = { key: "acct:a1:2026-12-03", kind: "account", bank: "Sample Bank", account: "Everyday Checking ··1234", days: 11, title: "Sample Bank may have gone quiet", text: "Sample Bank · Everyday Checking ··1234: nothing new for 11 business days; it usually shows something every business day. Open the bank's site to check, or reconnect.", path: "/accounts#quiet" };
  const item = { key: "item:i2:2026-12-19", kind: "item", bank: "Other Sample", account: null, days: 2, title: "Other Sample stopped syncing", text: "Other Sample: hasn't synced since Dec 19, while your other banks have. Open the bank's site to check, or reconnect.", path: "/accounts#quiet" };
  let r = newQuietAlerts({ quiet: [chk] }, {}, "2026-12-21");
  assert.deepEqual(r.fresh.map((x) => x.key), [chk.key]);
  r = newQuietAlerts({ quiet: [chk, item] }, r.told, "2026-12-21");
  assert.deepEqual(r.fresh.map((x) => x.key), [item.key], "the one already shown isn't repeated");
  r = newQuietAlerts({ quiet: [{ ...chk, days: 12 }, item] }, r.told, "2026-12-22");
  assert.equal(r.fresh.length, 0, "the same spell a day longer: nothing new");
  // it dips under the line (its rhythm moved) and back over: still the same spell, not shown twice
  r = newQuietAlerts({ quiet: [] }, r.told, "2026-12-23");
  r = newQuietAlerts({ quiet: [chk] }, r.told, "2026-12-24");
  assert.equal(r.fresh.length, 0, "a spell that flickers isn't shown again");
  // something came in, then it went quiet again: a new last day, a new key, shown again
  const next = { ...chk, key: "acct:a1:2027-01-04" };
  r = newQuietAlerts({ quiet: [next] }, r.told, "2027-01-20");
  assert.deepEqual(r.fresh.map((x) => x.key), [next.key]);
  // what was shown is forgotten after 45 days, so settings.json doesn't grow
  r = newQuietAlerts({ quiet: [] }, r.told, "2027-03-10");
  assert.deepEqual(r.told, {});
  // an older server sends no list: nothing shown, nothing new forgotten
  assert.deepEqual(newQuietAlerts({}, { [chk.key]: "2026-12-21" }, "2026-12-22"), { fresh: [], told: { [chk.key]: "2026-12-21" } });
  assert.equal(newQuietAlerts({ quiet: [] }, undefined, "2026-12-21").fresh.length, 0, "a settings file from before");
  assert.equal(newQuietAlerts({ quiet: [{ title: "no key" }] }, {}, "2026-12-21").fresh.length, 0, "a row with no key is never shown");
});

test("a quiet bank's notification and tray line say what to do", () => {
  const a = { key: "acct:a1:d", kind: "account", bank: "Sample Bank", account: "Everyday Checking ··1234", days: 11, title: "Sample Bank may have gone quiet", text: "Sample Bank · Everyday Checking ··1234: nothing new for 11 business days.", path: "/accounts#quiet" };
  const b = { ...a, key: "acct:a2:d", account: "Rewards Card", bank: "Card Sample" };
  const i = { key: "item:i3:d", kind: "item", bank: "Third Sample", account: null, days: 2, title: "Third Sample stopped syncing", text: "Third Sample: hasn't synced since Dec 19.", path: "/accounts#quiet" };
  assert.equal(quietAlertText([]), null);
  assert.deepEqual(quietAlertText([a]), { title: a.title, body: a.text, path: "/accounts#quiet" });
  const many = quietAlertText([a, b, i]);
  assert.equal(many.title, "3 banks went quiet");
  assert.equal(many.body, "Nothing new from Sample Bank · Everyday Checking ··1234, Card Sample · Rewards Card, Third Sample. Open Accounts to check them.");
  assert.equal(many.path, "/accounts#quiet");
  assert.equal(quietLine(a), "Everyday Checking ··1234 at Sample Bank: nothing new for 11 business days");
  assert.equal(quietLine(i), "Third Sample stopped syncing");
  assert.ok(quietLine({ ...a, account: "x".repeat(120) }).length <= 90);
});

test("the timed tick never asks the banks; only a press of the tray's Sync does", async () => {
  const sent = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => (sent.push(JSON.parse(init.body)), { ok: true, json: async () => ({}) });
  try {
    await callTick({ siteUrl: "http://127.0.0.1:1", key: "k", tz: "UTC" });
    await callTick({ siteUrl: "http://127.0.0.1:1", key: "k", tz: "UTC", sync: true, refresh: false });
    await callTick({ siteUrl: "http://127.0.0.1:1", key: "k", tz: "UTC", sync: false, refresh: true }); // no sync, no ask
    await callTick({ siteUrl: "http://127.0.0.1:1", key: "k", tz: "UTC", sync: true, refresh: true });
  } finally {
    globalThis.fetch = real;
  }
  assert.deepEqual(sent.map((b) => b.refresh ?? false), [false, false, false, true]);
});
