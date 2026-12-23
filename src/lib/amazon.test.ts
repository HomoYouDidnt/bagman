// Run: node --no-warnings src/lib/amazon.test.ts
// Made-up orders, shaped like Amazon's real mail (Dec 2026): an order sent in two boxes is two charges, a box with two
// orders is two charges, the box's mail can name only one of its orders, and shipped totals carry float noise.
import assert from "node:assert/strict";
import { isAmazonCharge, parseAmazon, planAmazon, type AmazonMail, type AmzCharge } from "./amazon.ts";

const RLE = "\u202b";
const orderMail = (id: string, date: string, subject: string, groups: [string, string][][]) => ({
  id, date, subject, from: "Amazon.com <auto-confirm@amazon.com>",
  // each order: its delivery groups (order number shown once per group, with its edit link), then its Grand Total
  text: `Your Orders\n\n    Sample, thanks for your order!\n` + groups.map((g) => g.map(([order]) =>
    `Arriving tomorrow\n\nSample - SAMPLE CITY, ST\n\nOrder #\n${RLE}${order}\n\nView or edit order\nhttps://www.amazon.com/your-orders/order-details?orderID=${order}&ref_=x\n`).join("\n") + `\nGrand Total:\n${g[0][1]} USD\n`).join("\n") + "\n©2026 Amazon.com",
});
const shipMail = (id: string, date: string, subject: string, shown: string, link: string, total: string, otherSeller = false) => ({
  id, date, subject, from: "Amazon.com <shipment-tracking@amazon.com>",
  text: `    Sample, your package was shipped!\nArriving tomorrow\n\nSample - SAMPLE CITY, ST\n\nOrder #\n${RLE}${shown}\n\nTrack package\nhttps://www.amazon.com/progress-tracker/package?_encoding=UTF8&orderId=${link}&packageIndex=0&shipmentId=X1&ref_=x\n\nTotal\n${total} USD\n\nView related transactions in Your Transactions\nhttps://www.amazon.com/cpe/yourpayments/transactions?transactionTag=${shown}&ref_=x\n\nYour invoice can be accessed here. ( https://www.amazon.com/gp/css/summary/print.html?orderID=${shown}&ref_=x )${otherSeller ? " One or more items in your shipment was supplied by a different seller than the seller you purchased the item from." : ""} Unless otherwise noted, items sold by Amazon are subject to sales tax.`,
});
const refundMail = (id: string, date: string, order: string, amount: string, via = "Visa ending in 0000") => ({
  id, date, subject: `Refund on order ${order}`, from: "Amazon.com <payments-messages@amazon.com>",
  text: `Hello, We're writing to let you know we processed your refund of $${amount} for your Order ${order} from Sample Seller. Item Refund: $1.00 Item Tax Refund: $0.10 ${via.startsWith("Installment") ? via : `Refunded to: ${via}`}: $${amount}`,
});
const P = (m: Parameters<typeof parseAmazon>[0]) => { const r = parseAmazon(m); assert.ok(r, `parses: ${m.subject}`); return r; };
const ch = (id: string, date: string, amount: number, name = "AMAZON MARK* SAMPLE01 AMAZON.COM/WA"): AmzCharge => ({ id, date, amount, name, merchant_name: null });

const A = "111-0000001-0000001", B = "111-0000002-0000002", C = "111-0000003-0000003", D = "111-0000004-0000004", E = "111-0000005-0000005";

// ---- parsing ----
// An "Ordered" mail with two orders: order A shown twice (two boxes), then its total; order B with its own.
const o1 = P(orderMail("m1", "Sun, 13 Dec 2026 13:54:09 +0000", "Ordered 3 items: Sample Throws, Sample Notebooks, and more", [[[A, "40.10"], [A, "40.10"]], [[B, "12.34"]]]));
assert.equal(o1.kind, "order");
assert.deepEqual(o1.kind === "order" && o1.orders, [{ order: A, total: 4010 }, { order: B, total: 1234 }]);
assert.equal(o1.label, "Sample Throws, Sample Notebooks, and more");
assert.equal(o1.day, "2026-12-13");

