// Run: node src/lib/links.test.ts
import assert from "node:assert/strict";
import { duplicateItems, sameAccounts, sharedAccounts, wholeCopy } from "./links.ts";

const wf = [{ mask: "8640", type: "depository" }, { mask: "4381", type: "credit" }];
assert.equal(sameAccounts(wf, wf), true);
assert.equal(sameAccounts([{ mask: "8640" }], wf), true, "linking one account you already have");
assert.equal(sameAccounts([{ mask: "1111" }], wf), false, "a new account at the same bank");
assert.equal(sameAccounts([{ mask: null }], wf), false, "no masks: can't tell, so allowed");
assert.equal(sameAccounts(wf, []), false);
// Linked again with one more account picked: the checking ··1234 would be copied, so it counts as already linked.
const chk = { mask: "1234", type: "depository", subtype: "checking" }, sav = { mask: "5678", type: "depository", subtype: "savings" };
assert.equal(sameAccounts([chk, sav], [chk]), true, "one account already there is enough");
assert.deepEqual(sharedAccounts([chk, sav], [chk]), [chk]);
assert.equal(sameAccounts([{ ...chk, type: "credit", subtype: "credit card" }], [chk]), false, "a card ··1234 isn't the checking ··1234");
assert.equal(sameAccounts([{ mask: "1234", type: "depository", subtype: "savings" }], [chk]), false, "same type, other subtype: another account");
assert.equal(sameAccounts([{ mask: "1234", type: "depository" }], [chk]), true, "no subtype on one side: the mask and type decide");

const items = [
  { id: "wf1", institution_id: "ins_127991", created_at: "2026-10-29T15:20", accounts: wf },
  { id: "co1", institution_id: "ins_128026", created_at: "2026-10-29T15:30", accounts: [{ mask: "0954", type: "credit" }] },
  { id: "wf2", institution_id: "ins_127991", created_at: "2026-10-29T15:31", accounts: wf },
  { id: "co2", institution_id: "ins_128026", created_at: "2026-10-29T15:32", accounts: [{ mask: "0954", type: "credit" }] },
  { id: "co3", institution_id: "ins_128026", created_at: "2026-10-29T15:40", accounts: [{ mask: "7777", type: "credit" }] },
];
assert.deepEqual([...duplicateItems(items)], [["wf2", "wf1"], ["co2", "co1"]]);
// The second link holds the first one's checking and a new savings: a copy (its checking shows twice), not a whole one.
const relink = [
  { id: "b1", institution_id: "ins_1", created_at: "2026-11-01T10:00", accounts: [chk] },
  { id: "b2", institution_id: "ins_1", created_at: "2026-12-01T10:00", accounts: [chk, sav] },
  { id: "b3", institution_id: "ins_2", created_at: "2026-12-02T10:00", accounts: [chk] }, // another bank: not a copy
];
assert.deepEqual([...duplicateItems(relink)], [["b2", "b1"]]);
assert.equal(wholeCopy([chk, sav], [chk]), false);
assert.equal(wholeCopy(wf, wf), true);
console.log("links ok");
