// Run: node src/lib/planned.test.ts
import assert from "node:assert/strict";
import { ordinal, plannedItems } from "./planned.ts";

// What a user asked the chat for.
assert.deepEqual(plannedItems([{ name: "Roommate, internet share", amount: 250, direction: "in", day: 26 }]), [{ name: "Roommate, internet share", amount: 250, income: true, day: 26 }]);
// One object instead of a list, a bill, a note, a negative amount from the bank's sign habit.
assert.deepEqual(plannedItems({ name: " Gym ", amount: -29.999, direction: "out", day: 1, note: "cash" }), [{ name: "Gym", amount: 30, income: false, day: 1, note: "cash" }]);
// Malformed: no name, zero, day 0 or 32 or 2.5, no direction, a string. Dropped, never guessed.
for (const bad of [{ amount: 5, direction: "in", day: 3 }, { name: "x", amount: 0, direction: "in", day: 3 }, { name: "x", amount: 5, direction: "in", day: 0 },
  { name: "x", amount: 5, direction: "in", day: 32 }, { name: "x", amount: 5, direction: "in", day: 2.5 }, { name: "x", amount: 5, day: 3 }, "x"])
  assert.deepEqual(plannedItems([bad]), [], JSON.stringify(bad));
assert.equal(plannedItems(Array.from({ length: 9 }, (_, i) => ({ name: `n${i}`, amount: 1, direction: "in", day: 1 }))).length, 5);
assert.deepEqual([1, 2, 3, 4, 11, 12, 13, 21, 22, 26, 31].map(ordinal), ["1st", "2nd", "3rd", "4th", "11th", "12th", "13th", "21st", "22nd", "26th", "31st"]);
console.log("planned ok");
