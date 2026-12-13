// Run: node src/lib/receipts.test.ts
// Receipts: reading one out of an email, file checks, matching to a charge, the export. Every store, amount and
// person here is made up.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bestMatch, cell, chargedOf, csv, FILE_NAME, fit, mailCopy, mailDay, parseReceipt, RECEIPT_QUERY, safeName, sameOrder, senderName, sniff, totalOf, type Charge } from "./receipts.ts";
import { crc32, zip } from "./zip.ts";

// The day an email went out, in its own time zone.
assert.equal(mailDay("Sat, 13 Dec 2026 23:02:11 -0500"), "2026-12-13");
assert.equal(mailDay("1 Feb 2027 08:00:00 +0000"), "2027-02-01");
assert.equal(mailDay("nonsense"), null);

// Who sent it.
assert.equal(senderName('"Lantern Hardware" <orders@lanternhw.example>'), "Lantern Hardware");
assert.equal(senderName("Kettle & Pine <hello@kettlepine.example>"), "Kettle & Pine");
assert.equal(senderName("receipts@mail.bluefinch.example"), "Bluefinch");
assert.equal(senderName("<no-reply@shop.example>"), "Shop");

// The total: the best-named one, never a subtotal, savings, before-tax or a discount.
assert.equal(totalOf("Subtotal $40.00\nTax $2.40\nOrder Total: $42.40"), 42.4);
assert.equal(totalOf("Items (2): $30.00 | Total before tax: $30.00 | Estimated tax $1.80 | Order total (2 items): $31.80"), 31.8);
assert.equal(totalOf("Sub-total $10.00 Total savings $2.00 Total $8.53"), 8.53);
assert.equal(totalOf("Sub total $10.00 Total $10.60"), 10.6);
assert.equal(totalOf("Amount charged: $1,204.99 to Visa ending 0000"), 1204.99);
assert.equal(totalOf("Discount -$5.00 Total -$5.00"), null, "a negative total isn't a purchase");
assert.equal(totalOf("Thanks for shopping. Your cart: Widget $5.00"), null, "no named total");
assert.equal(totalOf("<td>Grand&nbsp;Total</td>".replace("&nbsp;", " ") + " <td>$ 12.00</td>"), 12);
assert.equal(totalOf("Total $5.00 ... Total $7.25"), 7.25, "the last of the same label");
assert.equal(totalOf("Total tax $1.00 Total $11.00"), 11);

// A receipt, or not one.
const mail = (subject: string, text: string, from = '"Lantern Hardware" <orders@lanternhw.example>') => ({ id: "m1", subject, from, date: "Tue, 1 Dec 2026 10:00:00 -0500", text });
assert.deepEqual(parseReceipt(mail("Your order #LH-48213 is confirmed", "Thanks! Order number LH-48213. Subtotal $20.00 Tax $1.20 Order total $21.20")),
  { merchant: "Lantern Hardware", amount: 21.2, charged: null, date: "2026-12-01", order: "LH-48213" });
assert.equal(parseReceipt(mail("Your order has shipped", "Order total $21.20")), null, "shipping notes aren't receipts");
assert.equal(parseReceipt(mail("Your refund is on its way", "Refund total $21.20")), null);
assert.equal(parseReceipt(mail("Still in your cart", "Total $21.20")), null);
assert.equal(parseReceipt(mail("Your receipt", "We loved having you.")), null, "no total, no receipt");
assert.equal(parseReceipt(mail("Your receipt", "Total $9.00"))?.order, null);

// The search: Purchases or receipt-ish subjects, never Affirm, ads or chats.
for (const s of ["category:purchases", "-category:promotions", "-from:affirm.com", "-in:chats", "receipt"]) assert.ok(RECEIPT_QUERY.includes(s));

// The same order twice (order + confirmation) is one receipt.
assert.ok(sameOrder({ merchant: "Lantern Hardware", amount: 21.2, receipt_date: "2026-11-28" }, { merchant: "lantern hardware", amount: 21.2, date: "2026-12-01", order: null }));
assert.ok(!sameOrder({ merchant: "Lantern Hardware", amount: 21.2, receipt_date: "2026-10-01" }, { merchant: "Lantern Hardware", amount: 21.2, date: "2026-12-01", order: null }));
assert.ok(!sameOrder({ merchant: "Lantern Hardware", amount: 21.3, receipt_date: "2026-12-01" }, { merchant: "Lantern Hardware", amount: 21.2, date: "2026-12-01", order: null }));

