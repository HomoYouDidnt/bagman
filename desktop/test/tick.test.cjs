const { test } = require("node:test");
const assert = require("node:assert/strict");
const { newReminders, reminderText, leftLine, money, syncNote, newLinkAlerts, linkAlertText, newBigAlerts, bigAlertText } = require("../lib/tick.cjs");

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
