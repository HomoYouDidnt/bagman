// Run: node src/lib/affirm.test.ts
// Every email here is made up: shaped like Affirm's real formats (Dec 2026), with invented merchants, IDs and amounts.
import assert from "node:assert/strict";
import { flatten, foldPlans, htmlText, isoDate, linkPlans, parseAffirm, signedByAffirm, type Mail } from "./affirm.ts";

const SIGNED = "mx.google.com; dkim=pass header.i=@affirm.com header.s=s1 header.b=abc; spf=pass smtp.mailfrom=affirm.com";
const mail = (m: Partial<Mail> & { subject: string; text: string }): Mail => ({ id: m.id ?? "m1", from: m.from ?? "Affirm <affirm-cards@affirm.com>", date: m.date ?? "Tue, 01 Dec 2026 15:00:00 +0000", auth: m.auth ?? SIGNED, ...m });

// Dates and helpers.
assert.equal(isoDate("Jan 7, 2027"), "2027-01-07");
assert.equal(isoDate("Sept 30, 2026"), "2026-09-30");
assert.equal(isoDate("Foo 7, 2027"), null);
assert.equal(isoDate("Jan 40, 2027"), null);
assert.equal(flatten("Refund details | Plan balance | $10.00\n\n## *ABCD-1234*"), "Refund details Plan balance $10.00 ABCD-1234");
assert.equal(htmlText("<p>Hi&nbsp;there</p><style>x{}</style><b>$5.00</b>").replace(/\s+/g, " ").trim(), "Hi there $5.00");

// Only mail Gmail says Affirm signed. A look-alike domain, a failed signature, or no check at all: not read.
assert.equal(signedByAffirm(SIGNED), true);
assert.equal(signedByAffirm("mx.google.com; dkim=pass header.d=e.affirm.com"), true);
assert.equal(signedByAffirm("evil.example; dkim=pass header.i=@affirm.com"), false); // not Gmail's own check
assert.equal(signedByAffirm("mx.google.com; dkim=pass header.i=@notaffirm.com"), false);
assert.equal(signedByAffirm("mx.google.com; dkim=pass header.i=@affirm.com.evil.net"), false);
assert.equal(signedByAffirm("mx.google.com; dkim=fail header.i=@affirm.com"), false);
assert.equal(signedByAffirm(undefined), false);
const details = {
  subject: "Your loan details",
  text: `Your plan's confirmed! Lamp Works processed and confirmed your order.
affirm.com/account/QX7P-2LMA
$300.00 Loan amount  $324.00 Total of payments  $24.00 Finance charge
Your payment schedule
Jan 10, 2027 $54.00
Principal: $47.00
Interest: $7.00
Feb 10, 2027 $54.00
Mar 10, 2027 $54.00
Apr 10, 2027 $54.00
May 10, 2027 $54.00
Jun 10, 2027 $54.00
Loan ID: QX7P-2LMA`,
};
assert.equal(parseAffirm(mail({ ...details, auth: "dkim=fail" })), null);
assert.equal(parseAffirm(mail({ ...details, from: "Affirm <affirm-cards@affirm.co>" })), null);

// The newer "loan details" email.
const plan = parseAffirm(mail({ ...details, id: "a1", date: "Thu, 10 Dec 2026 12:00:00 +0000" }))!;
assert.equal(plan.kind, "plan");
assert.equal(plan.loan_id, "QX7P-2LMA");
assert.equal(plan.merchant, "Lamp Works");
assert.equal(plan.amount, 300);
assert.equal(plan.data.total, 324);
assert.equal(plan.data.finance_charge, 24);
assert.equal(plan.data.schedule!.length, 6);
assert.deepEqual(plan.data.schedule![0], { date: "2027-01-10", amount: 54 });
assert.equal(plan.event_date, "2026-12-10");

// The older "loan confirmation" email, with a greeting before the merchant and a different schedule heading.
const old = parseAffirm(mail({ id: "a2", subject: "Your loan confirmation", text: `Hi Sam, Corner Books has processed your order, and we've confirmed the Affirm loan.
Your Loan Breakdown $90.00 Loan amount $90.00 Total of payments $0.00 Finance charge
Your Payment Schedule
Dec 27, 2026 $30.00
Principal: $30.00 Interest: $0.00
Jan 27, 2027 $30.00
Feb 27, 2027 $30.00
Loan ID: ZZ11-AB22` }))!;
assert.equal(old.kind, "plan");
assert.equal(old.merchant, "Corner Books");
assert.equal(old.data.total, 90);
assert.deepEqual(old.data.schedule!.map((s) => s.date), ["2026-12-27", "2027-01-27", "2027-02-27"]);