// Files are what their bytes say, never what their name says.
const bytes = (...xs: (number | string)[]) => new Uint8Array(xs.flatMap((x) => (typeof x === "string" ? [...x].map((c) => c.charCodeAt(0)) : [x])));
assert.equal(sniff(bytes("%PDF-1.7"))?.ext, "pdf");
assert.equal(sniff(bytes(0xff, 0xd8, 0xff, 0xe0))?.ext, "jpg");
assert.equal(sniff(bytes(0x89, "PNG", 0x0d, 0x0a, 0x1a, 0x0a))?.ext, "png");
assert.equal(sniff(bytes("RIFF", 0, 0, 0, 0, "WEBPVP8 "))?.ext, "webp");
assert.equal(sniff(bytes(0, 0, 0, 24, "ftypheic", 0, 0, 0, 0))?.ext, "heic");
assert.equal(sniff(bytes("<html><script>")), null);
assert.equal(sniff(bytes("MZ", 0x90, 0)), null, "a program isn't a receipt");
assert.ok(FILE_NAME.test(`${"a".repeat(64)}.pdf`));
for (const bad of ["../secrets.bin", `${"a".repeat(64)}.exe`, `${"a".repeat(63)}.pdf`, `${"A".repeat(64)}.pdf`, `x/${"a".repeat(64)}.pdf`]) assert.ok(!FILE_NAME.test(bad), bad);

// The email copy escapes everything Bagman adds.
const copy = mailCopy({ from: "<x@y.example>", subject: "<script>alert(1)</script>", date: "d", html: null, text: "<img src=x onerror=1>" });
assert.ok(!copy.includes("<script>alert") && !copy.includes("<img src=x") && copy.includes("&lt;img src=x"));

// Matching a receipt to its charge.
const C = (id: string, date: string, amount: number, name: string, merchant_name: string | null = null): Charge => ({ id, date, amount, name, merchant_name, custom_name: null });
const r = { id: "r1", amount: 21.2, receipt_date: "2026-12-01", merchant: "Lantern Hardware" };
assert.equal(fit(r, C("a", "2026-12-03", 21.2, "LANTERN HW #22")), 98, "name and 2 days");
assert.equal(fit(r, C("a", "2026-12-03", 21.2, "SQ *COFFEE")), -2);
assert.equal(fit(r, C("a", "2026-12-12", 21.2, "LANTERN")), null, "too late");
assert.equal(fit(r, C("a", "2026-11-27", 21.2, "LANTERN")), null, "too early");
assert.equal(fit(r, C("a", "2026-12-02", 21.21, "LANTERN")), null, "a cent off");
assert.equal(fit(r, C("a", "2026-12-02", -21.2, "LANTERN")), null, "money in isn't a purchase");
assert.equal(fit({ ...r, amount: null }, C("a", "2026-12-02", 21.2, "LANTERN")), null);
assert.deepEqual(bestMatch(r, [C("a", "2026-12-02", 21.2, "SQ *COFFEE"), C("b", "2026-12-02", 9, "LANTERN")]), { kind: "auto", charge: "a" }, "only one fits");
assert.deepEqual(bestMatch(r, [C("a", "2026-12-02", 21.2, "SQ *COFFEE"), C("b", "2026-12-04", 21.2, "LANTERNHW")]), { kind: "auto", charge: "b" }, "one fits by name");
assert.deepEqual(bestMatch(r, [C("a", "2026-12-02", 21.2, "SQ *COFFEE"), C("b", "2026-12-04", 21.2, "GAS 44")]), { kind: "pick", charges: ["a", "b"] }, "two strangers: the user picks");
assert.deepEqual(bestMatch(r, [C("a", "2026-12-02", 21.2, "LANTERN")], new Set(["a"])), { kind: "pick", charges: ["a"] }, "taken by another receipt: ask");
assert.deepEqual(bestMatch(r, [C("a", "2026-12-02", 21.2, "LANTERN"), C("b", "2026-12-02", 21.2, "LANTERN")], new Set(["a"])), { kind: "auto", charge: "b" });
assert.deepEqual(bestMatch(r, []), { kind: "none" });

// The export: CSV cells a spreadsheet can't run, and file names every system takes.
assert.equal(cell("=HYPERLINK(\"x\")"), `"'=HYPERLINK(""x"")"`);
assert.equal(cell("-12.5"), "-12.5");
assert.equal(cell("+1 555"), "'+1 555");
assert.equal(cell("@SUM"), "'@SUM");
assert.equal(cell("a,b"), '"a,b"');
assert.equal(cell(null), "");
assert.equal(csv([["Date", "Amount"], ["2026-12-01", 21.2]]), "Date,Amount\r\n2026-12-01,21.2\r\n");
assert.equal(safeName('Kettle & Pine: "Order" 2/3'), "Kettle & Pine Order 2 3");
assert.equal(safeName("con"), "_con");
assert.equal(safeName("..."), "_");

