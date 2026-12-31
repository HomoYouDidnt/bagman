// Run: node --no-warnings src/lib/handover-match.test.ts
// Made-up banks, names and numbers only.
import assert from "node:assert/strict";
import { matchHandovers, maskFromName, sameInstitution, type Side } from "./handover-match.ts";

// Last four from a name.
assert.equal(maskFromName("Everyday Checking ...1234"), "1234");
assert.equal(maskFromName("Everyday Checking …1234"), "1234");
assert.equal(maskFromName("Rewards Card (1234)"), "1234");
assert.equal(maskFromName("Visa x1234"), "1234");
assert.equal(maskFromName("Visa X1234 "), "1234");
assert.equal(maskFromName("Checking ending in 1234"), "1234");
assert.equal(maskFromName("Savings #1234"), "1234");
assert.equal(maskFromName("Card ****1234"), "1234");
assert.equal(maskFromName("Checking - 1234"), "1234");
assert.equal(maskFromName("Checking 1234"), "1234");
assert.equal(maskFromName("Holiday savings 2026"), null, "a year isn't a last four");
assert.equal(maskFromName("Holiday savings x2026"), "2026", "marked, it is");
assert.equal(maskFromName("Account 12345"), null, "five digits: not a last four");
assert.equal(maskFromName("Checking"), null);
assert.equal(maskFromName(null), null);

// Banks' names.
assert.equal(sameInstitution("Sample Fargo", "Sample Fargo Bank, N.A."), true);
assert.equal(sameInstitution("Bank of Example", "Example Bank"), true);
assert.equal(sameInstitution("Bank of Example", "Capital Sample Bank"), false, "\"bank\" alone names no bank");
assert.equal(sameInstitution("First Credit Union", "First Community Bank"), false, "common words only");
assert.equal(sameInstitution(null, "Example Bank"), false);

let n = 0;
const acct = (o: Partial<Side>): Side => ({ id: `a${++n}`, item_id: "old", name: "Checking", mask: null, type: "depository", subtype: "checking", manual: false, included: true, institution: "Sample Fargo", ...o });