// Shipped totals with float noise round to the cent; the hidden U+202B in front of the number doesn't stop it.
const s1 = P(shipMail("m2", "Sun, 13 Dec 2026 19:11:49 +0000", "Shipped 1 item: Sample Supplements", A, A, "14.669999999999998", true));
assert.deepEqual(s1.kind === "ship" && [s1.total, s1.orders], [1467, [A]]);
assert.equal(P(shipMail("x", "Sun, 13 Dec 2026 19:11:49 +0000", "Shipped 1 item: X", A, A, "18.009999999999998")).kind === "ship" &&
  (P(shipMail("x", "Sun, 13 Dec 2026 19:11:49 +0000", "Shipped 1 item: X", A, A, "18.009999999999998")) as { total: number }).total, 1801);
assert.equal((P(shipMail("x", "Sun, 13 Dec 2026 19:11:49 +0000", "Shipped 1 item: X", A, A, "38.18000000000001")) as { total: number }).total, 3818);
// A box whose mail shows order B while its Track link carries order C: both are read.
const s3 = P(shipMail("m4", "Mon, 14 Dec 2026 01:06:00 +0000", "Shipped 2 items: Sample Mug, Sample Throw", B, C, "57.769999999999996", true));
assert.deepEqual(s3.kind === "ship" && s3.orders, [B, C]);
// The HTML version: "$61.05", order number inside an encoded redirect link.
const html = P({ id: "h", date: "Mon, 14 Dec 2026 01:06:00 +0000", subject: "Shipped 2 items: Sample", from: "shipment-tracking@amazon.com",
  text: `Order # ${RLE}${B} Track package https://www.amazon.com/gp/r.html?C=1&U=https%3A%2F%2Fwww.amazon.com%2Fprogress-tracker%2Fpackage%3ForderId%3D${C.replace(/-/g, "%2D")}%26x%3D1 Total $61.05` });
assert.deepEqual(html.kind === "ship" && [html.total, html.orders], [6105, [B, C]]);

// Refunds: amount and order; one paid back to an Affirm plan says so.
const r1 = P(refundMail("m5", "Thu, 10 Dec 2026 11:22:50 +0000", D, "50.58"));
assert.deepEqual(r1.kind === "refund" && [r1.total, r1.orders, r1.affirm], [5058, [D], false]);
const r2 = P(refundMail("m6", "Thu, 10 Dec 2026 11:22:50 +0000", D, "50.58", "Installment"));
assert.equal(r2.kind === "refund" && r2.affirm, true);

// Not ours: a look-alike sender, deliveries, reviews, a promotional credit, a mail with no total.
assert.equal(parseAmazon({ ...shipMail("z", "Sun, 13 Dec 2026 19:11:49 +0000", "Shipped 1 item: X", A, A, "9.99"), from: "Amazon.com <shipment-tracking@amazon-orders.example>" }), null);
assert.equal(parseAmazon({ ...shipMail("z", "Sun, 13 Dec 2026 19:11:49 +0000", "Shipped 1 item: X", A, A, "9.99"), from: "shipment-tracking@amazon.com.example" }), null);
assert.equal(parseAmazon({ id: "z", date: "Sun, 13 Dec 2026 19:11:49 +0000", subject: "Delivered 1 item: X", from: "order-update@amazon.com", text: `Order # ${A} Total 9.99 USD` }), null);
assert.equal(parseAmazon({ id: "z", date: "Sun, 13 Dec 2026 19:11:49 +0000", subject: "Here's your promotional credit", from: "account-update@amazon.com", text: "credit $2.25" }), null);
assert.equal(parseAmazon({ ...shipMail("z", "Sun, 13 Dec 2026 19:11:49 +0000", "Shipped 1 item: X", A, A, "9.99"), text: `Order # ${A} Track package` }), null, "no total: not read");
// Two orders shown before one total can't be split: left out, never guessed.
assert.equal(parseAmazon({ ...orderMail("z", "Sun, 13 Dec 2026 13:54:09 +0000", "Ordered 2 items: X", []), text: `Order # ${A} Order # ${B} Grand Total: 20.00 USD` }), null);
// A charge named "Shipped" by someone else (a phishing mail from a free address) is never read.
assert.equal(parseAmazon({ ...shipMail("z", "Sun, 13 Dec 2026 19:11:49 +0000", "Shipped 1 item: X", A, A, "9.99"), from: "\"shipment-tracking@amazon.com\" <someone@mail.example>" }), null);

