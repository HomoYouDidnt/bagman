// Run: node --no-warnings src/lib/check-these.test.ts
// What the Accounts page's "Check these" card lists. Each case says what it checks, with the counter-example that would
// break it. Made-up data only.
import assert from "node:assert/strict";
import { copyLists, hiddenLine, isEmpty, uniqueHandovers, wayOf, WHY, type AcctIn, type CopyRowIn, type ItemIn, type TxnIn } from "./check-these.ts";
import type { HandoverSuggestion } from "./handover.ts";

const NOW = Date.parse("2027-01-20T12:00:00Z");
const ago = (days: number) => new Date(NOW - days * 864e5).toISOString();
const items: ItemIn[] = [
  { id: "it-pl", provider: "plaid", institution_name: "Maple Leaf Credit Union" },
  { id: "it-sf", provider: "simplefin", institution_name: "SimpleFIN" },
];
const accts: AcctIn[] = [
  { id: "chk", item_id: "it-pl", official_name: null, included: true },
  { id: "sf", item_id: "it-sf", official_name: "Harbor Town Bank", included: true },
  { id: "off", item_id: "it-pl", official_name: null, included: false },
];
let n = 0;
const t = (o: Partial<TxnIn>): TxnIn => ({
  id: `t${++n}`, account_id: "chk", date: "2027-01-10", amount: 12.5, currency: null, name: "CORNER CAFE 123", merchant_name: null,
  custom_name: null, manual: false, import_key: null, pending: false, ignored: false, ...o,
});
const pair = (id: string, copy: TxnIn, of: TxnIn, how: string, at = ago(1)): CopyRowIn => ({ id, copy_id: copy.id, of_id: of.id, how, created_at: at });

// Where a row came from: a statement, typed in, or the link's bank (SimpleFIN names it per account).
assert.equal(wayOf({ manual: true, import_key: "k1" }, accts[0], new Map()), "Statement file");
assert.equal(wayOf({ manual: true, import_key: null }, accts[0], new Map()), "Typed in by you");
const im = new Map(items.map((i) => [i.id, i]));
assert.equal(wayOf({ manual: false, import_key: null }, accts[0], im), "Maple Leaf Credit Union");
assert.equal(wayOf({ manual: false, import_key: null }, accts[1], im), "Harbor Town Bank", "SimpleFIN's bank is on the account, not 'SimpleFIN'");
assert.equal(wayOf({ manual: false, import_key: null }, undefined, im), "Your bank link", "no account read: still a plain label");
// A statement row moved onto a linked account by a handover is still a statement row.
assert.equal(wayOf({ manual: true, import_key: "k2" }, accts[0], im), "Statement file");