// Statement files, then SimpleFIN: the imported account has no bank name; the SimpleFIN one has no mask.
{
  const file = acct({ item_id: null, manual: true, institution: null, name: "Everyday Checking ...1234" });
  const sf = acct({ item_id: "sf", name: "Everyday Checking 1234", institution: "Sample Fargo" });
  assert.deepEqual(matchHandovers([sf], [file]), { auto: [{ from: file.id, to: sf.id }], suggest: [] });
}
// SimpleFIN, then Plaid (and Plaid, then SimpleFIN): same last four, kind and bank.
{
  const sf = acct({ item_id: "sf", name: "Checking (1234)", institution: "Sample Fargo" });
  const pl = acct({ item_id: "pl", mask: "1234", institution: "Sample Fargo Bank" });
  assert.deepEqual(matchHandovers([pl], [sf]).auto, [{ from: sf.id, to: pl.id }]);
  assert.deepEqual(matchHandovers([sf], [pl]).auto, [{ from: pl.id, to: sf.id }]);
}
// Two cards with the same last four at different banks: asked, not merged.
{
  const a = acct({ item_id: "x", mask: "4242", type: "credit", subtype: "credit card", institution: "Example Bank" });
  const b = acct({ item_id: "y", mask: "4242", type: "credit", subtype: "credit card", institution: "Capital Sample" });
  assert.deepEqual(matchHandovers([b], [a]), { auto: [], suggest: [{ from: a.id, to: b.id, why: "other_bank" }] });
}
// A checking and a card with the same last four at one bank: two accounts.
{
  const chk = acct({ item_id: "x", mask: "1234" });
  const card = acct({ item_id: "y", mask: "1234", type: "credit", subtype: "credit card" });
  assert.deepEqual(matchHandovers([card], [chk]), { auto: [], suggest: [] });
  assert.deepEqual(matchHandovers([acct({ item_id: "y", mask: "1234", subtype: "savings" })], [chk]), { auto: [], suggest: [] }, "checking and savings");
}
// An account the person switched off before: left alone, not even asked.
{
  const off = acct({ item_id: "x", mask: "1234", included: false });
  assert.deepEqual(matchHandovers([acct({ item_id: "y", mask: "1234" })], [off]), { auto: [], suggest: [] });
  const offFile = acct({ item_id: null, manual: true, institution: null, included: false });
  assert.deepEqual(matchHandovers([acct({ item_id: "y", mask: "1234" })], [offFile]), { auto: [], suggest: [] });
}
// The same connection again (a sync re-saving its accounts): nothing.
{
  const a = acct({ item_id: "x", mask: "1234" }), b = acct({ item_id: "x", mask: "1234" });
  assert.deepEqual(matchHandovers([b], [a]), { auto: [], suggest: [] });
}
// Two sure candidates for one new account: neither is sure.
{
  const file = acct({ item_id: null, manual: true, institution: null, mask: "1234" });
  const sf = acct({ item_id: "sf", mask: "1234" });
  const pl = acct({ item_id: "pl", mask: "1234" });
  const r = matchHandovers([pl], [file, sf]);
  assert.deepEqual(r.auto, []);
  assert.deepEqual(r.suggest.map((p) => [p.from, p.why]), [[file.id, "several"], [sf.id, "several"]]);
  // One old account, two new ones with its last four: also a question.
  const twin = acct({ item_id: "pl", mask: "1234", name: "Checking 2" });
  assert.deepEqual(matchHandovers([pl, twin], [sf]).auto, []);
}
// Undone or declined pairs, and an account that already took over: not made or asked again.
{
  const sf = acct({ item_id: "sf", mask: "1234" }), pl = acct({ item_id: "pl", mask: "1234" });
  assert.deepEqual(matchHandovers([pl], [sf], new Set([`${sf.id}>${pl.id}`])), { auto: [], suggest: [] });
  assert.deepEqual(matchHandovers([pl], [sf], new Set([`*>${pl.id}`])), { auto: [], suggest: [] });
}
// A hand-kept checking with no last four: asked. A cash account isn't a checking account.
{
  const kept = acct({ item_id: null, manual: true, institution: null, name: "My checking" });
  const cash = acct({ item_id: null, manual: true, institution: null, name: "Wallet", subtype: "cash" });
  const sf = acct({ item_id: "sf", name: "Everyday Checking 1234" });
  assert.deepEqual(matchHandovers([sf], [kept, cash]), { auto: [], suggest: [{ from: kept.id, to: sf.id, why: "no_last_four" }] });
}
// A card's statement imported as a checking account (the import's default kind), same last four as the linked card.
{
  const file = acct({ item_id: null, manual: true, institution: null, name: "Rewards card x4242" });
  const card = acct({ item_id: "pl", mask: "4242", type: "credit", subtype: "credit card" });
  assert.deepEqual(matchHandovers([card], [file]), { auto: [], suggest: [{ from: file.id, to: card.id, why: "kind_differs" }] });
}
// A sure match wins over the questions for that new account.
{
  const file = acct({ item_id: null, manual: true, institution: null, mask: "1234" });
  const kept = acct({ item_id: null, manual: true, institution: null, name: "My checking" });
  const sf = acct({ item_id: "sf", mask: "1234" });
  assert.deepEqual(matchHandovers([sf], [file, kept]), { auto: [{ from: file.id, to: sf.id }], suggest: [] });
}
// A hand-added account never takes over, and one switched off just after linking doesn't either.
{
  const file = acct({ item_id: null, manual: true, institution: null, mask: "1234" });
  assert.deepEqual(matchHandovers([acct({ item_id: null, manual: true, mask: "1234" })], [file]).auto, []);
  assert.deepEqual(matchHandovers([acct({ item_id: "sf", mask: "1234", included: false })], [file]).auto, []);
}
console.log("handover-match ok");