// ---- which charges are Amazon store charges ----
assert.ok(isAmazonCharge(ch("c", "2026-12-14", 1, "AMAZON MARK* SAMPLE AMAZON.COM/WA")));
assert.ok(isAmazonCharge(ch("c", "2026-12-14", 1, "AMAZON.COM")));
assert.ok(!isAmazonCharge(ch("c", "2026-12-14", 1, "Amazon Prime")), "Prime never comes in a box");
assert.ok(!isAmazonCharge(ch("c", "2026-12-14", 1, "Amazon Digit*SAMPLE")), "digital orders have no box");
assert.ok(!isAmazonCharge(ch("c", "2026-12-14", 1, "Affirm Inc")), "an Affirm payment is never an Amazon charge (no double count)");
assert.ok(!isAmazonCharge(ch("c", "2026-12-14", 1, "SAMPLE CAFE")));

// ---- matching ----
const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const day = (d: string, h = "15:00:00") => `Mon, ${d.slice(8)} ${MON[Number(d.slice(5, 7)) - 1]} ${d.slice(0, 4)} ${h} +0000`;
const plan = (mails: AmazonMail[], charges: AmzCharge[], o = {}) => planAmazon(mails, charges, { today: "2026-12-30", ...o });

// 1. One order, one box, one charge.
{
  const ms = [P(orderMail("o", day("2026-12-01"), "Ordered 1 item: Sample", [[[A, "28.61"]]])), P(shipMail("s", day("2026-12-01", "22:00:00"), "Shipped 1 item: Sample", A, A, "28.61"))];
  const p = plan(ms, [ch("c1", "2026-12-01", 28.61), ch("noise", "2026-12-01", 5.5, "SAMPLE CAFE")]);
  assert.deepEqual(p.links.map((l) => [l.charge, l.orders]), [["c1", [A]]]);
  assert.match(p.links[0].note, /Amazon: Sample\. Order 111-0000001-0000001 \(\$28\.61\)\./);
  assert.equal(p.open.length, 0);
}

// 2. One order in two boxes = two charges (a shape seen in real mail).
{
  const ms = [P(orderMail("o", day("2026-12-14", "13:54:09"), "Ordered 2 items: X", [[[A, "40.10"], [A, "40.10"]]])),
    P(shipMail("s1", day("2026-12-14", "19:11:49"), "Shipped 1 item: Sample Supplements", A, A, "14.669999999999998", true)),
    P(shipMail("s2", day("2026-12-14", "19:16:38"), "Shipped 1 item: Sample Notebooks", A, A, "25.43"))];
  const p = plan(ms, [ch("c1", "2026-12-14", 14.67), ch("c2", "2026-12-14", 25.43)]);
  assert.deepEqual(p.links.map((l) => [l.charge, l.mail]), [["c1", "s1"], ["c2", "s2"]]);
  for (const l of p.links) assert.match(l.note, /Part of order 111-0000001-0000001 \(\$40\.10\), sent in more than one box\./);
  assert.match(p.links[0].note, /^Amazon: Sample Supplements\./, "each charge says what its box held");
}

