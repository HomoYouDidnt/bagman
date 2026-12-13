const { test } = require("node:test");
const assert = require("node:assert/strict");
const { newReminders, reminderText, leftLine, money, syncNote } = require("../lib/tick.cjs");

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