{
  // A review pair where both still count is asked about; both sides carry their own way.
  const file = t({ manual: true, import_key: "f1", amount: 41.2, date: "2027-01-09", name: "GAS STOP 77" });
  const link = t({ amount: 48.0, date: "2027-01-10", name: "GAS STOP 77 PUMP" });
  const { review, hidden } = copyLists([pair("p1", link, file, "review")], [file, link], accts, items, NOW);
  assert.equal(review.length, 1);
  assert.equal(hidden.length, 0);
  assert.equal(review[0].of.way, "Statement file");
  assert.equal(review[0].copy.way, "Maple Leaf Credit Union");
  assert.equal(review[0].copy.amount, 48);
}
{
  // Counter-example: a review pair where the person already hid one row can't count twice: no question.
  const a = t({}), b = t({ manual: true, import_key: "f2", ignored: true });
  assert.equal(copyLists([pair("p2", a, b, "review")], [a, b], accts, items, NOW).review.length, 0);
  // Or where one row is on a switched-off account (the read leaves it out, and the account says so too).
  const c = t({ account_id: "off" }), d = t({ manual: true, import_key: "f3" });
  assert.equal(copyLists([pair("p3", c, d, "review")], [c, d], accts, items, NOW).review.length, 0);
  // Or where a row is gone (its connection was removed): nothing to show.
  assert.equal(copyLists([pair("p4", a, t({}), "review")], [a], accts, items, NOW).review.length, 0);
}
{
  // Hidden by Bagman in the last 30 days, still hidden: listed with what it's a copy of.
  const keep = t({ manual: true, import_key: "f4", date: "2027-01-05" });
  const copy = t({ ignored: true, date: "2027-01-06" });
  const pend = t({ ignored: true, pending: true, date: "2027-01-07", amount: 15 });
  const keep2 = t({ manual: true, import_key: "f5", date: "2027-01-07" });
  const { hidden } = copyLists([pair("h1", copy, keep, "sure"), pair("h2", pend, keep2, "pending")], [keep, copy, pend, keep2], accts, items, NOW);
  assert.deepEqual(hidden.map((h) => h.id), ["h2", "h1"], "newest charge first");
  assert.equal(hidden[0].copy.pending, true);
  assert.equal(hidden[1].of.way, "Statement file");
}
{
  // Counter-examples for the hidden list: older than 30 days; shown again already (released, or the person counted it);
  // confirmed or declined by the person (their own answer, not Bagman's hide); on a switched-off account.
  const keep = t({ manual: true, import_key: "f6" });
  const old = t({ ignored: true }), shown = t({ ignored: false }), mine = t({ ignored: true }), off = t({ ignored: true, account_id: "off" });
  const { hidden, review } = copyLists([
    pair("o1", old, keep, "sure", ago(31)),
    pair("o2", shown, keep, "sure"),
    pair("o3", mine, keep, "confirmed"),
    pair("o4", mine, keep, "declined"),
    pair("o5", off, keep, "pending"),
    pair("o6", mine, keep, "sure", "not a date"),
  ], [keep, old, shown, mine, off], accts, items, NOW);
  assert.equal(hidden.length, 0);
  assert.equal(review.length, 0);
  // The edge: exactly 30 days ago is still in.
  const at = t({ ignored: true });
  assert.equal(copyLists([pair("e1", at, keep, "sure", ago(30))], [keep, at], accts, items, NOW).hidden.length, 1);
}
{
  // Two real identical charges: two review pairs, each its own question (nothing folded together by amount or day).
  const a = t({}), b = t({}), fa = t({ manual: true, import_key: "f7" }), fb = t({ manual: true, import_key: "f8" });
  const { review } = copyLists([pair("r1", a, fa, "review"), pair("r2", b, fb, "review")], [a, b, fa, fb], accts, items, NOW);
  assert.equal(review.length, 2);
}
{
  // Money in keeps its sign (a refund shows as money in, not as a charge).
  const a = t({ amount: -20 }), b = t({ amount: -19, manual: true, import_key: "f9" });
  assert.equal(copyLists([pair("s1", a, b, "review")], [a, b], accts, items, NOW).review[0].copy.amount, -20);
}

// One question per pair of accounts, even when two links both raise it.
const side = (id: string) => ({ id, name: `Acct ${id}`, institution: null, last4: "0000", manual: false });
const s = (from: string, to: string): HandoverSuggestion => ({ from: side(from), to: side(to), why: "sure" });
assert.deepEqual(uniqueHandovers([s("a", "b"), s("a", "b"), s("b", "a"), s("c", "c")]).map((x) => `${x.from.id}>${x.to.id}`), ["a>b", "b>a"]);
for (const w of ["sure", "other_bank", "kind_differs", "no_last_four", "several"] as const) assert.ok(WHY[w] && !/—/.test(WHY[w]), w);

assert.equal(hiddenLine(1), "1 charge was hidden as a copy of one you already had.");
assert.equal(hiddenLine(3), "3 charges were hidden as copies of ones you already had.");
assert.equal(isEmpty({ handovers: [], review: [], hidden: [] }), true);
assert.equal(isEmpty({ handovers: [s("a", "b")], review: [], hidden: [] }), false);
console.log("check these ok");