// 3. Two orders in one box = two charges, and the box's mail names one order in the text and the other in the link
//    (a shape seen in real mail).
{
  const ms = [P(orderMail("o1", day("2026-12-14", "13:54:09"), "Ordered 1 item: X", [[[B, "26.11"]]])), P(orderMail("o2", day("2026-12-14", "14:05:56"), "Ordered 1 item: Y", [[[C, "31.66"]]])),
    P(shipMail("s", day("2026-12-15", "01:06:00"), "Shipped 2 items: Sample Mug, Sample Throw", B, C, "57.769999999999996", true))];
  const p = plan(ms, [ch("cB", "2026-12-14", 26.11, "AMAZON MARK* S1"), ch("cC", "2026-12-14", 31.66, "AMAZON.COM")]);
  assert.deepEqual(p.links.map((l) => [l.charge, l.orders[0]]).sort(), [["cB", B], ["cC", C]]);
  for (const l of p.links) assert.match(l.note, /This charge is order .*; the box held 2 orders \(\$57\.77\)\./);
}

// 4. A box that held two orders while its mail names only one of them anywhere (a shape seen in real mail):
//    the other is found because it was ordered that day, never shipped in another box, and fits to the cent.
{
  const ms = [P(orderMail("o1", day("2026-12-21", "16:15:17"), "Ordered 1 item: X", [[[D, "7.07"]]])), P(orderMail("o2", day("2026-12-21", "16:16:59"), "Ordered 1 item: Y", [[[E, "19.25"]]])),
    P(shipMail("s", day("2026-12-21", "19:26:39"), "Shipped 2 items: Sample Office", D, D, "26.32", true))];
  const p = plan(ms, [ch("c1", "2026-12-22", 7.07), ch("c2", "2026-12-22", 19.25)]);
  assert.deepEqual(p.links.map((l) => l.orders[0]).sort(), [D, E]);
}

// 5. A box that held all of one order and part of another (a shape seen in real mail, the rest of the
//    second order in its own box): "what's left" of the second order is worked out from its other box.
{
  const ms = [P(orderMail("o1", day("2026-12-20", "16:00:59"), "Ordered 3 items: X", [[[A, "70.20"], [A, "70.20"]]])), P(orderMail("o2", day("2026-12-20", "16:34:39"), "Ordered 1 item: Y", [[[B, "9.15"]]])),
    P(shipMail("s1", day("2026-12-21", "02:37:46"), "Shipped 3 items: X, Y", B, A, "40.65", true)),
    P(shipMail("s2", day("2026-12-21", "04:46:36"), "Shipped 1 item: X", A, A, "38.69999999999999"))];
  // 70.20 - 38.70 = 31.50 of order A in box 1, with all 9.15 of order B: 40.65.
  const p = plan(ms, [ch("cB", "2026-12-21", 9.15), ch("cA1", "2026-12-21", 31.5), ch("cA2", "2026-12-22", 38.7)]);
  assert.deepEqual(p.links.map((l) => [l.charge, l.orders[0]]).sort(), [["cA1", A], ["cA2", A], ["cB", B]]);
  assert.match(p.links.find((l) => l.charge === "cA1")!.note, /Part of order 111-0000001-0000001 \(\$70\.20\); the box held 2 orders/);
  assert.equal(p.open.length, 0);
}

// 6. Two charges of the same amount near the same box: the nearer date wins; same distance, the note says one of two.
{
  const ms = [P(shipMail("s", day("2026-12-11"), "Shipped 1 item: X", A, A, "18.01"))];
  let p = plan(ms, [ch("far", "2026-12-14", 18.01), ch("near", "2026-12-11", 18.01)]);
  assert.equal(p.links[0].charge, "near");
  assert.doesNotMatch(p.links[0].note, /One of two/);
  p = plan(ms, [ch("b", "2026-12-12", 18.01), ch("a", "2026-12-12", 18.01)]);
  assert.equal(p.links.length, 1);
  assert.match(p.links[0].note, /One of two Amazon charges of \$18\.01 near that day\./);
  // Two boxes and two same-amount charges: each box gets its own charge, none twice.
  p = plan([...ms, P(shipMail("s2", day("2026-12-11", "16:00:00"), "Shipped 1 item: Y", B, B, "18.01"))], [ch("b", "2026-12-12", 18.01), ch("a", "2026-12-12", 18.01)]);
  assert.deepEqual(p.links.map((l) => l.charge).sort(), ["a", "b"]);
}

