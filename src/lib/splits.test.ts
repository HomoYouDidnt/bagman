// Run: node src/lib/splits.test.ts
import assert from "node:assert/strict";
import { checkParts, expandSplits, splitPieces } from "./splits.ts";

const order = { id: "t1", amount: 100, category_id: "shop", category: { kind: "spend" }, splits: [
  { amount: 30, category_id: "food", category: { kind: "spend" } },
  { amount: 25.5, category_id: "home", category: { kind: "spend" } },
] };
const p = splitPieces(order);
assert.deepEqual(p.map((x) => [x.id, x.amount, x.category_id]), [["t1", 44.5, "shop"], ["t1:part1", 30, "food"], ["t1:part2", 25.5, "home"]]);
assert.equal(p.reduce((s, x) => s + x.amount, 0), 100, "pieces add up to the charge");
assert.deepEqual(splitPieces({ id: "t2", amount: 12, category_id: "a" }), [{ id: "t2", amount: 12, category_id: "a" }], "no parts: the charge itself");
assert.deepEqual(splitPieces({ ...order, amount: -100 }).map((x) => x.amount), [-44.5, -30, -25.5], "a refund splits money in");
assert.deepEqual(splitPieces({ ...order, splits: [{ amount: 100, category_id: "food" }] }).map((x) => x.category_id), ["food"], "fully split: no empty rest");
assert.deepEqual(splitPieces({ ...order, amount: 40 }).map((x) => x.amount), [30, 25.5], "shrunk below its parts: the rest is 0, never negative");
assert.equal(expandSplits([order, { id: "t2", amount: 5, category_id: null }]).length, 4);

assert.deepEqual(checkParts(100, [{ amount: "30", category_id: "food" }, { amount: 25.5, category_id: "home" }]), { ok: true, rest: 44.5 });
assert.match((checkParts(100, [{ amount: 101, category_id: "food" }]) as { error: string }).error, /more than the charge, by 1.00/);
assert.equal(checkParts(100, [{ amount: 0, category_id: "food" }]).ok, false);
assert.equal(checkParts(100, [{ amount: 5, category_id: null }]).ok, false);
assert.deepEqual(checkParts(-60, [{ amount: 60, category_id: "food" }]), { ok: true, rest: 0 });
console.log("splits ok");