// The zip opens in any zip tool, names and bytes intact.
assert.equal(crc32(new TextEncoder().encode("123456789")), 0xcbf43926);
const files = [{ name: "receipts.csv", data: new TextEncoder().encode("a,b\r\n".repeat(200)) }, { name: "receipts/2026-12-01 Café.pdf", data: new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 1, 2, 3]) }];
const dir = mkdtempSync(join(tmpdir(), "zip-"));
writeFileSync(join(dir, "t.zip"), zip(files, new Date(2026, 11, 13, 10, 0, 0)));
const out = execFileSync("python3", ["-I", "-c", "import zipfile,sys,json;z=zipfile.ZipFile(sys.argv[1]);assert z.testzip() is None;print(json.dumps({i.filename:[i.compress_type,len(z.read(i))] for i in z.infolist()}))", join(dir, "t.zip")]).toString();
assert.deepEqual(JSON.parse(out), { "receipts.csv": [8, 1000], "receipts/2026-12-01 Café.pdf": [0, 8] });


// Formats seen in real store mail (made-up stores and amounts): "12.34 USD" with no dollar sign, "totaling",
// store credit paying part, and mail that only looks like a receipt.
assert.equal(totalOf("Order #\n123-4567890-1234567\nGrand Total:\n27.45 USD\n"), 27.45);
assert.equal(totalOf("Your payment, totaling $118.20, has been processed."), 118.2);
assert.equal(totalOf("Version 2.10 USD prices"), null);
const credit = "Subtotal\n$64.00\nShipping\n$7.50\nTaxes\n$3.84\nTotal\n$75.34 USD\nYou saved $12.00\nStore credit\n$5.10\nVisa (ending in 0000)\n$70.24";
assert.equal(totalOf(credit), 75.34);
assert.equal(chargedOf(credit), 70.24);
assert.equal(chargedOf("Subtotal $20.00 Total $21.20 Paid with Visa"), null);
assert.equal(chargedOf("Total $30.00 Gift card $30.00"), null); // nothing reached the card
const mk = (subject: string, text: string) => parseReceipt({ id: "abc123x", subject, from: "Shop <s@shop.example>", date: "Tue, 01 Dec 2026 10:00:00 -0500", text });
assert.equal(mk("Order 4411 confirmed", credit)?.charged, 70.24);
for (const subject of ["There was an error with a recent purchase.", "Your subscription will renew soon", "Plus: Upcoming Renewal", "Alex, your tracking information is inside", "Payment declined"])
  assert.equal(mk(subject, "Order total: $9.99"), null, subject);
assert.ok(fit({ id: "r", amount: 75.34, charged: 70.24, receipt_date: "2026-12-01", merchant: "Shop" }, { id: "c", date: "2026-12-02", amount: 70.24, name: "SHOP", merchant_name: null, custom_name: null }) != null);
assert.equal(fit({ id: "r", amount: 75.34, charged: null, receipt_date: "2026-12-01", merchant: "Shop" }, { id: "c", date: "2026-12-02", amount: 70.24, name: "SHOP", merchant_name: null, custom_name: null }), null);
console.log("receipts ok");

// A kept email has nothing that runs, loads or links out.
{
  const { tame } = await import("./receipts.ts");
  const dirty = `<html><head><meta http-equiv="refresh" content="0;url=https://x.example"><base href="https://x.example/"><script>steal()</script></head>
<body onload="x()"><a href="https://track.example/c?id=1">Order</a><img src="https://pixel.example/o.gif" width=1><img src='data:image/png;base64,AAAA'>
<iframe src="https://x.example"></iframe><form action="https://x.example"><input name=a></form><div style="color:red" ONCLICK='y()'>Total $5.00</div><svg><script>z()</script></svg></body></html>`;
  const clean = tame(dirty);
  for (const bad of ["<script", "<meta", "<base", "<iframe", "<form", "<input", "<svg", ' href="https', ' src="https', "onload=", "ONCLICK="]) assert.ok(!clean.includes(bad), bad);
  assert.ok(clean.includes("data:image/png;base64,AAAA") && clean.includes("Total $5.00") && clean.includes("data-off-href"));
  assert.ok(mailCopy({ from: "a", subject: "s", date: "d", html: dirty, text: "" }).includes("data-off-src"));
  console.log("receipts html ok");
}