// 7. Two orders on the same day whose boxes could pair up with the charges two different ways: never picked.
{
  const ms = [P(orderMail("o1", day("2026-12-05"), "Ordered 1 item: X", [[[A, "10.00"]]])), P(orderMail("o2", day("2026-12-05"), "Ordered 1 item: Y", [[[B, "10.00"]]])),
    P(shipMail("s", day("2026-12-05", "20:00:00"), "Shipped 2 items: X, Y", A, B, "30.00"))];
  // 10 + 20 or 10 + 10 + 10? Only "each charge is one order's total" sets count, and two orders of 10.00 can't make 30.
  const p = plan(ms, [ch("c1", "2026-12-05", 10), ch("c2", "2026-12-05", 20), ch("c3", "2026-12-05", 10)]);
  assert.equal(p.links.length, 0, "no set of whole orders adds up: left open");
  assert.equal(p.open.length, 1);
  assert.match(p.open[0].note, /No Amazon charge adds up to \$30\.00\. A gift card, points, another card or Affirm/);
  assert.deepEqual(p.open[0].options.sort(), ["c1", "c2", "c3"], "the charges it might be, to pick from");
}

// 7b. Two ways that both add up (the box's mail names order A, and B or C, both unshipped that day, could be the
//     other): never picked; it says there's more than one.
{
  const ms = [P(orderMail("o1", day("2026-12-05"), "Ordered 1 item: X", [[[A, "10.00"]]])), P(orderMail("o2", day("2026-12-05"), "Ordered 1 item: Y", [[[B, "20.00"]]])),
    P(orderMail("o3", day("2026-12-05"), "Ordered 1 item: Z", [[[C, "20.00"]]])), P(shipMail("s", day("2026-12-05", "20:00:00"), "Shipped 2 items: X, Y", A, A, "30.00"))];
  const p = plan(ms, [ch("c1", "2026-12-05", 10), ch("c2", "2026-12-05", 20)]);
  assert.equal(p.links.length, 0);
  assert.match(p.open[0].note, /More than one set of Amazon charges adds up to \$30\.00; pick the one that paid for it\./);
}

// 7c. Two named orders of the same total in one box, two charges of that amount: either way round is the same answer.
{
  const ms = [P(orderMail("o1", day("2026-12-06"), "Ordered 1 item: X", [[[A, "12.00"]]])), P(orderMail("o2", day("2026-12-06"), "Ordered 1 item: Y", [[[B, "12.00"]]])),
    P(shipMail("s", day("2026-12-06", "20:00:00"), "Shipped 2 items: X, Y", A, B, "24.00"))];
  const p = plan(ms, [ch("c1", "2026-12-06", 12), ch("c2", "2026-12-06", 12)]);
  assert.deepEqual(p.links.map((l) => l.orders[0]).sort(), [A, B]);
}

// 8. A gift card or points paid part: nothing adds up, so it's open with why, never matched to the smaller charge.
{
  const ms = [P(orderMail("o", day("2026-12-03"), "Ordered 1 item: X", [[[A, "50.00"]]])), P(shipMail("s", day("2026-12-03", "20:00:00"), "Shipped 1 item: X", A, A, "50.00"))];
  const p = plan(ms, [ch("c1", "2026-12-03", 35)]);
  assert.equal(p.links.length, 0);
  assert.match(p.open[0].note, /gift card, points/);
  assert.deepEqual(p.open[0].options, ["c1"]);
}