// A third format (seen Dec 2025): the name after a dash, with a dot in it, and "your loan has been confirmed".
const dash = parseAffirm(mail({ id: "a3", subject: "Your loan confirmation", text: `Your loan confirmation
Sam \u2013 Kettle.co has processed your order, and your loan has been confirmed!
$120.00 Loan amount $126.00 Total of payments $6.00 Finance charge
Your Payment Schedule
Jan 12, 2027 $42.00
Feb 12, 2027 $42.00
Mar 12, 2027 $42.00
Loan ID: KT11-0003` }))!;
assert.equal(dash.kind, "plan");
assert.equal(dash.merchant, "Kettle.co");
assert.equal(dash.data.total, 126);
// The newer format's opening line isn't taken as part of the name; a sentence-ending dot isn't either.
assert.equal(parseAffirm(mail({ id: "a4", subject: "Your loan details", text: "Your plan's confirmed! Shop A processed and confirmed your order. $10.00 Loan amount Loan ID: AAAA-0004" }))!.merchant, "Shop A");
assert.equal(parseAffirm(mail({ id: "a5", subject: "Your loan confirmation", text: "Thanks. Shop B has processed your order, and we've confirmed the Affirm loan. $10.00 Loan amount Loan ID: AAAA-0005" }))!.merchant, "Shop B");
// A refund sent back to the card (not applied to a plan) carries no balance: not read as a plan refund.
assert.equal(parseAffirm(mail({ id: "r2", subject: "Your Shop B refund is headed to you", text: "Refund $9.00 Sent to your payment method. Your Plan ID is *AAAA-0005*." }))!.kind, "other");

// A payment, with the next one named.
const pay = parseAffirm(mail({ id: "p1", from: "Affirm <affirm-billing@affirm.com>", subject: "You paid $54.00 on your Lamp Works plan", text: `Thanks for your payment.
Payment amount $54.00 Payment date Jan 10, 2027 Payment method Bank Account *0000
affirm.com/account/QX7P-2LMA
Your next payment of $54.00 is due on Feb 10, 2027
Loan ID: QX7P-2LMA` }))!;
assert.equal(pay.kind, "payment");
assert.equal(pay.amount, 54);
assert.equal(pay.event_date, "2027-01-10");
assert.equal(pay.merchant, "Lamp Works");
assert.equal(pay.data.next_due, "2027-02-10");
assert.equal(pay.data.next_amount, 54);

// A refund (HTML-only mail: pipes, hashes and stars left in the text).
const refund = parseAffirm(mail({ id: "r1", from: "Affirm <affirm-confirmation@affirm.com>", subject: "Your Corner Books refund is here", date: "Mon, 04 Jan 2027 10:00:00 +0000", text: `## Refund details | Plan balance | $60.00 | Refund applied | -$20.00 | Remaining balance | $40.00 |
Your Plan ID is *ZZ11-AB22*` }))!;
assert.equal(refund.kind, "refund");
assert.equal(refund.loan_id, "ZZ11-AB22");
assert.equal(refund.amount, 20);
assert.equal(refund.data.remaining, 40);
assert.equal(refund.merchant, "Corner Books");

// A payoff, an AutoPay notice, and mail that isn't about a plan.
const payoff = parseAffirm(mail({ id: "f1", subject: "Awesome, you're all done!", text: "Your last payment at Corner Books Final payment amount $10.00 Payment date Feb 27, 2027 Loan ID: ZZ11-AB22" }))!;
assert.equal(payoff.kind, "payoff");
assert.equal(payoff.amount, 10);
assert.equal(payoff.event_date, "2027-02-27");
const auto = parseAffirm(mail({ id: "u1", subject: "Your AutoPay is set for Feb 10", text: "You'll pay $54.00 on Feb 10, 2027 Your upcoming AutoPay details for Lamp Works Payment amount $54.00 Payment date Feb 10, 2027 affirm.com/account/QX7P-2LMA Loan ID: QX7P-2LMA" }))!;
assert.equal(auto.kind, "autopay");
assert.equal(auto.event_date, "2027-02-10");
assert.equal(auto.merchant, "Lamp Works");
assert.equal(parseAffirm(mail({ id: "o1", subject: "We're processing your payment", text: "Loan ID: QX7P-2LMA" }))!.kind, "other");
assert.equal(parseAffirm(mail({ id: "o2", subject: "Shop the holiday sale", from: "Affirm <email@e.affirm.com>", text: "Deals!" }))!.kind, "other");
// A loan email with no loan amount isn't trusted as a plan.
assert.equal(parseAffirm(mail({ id: "o3", subject: "Your loan details", text: "Your plan's confirmed! X processed and confirmed your order. Loan ID: AAAA-BBBB" }))!.kind, "other");

// Folding: a plan with one payment; a plan refunded then paid off; a plan seen only through a payment (older than the search).
const stray = parseAffirm(mail({ id: "s1", from: "Affirm <affirm-billing@affirm.com>", subject: "You paid $12.00 on your Tea Shop plan", text: "Payment amount $12.00 Payment date Dec 1, 2026 Loan ID: TTTT-0001" }))!;
const before = foldPlans([plan, old], "2026-12-13");
assert.equal(before.length, 2);
const lamp0 = before.find((p) => p.loan_id === "QX7P-2LMA")!;
assert.equal(lamp0.remaining, 324);
assert.equal(lamp0.next_due, "2027-01-10");
assert.equal(lamp0.per_payment, 54);
assert.equal(lamp0.status, "open");

