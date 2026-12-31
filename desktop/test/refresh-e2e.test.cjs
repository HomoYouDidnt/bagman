// Sync now asks the bank (Plaid's /transactions/refresh) through the real stack: own Postgres, PostgREST, gateway and
// Bagman's built server, with a fake Plaid on this computer (fixtures/fake-plaid-preload.cjs sends the server's Plaid
// calls to it). The press goes through api/plaid/refresh, the real sync and the real database. Everything is made up.
// Needs the PostgREST binary in BAGMAN_TEST_POSTGREST (a folder) and desktop/app-server built; skipped otherwise.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const { mkdtempSync, rmSync, chmodSync, existsSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { randomBytes } = require("node:crypto");
const { startServices, GATEWAY_PORT } = require("../lib/services.cjs");
const { holdGateway } = require("./fixtures/gateway-lock.cjs");
const { findPostgrest } = require("../lib/postgrest.cjs");

const appDir = join(__dirname, "..", "app-server");
const binDir = process.env.BAGMAN_TEST_POSTGREST;
const ready = existsSync(join(appDir, "server.js")) && !!binDir && !!findPostgrest([binDir]);
const TOKEN = "access-sandbox-fake-refresh-e2e";
const BANK = "Sample Fake Bank";

// The fake Plaid. A refresh makes the bank "answer" answerMs later: last_successful_update moves and the waiting rows
// become visible to /transactions/sync. refuse: the refresh fails with that error code.
const plaid = { calls: [], rows: [], waiting: [], ok: "2026-12-01T00:00:00Z", answerMs: 3000, refuse: null, streams: null };
const txn = (n, amount, name) => ({
  transaction_id: `fake-e2e-${n}`, account_id: "fake-acct-1", amount, name, merchant_name: name, logo_url: null, pending: false,
  pending_transaction_id: null, date: new Date().toISOString().slice(0, 10), authorized_date: null, personal_finance_category: null, iso_currency_code: "USD",
});
const fail = (res, code, type = "INVALID_REQUEST") => (res.writeHead(400, { "content-type": "application/json" }), res.end(JSON.stringify({ error_type: type, error_code: code, error_message: code, display_message: null, request_id: "fake" })));
const fakePlaid = http.createServer((req, res) => {
  let body = "";
  req.on("data", (d) => (body += d));
  req.on("end", () => {
    const b = JSON.parse(body || "{}");
    plaid.calls.push(req.url);
    const send = (x) => (res.writeHead(200, { "content-type": "application/json" }), res.end(JSON.stringify({ ...x, request_id: "fake" })));
    if (b.access_token !== TOKEN) return fail(res, "INVALID_ACCESS_TOKEN");
    if (req.url === "/accounts/get") return send({ accounts: [{ account_id: "fake-acct-1", name: "Sample fake checking", official_name: null, mask: "0001", type: "depository", subtype: "checking", balances: { current: 1200, available: 1200, limit: null, iso_currency_code: "USD" } }] });
    if (req.url === "/item/get") return send({ item: { item_id: "fake-item", institution_id: "ins_fake", products: ["transactions"], billed_products: ["transactions"], consent_expiration_time: null }, status: { transactions: { last_successful_update: plaid.ok, last_failed_update: null } } });
    if (req.url === "/transactions/refresh") {
      if (plaid.refuse) return fail(res, plaid.refuse);
      const rows = plaid.waiting.splice(0);
      setTimeout(() => { plaid.rows.push(...rows); plaid.ok = new Date().toISOString(); }, plaid.answerMs);
      return send({});
    }
    if (req.url === "/transactions/sync") {
      const from = Number(String(b.cursor ?? "c0").slice(1)) || 0;
      const added = plaid.rows.slice(from, from + (b.count ?? 500));
      return send({ added, modified: [], removed: [], accounts: [], next_cursor: `c${from + added.length}`, has_more: from + added.length < plaid.rows.length, transactions_update_status: "HISTORICAL_UPDATE_COMPLETE" });
    }
    if (req.url === "/transactions/recurring/get" && plaid.streams) return send({ outflow_streams: plaid.streams, inflow_streams: [], updated_datetime: plaid.ok });
    return fail(res, "PRODUCT_NOT_READY", "ITEM_ERROR"); // recurring and the rest: not ready, which sync.ts expects
  });
});
const refreshes = () => plaid.calls.filter((u) => u === "/transactions/refresh").length;

