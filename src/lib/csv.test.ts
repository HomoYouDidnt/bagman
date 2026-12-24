import assert from "node:assert/strict";
import { csvCell, toCsv, txnRow, type ExportTxn } from "./csv.ts";

assert.equal(csvCell("plain"), "plain");
assert.equal(csvCell('say "hi", ok'), '"say ""hi"", ok"');
assert.equal(csvCell("=HYPERLINK(\"x\")"), `"'=HYPERLINK(""x"")"`);
assert.equal(csvCell("-2+3"), "'-2+3", "text that looks like a formula can't run");
assert.equal(csvCell("@SUM(A1)"), "'@SUM(A1)");
assert.equal(csvCell(-12.5), "-12.5", "numbers stay numbers");
assert.equal(csvCell(null), "");
assert.equal(csvCell("two\nlines"), '"two\nlines"');
assert.ok(toCsv(["A"], [["b"]]).startsWith("\uFEFFA\r\nb\r\n"));

const t: ExportTxn = { date: "2026-03-02", amount: 42.5, currency: null, name: "SQ *SAMPLE CAFE", merchant_name: "Sample Cafe", custom_name: null, pending: false, note: null, tags: ["work"],
  category: { label: "Food and drink" }, account: { name: "Everyday Checking", custom_name: null, mask: "0000" }, splits: [] };
assert.deepEqual(txnRow(t, "USD"), ["2026-03-02", "Sample Cafe", -42.5, "USD", "Food and drink", "Everyday Checking 0000", false, "", "work", ""]);
assert.equal(txnRow({ ...t, account: { ...t.account!, included: false } }, "USD").at(-1), "yes", "a switched-off account's row says so");
assert.equal(txnRow({ ...t, account: { ...t.account!, included: true } }, "USD").at(-1), "");
assert.equal(txnRow({ ...t, amount: -1000, custom_name: "Pay" }, "USD")[2], 1000, "money in is positive");
assert.equal(txnRow({ ...t, amount: 0 }, "USD")[2], 0, "never -0");
assert.equal(txnRow({ ...t, splits: [{ amount: 30, category: { label: "Food" } }, { amount: 12.5, category: { label: "Home" } }] }, "USD")[4], "Food 30.00; Home 12.50");
console.log("csv ok");