// 9. Affirm paid: the order was placed the day Affirm approved an Amazon plan, so no card charge is looked for and no
//    "missing" is said. The Affirm payments themselves are never Amazon charges (see isAmazonCharge).
{
  const ms = [P(orderMail("o", day("2026-11-20", "04:00:26"), "Ordered 2 items: X", [[[A, "18.98"]], [[B, "51.58"]]])),
    P(shipMail("s1", day("2026-11-20", "18:26:08"), "Shipped 1 item: X", A, A, "18.98")), P(shipMail("s2", day("2026-11-22"), "Shipped 2 items: Y", B, B, "36.54"))];
  const p = plan(ms, [ch("aff", "2026-12-20", 24.6, "AFFIRM INC")], { affirmDays: new Set(["2026-11-20"]) });
  assert.deepEqual([p.links.length, p.open.length, p.affirm], [0, 0, 2]);
  // Without the Affirm plan, the same boxes are open: missing, not guessed.
  assert.equal(plan(ms, []).open.length, 2);
}

// 10. A box too new for the bank: says "yet".
{
  const p = planAmazon([P(shipMail("s", day("2026-12-28"), "Shipped 1 item: X", A, A, "12.00"))], [], { today: "2026-12-30" });
  assert.match(p.open[0].note, /No Amazon charge adds up to \$12\.00 yet; the bank may not have it\./);
}

// 11. Refunds: money back of the same amount within ten days; an Affirm refund has none to find; a late one is open.
{
  const r = P(refundMail("r", day("2026-12-10"), D, "50.58"));
  let p = plan([r], [ch("back", "2026-12-12", -50.58, "AMAZON.COM"), ch("other", "2026-12-12", -50.58, "SAMPLE STORE")]);
  assert.deepEqual(p.links.map((l) => [l.charge, l.refund]), [["back", true]]);
  assert.match(p.links[0].note, /^Amazon refund on order 111-0000004-0000004\./);
  p = plan([P(refundMail("r", day("2026-12-10"), D, "50.58", "Installment"))], []);
  assert.deepEqual([p.links.length, p.open.length], [0, 0]);
  p = plan([r], []);
  assert.match(p.open[0].note, /No money back of \$50\.58 has reached your accounts\./);
  assert.equal(planAmazon([r], [], { today: "2026-12-12" }).open.length, 0, "a refund only two days old isn't missing yet");
}

// 12. Charges already linked elsewhere, and boxes settled by hand, are left alone; nothing is ever used twice.
{
  const ms = [P(shipMail("s", day("2026-12-11"), "Shipped 1 item: X", A, A, "18.01")), P(shipMail("s2", day("2026-12-11"), "Shipped 1 item: Y", B, B, "18.01"))];
  let p = plan(ms, [ch("c1", "2026-12-11", 18.01)], { taken: new Set(["c1"]) });
  assert.equal(p.links.length, 0);
  p = plan(ms, [ch("c1", "2026-12-11", 18.01)], { done: new Set(["s"]) });
  assert.deepEqual(p.links.map((l) => l.mail), ["s2"]);
  p = plan(ms, [ch("c1", "2026-12-11", 18.01)]);
  assert.equal(p.links.length, 1, "one charge, two boxes of that amount: one link");
  assert.equal(new Set(p.links.map((l) => l.charge)).size, p.links.length);
}

// 13. Dates: a charge more than a day before the box, or more than five after, isn't it.
{
  const ms = [P(shipMail("s", day("2026-12-11"), "Shipped 1 item: X", A, A, "18.01"))];
  assert.equal(plan(ms, [ch("early", "2026-12-09", 18.01)]).links.length, 0);
  assert.equal(plan(ms, [ch("late", "2026-12-17", 18.01)]).links.length, 0);
  assert.equal(plan(ms, [ch("ok", "2026-12-16", 18.01)]).links.length, 1);
}

// 14. A refund credit is never taken as a charge for a box, and a charge never as a refund.
{
  const ms = [P(shipMail("s", day("2026-12-11"), "Shipped 1 item: X", A, A, "18.01"))];
  assert.equal(plan(ms, [ch("credit", "2026-12-11", -18.01)]).links.length, 0);
}

console.log("amazon: ok");