let dir, svc, jar, userId, itemId, release;
const logs = [];
const q = (sql, args) => svc.pool.query(sql, args);
before(async () => {
  if (!ready) return;
  await new Promise((r) => fakePlaid.listen(0, "127.0.0.1", r));
  Object.assign(process.env, {
    NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --require ${join(__dirname, "fixtures", "fake-plaid-preload.cjs")}`.trim(),
    BAGMAN_TEST_FAKE_PLAID: String(fakePlaid.address().port),
    PLAID_ENV: "sandbox", PLAID_CLIENT_ID: "000000000000000000000000", PLAID_SECRET: "000000000000000000000000000000",
  });
  dir = mkdtempSync(join(tmpdir(), "bagman-refresh-"));
  chmodSync(dir, 0o777);
  const secrets = { jwtSecret: randomBytes(48).toString("base64url"), dbPassword: randomBytes(24).toString("base64url"), authenticatorPassword: randomBytes(24).toString("base64url"), vaultKey: randomBytes(32).toString("base64url") };
  const gatewayPort = GATEWAY_PORT; // the built app has it baked in (NEXT_PUBLIC_SUPABASE_URL)
  release = await holdGateway(); // e2e-postgrest.test.cjs wants the same port
  svc = await startServices({ dataDir: dir, appDir, binDirs: [binDir], settings: { mode: "embedded" }, secrets, gatewayPort, log: (m) => logs.push(m) });
  const made = await fetch(`http://127.0.0.1:${gatewayPort}/auth/v1/admin/users`, {
    method: "POST",
    headers: { apikey: svc.serviceKey, authorization: `Bearer ${svc.serviceKey}`, "content-type": "application/json" },
    body: JSON.stringify({ email: "me@bagman.test", email_confirm: true, user_metadata: { profile: { country: "US", currency: "USD", onboarding: "done" } } }),
  });
  assert.equal(made.status, 200, await made.clone().text());
  userId = (await made.json()).id;
  const signin = await fetch(`${svc.siteUrl}/auth/desktop?k=${svc.desktopKey}&next=/`, { redirect: "manual" });
  assert.equal(signin.status, 303);
  assert.equal(signin.headers.get("location"), "/", logs.slice(-20).join("\n"));
  jar = signin.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  itemId = (await q("insert into public.plaid_items (user_id, plaid_item_id, access_token, institution_name, provider, cursor) values ($1, 'fake-item', $2, $3, 'plaid', 'c0') returning id", [userId, TOKEN, BANK])).rows[0].id;
});
after(async () => {
  await svc?.stop();
  release?.();
  fakePlaid.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

const post = (path, body) => fetch(`${svc.siteUrl}${path}`, { method: "POST", headers: { cookie: jar, origin: svc.siteUrl, "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
// What the button does: start, then read the run until it's done.
async function press() {
  const r = await post("/api/plaid/refresh");
  assert.equal(r.status, 200, await r.clone().text());
  let job = await r.json();
  for (const end = Date.now() + 120_000; !job.done; ) {
    assert.ok(Date.now() < end, "Sync now never finished");
    await new Promise((x) => setTimeout(x, 500));
    job = await (await fetch(`${svc.siteUrl}/api/plaid/refresh?id=${job.id}`, { headers: { cookie: jar } })).json();
  }
  return job;
}
const rowCount = async () => (await q("select count(*)::int n from public.transactions where user_id = $1 and plaid_transaction_id like 'fake-e2e-%'", [userId])).rows[0].n;
const forget = () => q("update public.plaid_items set refresh_asked_at = null, refresh_blocked = null, refresh_blocked_at = null, refresh_blocked_keys = null where id = $1", [itemId]);

test("Sync now asks the bank, waits for its answer without a webhook, and brings in the new rows", { skip: !ready }, async () => {
  plaid.rows.push(txn(1, 12.5, "SAMPLE BAKERY")); // what Plaid already had
  assert.equal((await post("/api/plaid/sync")).status, 200);
  const why = async () => `${JSON.stringify(plaid.calls)} ${JSON.stringify((await q("select status, error from public.plaid_items where id = $1", [itemId])).rows)}\n${logs.slice(-15).join("\n")}`;
  assert.equal(await rowCount(), 1, await why());
  assert.equal(refreshes(), 0, "the plain sync (opening the app, linking) never asks");

  plaid.waiting.push(txn(2, 40, "SAMPLE HARDWARE"), txn(3, 9.99, "SAMPLE STREAMING"));
  const t0 = Date.now();
  const job = await press();
  assert.equal(refreshes(), 1);
  assert.ok(Date.now() - t0 >= plaid.answerMs, "it waited for the bank");
  assert.ok(Date.now() - t0 < 30_000, "and stopped once the bank answered, well before the ceiling");
  assert.deepEqual(job.report.lines, [`Asked ${BANK}; 2 new.`]);
  assert.equal(job.report.headline, "2 new");
  assert.equal(await rowCount(), 3, "the bank's new rows are in the database");
  const { rows: [it] } = await q("select refresh_asked_at, cursor from public.plaid_items where id = $1", [itemId]);
  assert.ok(it.refresh_asked_at && Date.now() - Date.parse(it.refresh_asked_at) < 60_000);
  assert.equal(it.cursor, "c3");
});

test("a second press inside 15 minutes syncs without asking, and says when it asked", { skip: !ready }, async () => {
  const before = refreshes();
  const job = await press();
  assert.equal(refreshes(), before);
  assert.match(job.report.lines[0], new RegExp(`^Asked ${BANK} (just now|1 minute ago); nothing new yet\\.$`));
});

test("two presses at once start one run and one ask", { skip: !ready }, async () => {
  await forget();
  const before = refreshes();
  const [a, b] = await Promise.all([post("/api/plaid/refresh"), post("/api/plaid/refresh")]).then((rs) => Promise.all(rs.map((r) => r.json())));
  assert.equal(a.id, b.id);
  assert.ok(a.joined || b.joined);
  const t0 = Date.now();
  let job = a;
  while (!job.done) {
    await new Promise((x) => setTimeout(x, 500));
    job = await (await fetch(`${svc.siteUrl}/api/plaid/refresh?id=${a.id}`, { headers: { cookie: jar } })).json();
  }
  assert.equal(refreshes(), before + 1);
  // The bank answered with nothing: last_successful_update moved, so it says so without waiting out the ceiling.
  assert.deepEqual(job.report.lines, [`Asked ${BANK}; nothing new yet.`]);
  assert.ok(Date.now() - t0 < 30_000, `${Date.now() - t0} ms`);
});

test("the background tick syncs but never asks; the tray's own Sync banks now does", { skip: !ready }, async () => {
  await forget();
  const before = refreshes();
  plaid.rows.push(txn(4, 5, "SAMPLE CAFE"));
  const tick = (body) => fetch(`${svc.siteUrl}/api/desktop/tick`, { method: "POST", headers: { "x-bagman-desktop-key": svc.desktopKey, "content-type": "application/json" }, body: JSON.stringify(body) });
  const r = await tick({ sync: true });
  assert.equal(r.status, 200, await r.clone().text());
  assert.equal((await r.json()).synced.added, 1, "it synced what Plaid had");
  assert.equal(refreshes(), before, "the timed tick didn't ask the bank");
  const tray = await tick({ sync: true, refresh: true });
  assert.equal(tray.status, 200);
  assert.equal(refreshes(), before + 1, "a person pressing Sync in the tray asks");
});

test("the setting off: Sync now gets what Plaid has and asks nothing", { skip: !ready }, async () => {
  await forget();
  await q("update auth.users set raw_user_meta_data = raw_user_meta_data || '{\"askBanks\": false}'::jsonb where id = $1", [userId]);
  const before = refreshes();
  const job = await press();
  assert.equal(refreshes(), before);
  assert.deepEqual(job.report.lines, []);
  await q("update auth.users set raw_user_meta_data = raw_user_meta_data - 'askBanks' where id = $1", [userId]);
});

test("keys without the add-on: said plainly, remembered, and not asked again on the next press", { skip: !ready }, async () => {
  await forget();
  plaid.refuse = "INVALID_PRODUCT";
  const before = refreshes();
  const job = await press();
  assert.equal(refreshes(), before + 1);
  assert.deepEqual(job.report.lines, ["Your Plaid keys don't include on-demand refresh; Sync now gets what Plaid already has."]);
  assert.equal((await q("select refresh_blocked from public.plaid_items where id = $1", [itemId])).rows[0].refresh_blocked, "keys");
  const again = await press();
  assert.equal(refreshes(), before + 1, "remembered: no second ask");
  assert.deepEqual(again.report.lines, job.report.lines);
  plaid.refuse = null;
});

// 0.5.4: a bill the bank found but couldn't schedule ("UNKNOWN": monthly in fact, on a different day each month, once
// paid twice in a month) is read from its own charges on a sync, so it reaches the calendar instead of everyday spending.
test("a sync reads a schedule the bank couldn't give from the stream's own charges; the bank's own schedule wins when it has one", { skip: !ready }, async () => {
  const day = (back) => new Date(Date.now() - back * 864e5).toISOString().slice(0, 10);
  const at = (n, back, amount) => ({ ...txn(n, amount, "SAMPLE INSURANCE"), date: day(back) });
  // Every month for the last four, two in one of them, days wandering; amounts once part-paid.
  const charges = [at(101, 120, 95.5), at(102, 95, 466.35), at(103, 80, 471.35), at(104, 58, 471.35), at(105, 31, 466.35), at(106, 2, 471.35)];
  plaid.rows.push(...charges);
  const stream = (frequency, ids) => ({ stream_id: "fake-stream-ins", account_id: "fake-acct-1", merchant_name: "SAMPLE INSURANCE", description: "SAMPLE INSURANCE",
    frequency, average_amount: { amount: 323.66 }, last_amount: { amount: 471.35 }, first_date: day(120), last_date: day(2), predicted_next_date: null,
    is_active: true, status: "MATURE", transaction_ids: ids, personal_finance_category: null });
  plaid.streams = [stream("UNKNOWN", charges.map((c) => c.transaction_id))];
  try {
    assert.equal((await post("/api/plaid/sync")).status, 200);
    const row = async () => (await q(`select frequency, seen_frequency, seen_amount::float, public.home_frequency(r) f, public.home_average(r)::float a, public.home_guessed(r) g,
      public.home_next(r) >= current_date as ahead from public.recurring r where plaid_stream_id = 'fake-stream-ins'`)).rows[0];
    const r = await row();
    assert.equal(r?.frequency, "UNKNOWN", JSON.stringify(r) + logs.slice(-10).join("\n"));
    assert.deepEqual({ ...r, frequency: undefined }, { frequency: undefined, seen_frequency: "MONTHLY", seen_amount: 471.35, f: "MONTHLY", a: 471.35, g: true, ahead: true });
    // The bank names a schedule later: its own wins and Bagman's reading is cleared.
    plaid.streams = [{ ...stream("MONTHLY", charges.map((c) => c.transaction_id)), predicted_next_date: day(-20) }];
    assert.equal((await post("/api/plaid/sync")).status, 200);
    assert.deepEqual(await row(), { frequency: "MONTHLY", seen_frequency: null, seen_amount: null, f: "MONTHLY", a: 323.66, g: false, ahead: true });
  } finally {
    plaid.streams = null;
  }
});
