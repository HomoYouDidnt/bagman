// Runs the receipt finder (syncReceipts in src/lib/receipt-sync.ts) against a running Bagman database and a made-up
// Gmail, for the end-to-end test. Reads SUPABASE_URL, SERVICE_KEY, BAGMAN_VAULT_KEY, BAGMAN_DATA_DIR, USER_ID; seals a
// made-up sign-in first when SEAL=1. Prints the result and the Gmail calls made, as JSON.
import { createJiti } from "jiti";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

const root = fileURLToPath(new URL("../../..", import.meta.url));
process.env.NEXT_PUBLIC_SUPABASE_URL = process.env.SUPABASE_URL;
process.env.SUPABASE_SERVICE_ROLE_KEY = process.env.SERVICE_KEY;
const jiti = createJiti(import.meta.url, { alias: { "@/": join(root, "src") + "/", "server-only": join(root, "desktop/test/fixtures/stubs/server-only.js") } });
const gmail = await jiti.import(join(root, "src/lib/gmail.ts"));
gmail.gmailPace.unitsPerMinute = 1e12;
const { syncReceipts } = await jiti.import(join(root, "src/lib/receipt-sync.ts"));
const { createAdminClient } = await jiti.import(join(root, "src/utils/supabase/admin.ts"));

const uid = process.env.USER_ID;
if (process.env.SEAL === "1") {
  const box = gmail.seal({ client_id: "123456789-abcdefgh.apps.googleusercontent.com", client_secret: "GOCSPX-made_up", refresh_token: "1//made-up" }, process.env.BAGMAN_VAULT_KEY);
  const { error } = await createAdminClient().from("gmail_link").upsert({ user_id: uid, box, email: "someone@example.com", connected_at: new Date().toISOString(), receipts_on: true });
  if (error) throw error;
}

const b64 = (s) => Buffer.from(s).toString("base64url");
const h = (from, subject, date) => [{ name: "From", value: from }, { name: "Subject", value: subject }, { name: "Date", value: date }];
const PDF = "%PDF-1.4 made-up invoice";
const MAIL = {
  rcpt0001: { payload: { mimeType: "multipart/mixed", headers: h('"Kettle & Pine" <orders@kettlepine.example>', "Thanks for your order #KP-55120", "Mon, 7 Dec 2026 09:15:00 -0500"), parts: [
    { mimeType: "text/html", body: { data: b64(`<p>Order KP-55120</p><img src="https://pixel.example/o.gif"><a href="https://track.example/x">View</a><table><tr><td>Subtotal</td><td>$31.00</td></tr><tr><td>Order total</td><td>$33.10</td></tr></table>`) } },
    { mimeType: "application/pdf", filename: "Invoice KP-55120.pdf", body: { attachmentId: "ATT_made_up_0001", size: PDF.length } },
  ] } },
  ship0002: { payload: { mimeType: "text/plain", headers: h('"Kettle & Pine" <orders@kettlepine.example>', "Your order has shipped", "Tue, 8 Dec 2026 09:15:00 -0500"), body: { data: b64("Order total $33.10") } } },
  conf0003: { payload: { mimeType: "text/plain", headers: h('"Kettle & Pine" <orders@kettlepine.example>', "Order confirmation", "Tue, 8 Dec 2026 10:00:00 -0500"), body: { data: b64("Order total: $33.10") } } },
  news0004: { payload: { mimeType: "text/plain", headers: h('"Kettle & Pine" <news@kettlepine.example>', "Your receipt of our newsletter", "Tue, 8 Dec 2026 10:00:00 -0500"), body: { data: b64("No totals here.") } } },
};
// Amazon's own mail (made up, shaped like the real thing): the order and its box. Read by the Amazon side alone.
const AMAZON = {
  amzo0005: { payload: { mimeType: "text/plain", headers: h('"Amazon.com" <auto-confirm@amazon.com>', "Ordered 1 item: Sample Lamp", "Wed, 9 Dec 2026 14:00:00 +0000"), body: { data: b64("Sample, thanks for your order!\nOrder #\n\u202b111-0000009-0000009\nView or edit order\nhttps://www.amazon.com/your-orders/order-details?orderID=111-0000009-0000009\nGrand Total:\n42.5 USD") } } },
  amzs0006: { payload: { mimeType: "text/plain", headers: h('"Amazon.com" <shipment-tracking@amazon.com>', "Shipped 1 item: Sample Lamp", "Thu, 10 Dec 2026 02:00:00 +0000"), body: { data: b64("Sample, your package was shipped!\nOrder #\n\u202b111-0000009-0000009\nTrack package\nhttps://www.amazon.com/progress-tracker/package?orderId=111-0000009-0000009&shipmentId=X\nTotal\n42.499999999999996 USD") } } },
};
const calls = [];
const fake = async (url, init) => {
  const u = new URL(url);
  calls.push(u.pathname + (u.searchParams.get("q") ? "?q" : ""));
  if (u.host === "oauth2.googleapis.com") return Response.json({ access_token: "made-up-access", expires_in: 3600 });
  if (init?.headers?.authorization !== "Bearer made-up-access") return new Response("{}", { status: 401 });
  // The Amazon read asks for Amazon's three senders; the receipt finder's own query leaves them out.
  if (u.pathname.endsWith("/messages")) return Response.json({ messages: Object.keys((u.searchParams.get("q") ?? "").startsWith("from:(auto-confirm@amazon.com") ? AMAZON : MAIL).map((id) => ({ id })) });
  const att = /\/messages\/(\w+)\/attachments\/(\w+)$/.exec(u.pathname);
  if (att) return Response.json({ data: b64(PDF), size: PDF.length });
  const id = /\/messages\/(\w+)$/.exec(u.pathname)?.[1];
  if (id && (MAIL[id] ?? AMAZON[id])) return Response.json({ id, ...(MAIL[id] ?? AMAZON[id]) });
  return new Response("{}", { status: 404 });
};
console.log(JSON.stringify({ result: await syncReceipts(uid, fake), calls }));