const plans = foldPlans([pay, refund, payoff, plan, old, stray, auto], "2027-01-15");
const lamp = plans.find((p) => p.loan_id === "QX7P-2LMA")!;
assert.equal(lamp.paid, 54);
assert.equal(lamp.remaining, 270);
assert.equal(lamp.next_due, "2027-02-10");
assert.equal(lamp.next_amount, 54);
const books = plans.find((p) => p.loan_id === "ZZ11-AB22")!;
assert.equal(books.status, "paid");
assert.equal(books.remaining, 0);
assert.equal(books.next_due, null);
const tea = plans.find((p) => p.loan_id === "TTTT-0001")!;
assert.equal(tea.status, "unknown");
assert.equal(tea.remaining, null);
assert.equal(tea.paid, 12);
// Refund then a payment, not yet paid off: the refund's balance less the later payment.
const afterRefund = foldPlans([old, refund, parseAffirm(mail({ id: "p9", from: "Affirm <affirm-billing@affirm.com>", subject: "You paid $15.00 on your Corner Books plan", text: "Payment amount $15.00 Payment date Jan 27, 2027 Loan ID: ZZ11-AB22" }))!], "2027-01-28")[0];
assert.equal(afterRefund.remaining, 25);

// Linking: an existing Affirm loan with the same monthly payment is used; others get a new loan; paid and unknown plans make none.
const loans = [
  { id: "acc-1", name: "Affirm: Amazon", debt_payment: 54, pay_amount: null, pay_match: "affirm", affirm_loan_id: null },
  { id: "acc-2", name: "Car loan", debt_payment: 30, pay_amount: null, pay_match: "auto pay", affirm_loan_id: null },
];
const second = { ...before.find((p) => p.loan_id === "QX7P-2LMA")!, loan_id: "SECO-ND01", merchant: "Lamp Works" };
assert.deepEqual(linkPlans([lamp0, second, books, tea, before.find((p) => p.loan_id === "ZZ11-AB22")!], loans), [
  { kind: "link", loan_id: "QX7P-2LMA", account_id: "acc-1" },
  { kind: "create", loan_id: "SECO-ND01", name: "Affirm: Lamp Works" },
  { kind: "create", loan_id: "ZZ11-AB22", name: "Affirm: Corner Books" }, // the open copy from Dec 13; the car loan never matches
]);
// Already linked: kept, even once paid off.
assert.deepEqual(linkPlans([books], [{ ...loans[1], id: "acc-9", affirm_loan_id: "ZZ11-AB22" }]), [{ kind: "link", loan_id: "ZZ11-AB22", account_id: "acc-9" }]);
// 0.4.5: a refund email sent at 9 PM in New York (already the next day in UTC) and a payment the next day. The
// refund's balance was before that payment, so the payment comes off it: $400 - $100 = $300.
{
  const plan = { message_id: "g1", kind: "plan", loan_id: "CCCC-DDDD", merchant: "Bike Hut", amount: 600, event_date: "2026-11-01", data: { total: 600, schedule: [{ date: "2026-12-01", amount: 100 }] } } as const;
  const rf = parseAffirm(mail({ id: "g2", from: "Affirm <affirm-confirmation@affirm.com>", subject: "Your Bike Hut refund is here", date: "Tue, 15 Dec 2026 02:00:00 +0000", text: "## Refund details | Plan balance | $500.00 | Refund applied | -$100.00 | Remaining balance | $400.00 | Loan ID: CCCC-DDDD" }), "America/New_York")!;
  assert.equal(rf.event_date, "2026-12-14", "the refund's day is the user's day");
  const py = parseAffirm(mail({ id: "g3", from: "Affirm <affirm-billing@affirm.com>", subject: "You paid $100.00 on your Bike Hut plan", date: "Tue, 15 Dec 2026 14:00:00 +0000", text: "Payment amount $100.00 Payment date Dec 15, 2026 Loan ID: CCCC-DDDD" }), "America/New_York")!;
  assert.equal(foldPlans([plan, rf, py], "2026-12-16")[0].remaining, 300);
  // Same day both ways: the payment email before the refund email is already in the refund's balance; after it, it isn't.
  const sameBefore = { ...py, event_date: "2026-12-14", data: { ...py.data, at: "2026-12-14T15:00:00.000Z" } };
  const sameAfter = { ...py, event_date: "2026-12-14", data: { ...py.data, at: "2026-12-15T03:00:00.000Z" } };
  assert.equal(foldPlans([plan, rf, sameBefore], "2026-12-16")[0].remaining, 400);
  assert.equal(foldPlans([plan, rf, sameAfter], "2026-12-16")[0].remaining, 300);
}
console.log("affirm ok");
