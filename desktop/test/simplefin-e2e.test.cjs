// SimpleFIN through the real stack (own Postgres, PostgREST, gateway, Bagman's built server) against a stand-in of the
// SimpleFIN protocol on this computer: a pasted setup token is claimed once, its access URL is sealed and never logged,
// the first sync is the test, the Bridge's limits hold, pending rows give way to posted ones, and an account already
// here from statement files counts once. Nothing reaches the real SimpleFIN; everything is made up.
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
const PASSWORD = "sfin-pass-" + randomBytes(6).toString("hex");

// The stand-in: claims work once; /accounts answers with whatever sf.accounts holds, or sf.status.
const day = (back) => new Date(Date.now() - back * 864e5).toISOString().slice(0, 10);
const sec = (back) => Math.floor(Date.parse(`${day(back)}T15:00:00Z`) / 1000);
const sf = { claimed: new Set(), asks: 0, status: 200, accounts: [], lastQuery: null };
const server = http.createServer((req, res) => {
  const port = server.address().port;
  const url = new URL(req.url, `http://127.0.0.1:${port}`);
  if (req.method === "POST" && url.pathname.startsWith("/simplefin/claim/")) {
    const t = url.pathname.split("/").pop();
    if (sf.claimed.has(t)) return res.writeHead(403).end("Forbidden");
    sf.claimed.add(t);
    return res.writeHead(200).end(`http://user-${t}:${PASSWORD}@127.0.0.1:${port}/simplefin`);
  }
  if (req.method === "GET" && url.pathname === "/simplefin/accounts") {
    sf.asks++;
    sf.lastQuery = url.searchParams;
    const [, b64] = String(req.headers.authorization ?? "").split(" ");
    if (!Buffer.from(b64 ?? "", "base64").toString().endsWith(`:${PASSWORD}`)) return res.writeHead(403).end("Forbidden");
    if (sf.status !== 200) return res.writeHead(sf.status).end("no");
    return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ errlist: [], connections: [{ conn_id: "C1", name: "Sample Example Bank" }], accounts: sf.accounts }));
  }
  res.writeHead(404).end();
});
const token = (t) => Buffer.from(`http://127.0.0.1:${server.address().port}/simplefin/claim/${t}`).toString("base64");

let dir, svc, jar, userId, release;
// A fresh sign-in: the session carries the profile, so a change made straight in the database shows after one.
const signIn = async () => { const r = await fetch(`${svc.siteUrl}/auth/desktop?k=${svc.desktopKey}&next=/`, { redirect: "manual" }); jar = r.headers.getSetCookie().map((c) => c.split(";")[0]).join("; "); };
const logs = [];
const q = (sql, args) => svc.pool.query(sql, args);
before(async () => {
  if (!ready) return;
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  dir = mkdtempSync(join(tmpdir(), "bagman-sfin-"));
  chmodSync(dir, 0o777);
  const secrets = { jwtSecret: randomBytes(48).toString("base64url"), dbPassword: randomBytes(24).toString("base64url"), authenticatorPassword: randomBytes(24).toString("base64url"), vaultKey: randomBytes(32).toString("base64url") };
  release = await holdGateway();
  svc = await startServices({ dataDir: dir, appDir, binDirs: [binDir], settings: { mode: "embedded" }, secrets, gatewayPort: GATEWAY_PORT, log: (m) => logs.push(m) });
  const made = await fetch(`http://127.0.0.1:${GATEWAY_PORT}/auth/v1/admin/users`, {
    method: "POST",
    headers: { apikey: svc.serviceKey, authorization: `Bearer ${svc.serviceKey}`, "content-type": "application/json" },
    body: JSON.stringify({ email: "new@bagman.test", email_confirm: true, user_metadata: { profile: { country: "US", currency: "USD", onboarding: "start" } } }),
  });
  assert.equal(made.status, 200, await made.clone().text());
  userId = (await made.json()).id;
  const signin = await fetch(`${svc.siteUrl}/auth/desktop?k=${svc.desktopKey}&next=/`, { redirect: "manual" });
  jar = signin.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
});
after(async () => {
  await svc?.stop();
  release?.();
  server.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

const post = (path, body) => fetch(`${svc.siteUrl}${path}`, { method: "POST", headers: { cookie: jar, origin: svc.siteUrl, "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
const connect = async (t) => { const r = await post("/api/bank/simplefin", { token: t }); return { status: r.status, body: await r.json() }; };
const item = async () => (await q("select id, access_token, status, error, cardinality(feed_calls) calls from public.plaid_items where user_id = $1 and provider = 'simplefin'", [userId])).rows;

test("a new person lands in the setup, whose first question is how bank data comes in; someone who finished never does", { skip: !ready }, async () => {
  const open = (path) => fetch(`${svc.siteUrl}${path}`, { headers: { cookie: jar }, redirect: "manual" });
  const home = await open("/");
  assert.match(String(home.headers.get("location")), /\/welcome/, "a new person is sent to the setup");
  assert.match(await (await open("/welcome")).text(), /bring in your bank data[^]*SimpleFIN[^]*Recommended/);
  await q("update auth.users set raw_user_meta_data = jsonb_set(raw_user_meta_data, '{profile,onboarding}', '\"done\"') where id = $1", [userId]);
  await signIn();
  const back = await open("/welcome");
  assert.ok([302, 303, 307].includes(back.status), "finished: /welcome goes home");
  assert.equal((await open("/")).status, 200, "and home opens as it does today");
  // An install from before 0.5.5 has no onboarding value at all: also finished.
  await q("update auth.users set raw_user_meta_data = raw_user_meta_data #- '{profile,onboarding}' where id = $1", [userId]);
  await signIn();
  assert.equal((await open("/")).status, 200, "an older install opens straight to home");
});

test("wrong pastes get plain words, and nothing is saved", { skip: !ready }, async () => {
  assert.match((await connect("")).body.error, /Paste the setup token/);
  assert.match((await connect("https://beta-bridge.simplefin.org/")).body.error, /web address, not a setup token/);
  assert.match((await connect("hello there")).body.error, /doesn't look like a SimpleFIN setup token/);
  assert.equal((await item()).length, 0);
  assert.equal(sf.asks, 0);
});

test("a token connects once: the first sync is the test, the access URL is sealed, a second paste of it is refused", { skip: !ready }, async () => {
  sf.accounts = [
    { id: "A1", name: "Everyday Checking ...1234", conn_id: "C1", currency: "USD", balance: "900.00", transactions: [
      { id: "t1", posted: sec(20), amount: "-40.00", description: "SAMPLE GROCER" },
      { id: "t2", posted: sec(10), amount: "1500.00", description: "SAMPLE PAYROLL" },
      { id: "t3", posted: 0, transacted_at: sec(1), amount: "-12.50", description: "SAMPLE CAFE", pending: true },
    ] },
    { id: "A2", name: "Sample Visa (9876)", conn_id: "C1", currency: "USD", balance: "-75.00", transactions: [{ id: "t1", posted: sec(5), amount: "-75.00", description: "SAMPLE DINER" }] },
  ];
  const r = await connect(token("tok-1"));
  assert.equal(r.status, 200, JSON.stringify(r.body) + logs.slice(-10).join("\n"));
  assert.deepEqual({ accounts: r.body.accounts, banks: r.body.banks, added: r.body.added, waited: r.body.waited }, { accounts: 2, banks: ["Sample Example Bank"], added: 4, waited: false });
  const named = (await q("select institution_name from public.plaid_items where user_id = $1 and provider = 'simplefin'", [userId])).rows;
  assert.deepEqual(named.map((r) => r.institution_name), ["Sample Example Bank (SimpleFIN)"], "the connection shows by its bank, not just SimpleFIN");
  assert.equal(sf.lastQuery.get("version"), "2");
  assert.equal(sf.lastQuery.get("pending"), "1");
  const days = (Number(sf.lastQuery.get("end-date")) - Number(sf.lastQuery.get("start-date"))) / 864e2;
  assert.ok(days <= 90, `one window of 90 days at most (${days})`);
  const [it] = await item();
  assert.ok(it.access_token.startsWith("sfin1.") && !it.access_token.includes(PASSWORD), "sealed, not the URL");
  assert.equal(it.calls, 1);
  const rows = (await q("select t.amount::float, t.pending, a.type, a.mask from public.transactions t join public.accounts a on a.id = t.account_id where t.user_id = $1 order by t.date", [userId])).rows;
  assert.deepEqual(rows.map((x) => [x.amount, x.pending, x.type, x.mask]), [[40, false, "depository", "1234"], [-1500, false, "depository", "1234"], [75, false, "credit", "9876"], [12.5, true, "depository", "1234"]]);
  const again = await connect(token("tok-1"));
  assert.equal(again.status, 400);
  assert.match(again.body.error, /already used[^]*make a new one/);
  // The signed-in person can't read the sealed sign-in or the asks through the app's own key.
  const mine = await fetch(`http://127.0.0.1:${GATEWAY_PORT}/rest/v1/plaid_items?select=access_token`, { headers: { cookie: jar } });
  assert.notEqual(mine.status, 200);
});

test("the Bridge's limits: no second ask within the hour, however often Sync is pressed", { skip: !ready }, async () => {
  const before = sf.asks;
  for (let i = 0; i < 3; i++) assert.equal((await post("/api/plaid/sync")).status, 200);
  assert.equal(sf.asks, before, "asked once in the last hour already");
  // 20 asks in the last day, the latest 90 minutes ago: the hour has passed, the day's count hasn't.
  await q("update public.plaid_items set feed_calls = array(select now() - make_interval(mins => g * 30) from generate_series(3, 22) g) where user_id = $1 and provider = 'simplefin'", [userId]);
  assert.equal((await post("/api/plaid/sync")).status, 200);
  assert.equal(sf.asks, before, "20 in a day is the most");
  await q("update public.plaid_items set feed_calls = array(select now() - make_interval(mins => g * 30) from generate_series(3, 21) g) where user_id = $1 and provider = 'simplefin'", [userId]);
  assert.equal((await post("/api/plaid/sync")).status, 200);
  assert.equal(sf.asks, before + 1, "19: one more goes");
});

test("a pending row gives way to the posted one; SimpleFIN turning the connection off is said plainly and keeps the data", { skip: !ready }, async () => {
  await q("update public.plaid_items set feed_calls = '{}' where user_id = $1", [userId]);
  sf.accounts[0].transactions[2] = { id: "t3-posted", posted: sec(0), amount: "-12.50", description: "SAMPLE CAFE" };
  assert.equal((await post("/api/plaid/sync")).status, 200);
  const cafe = (await q("select pending, plaid_transaction_id from public.transactions where user_id = $1 and name = 'SAMPLE CAFE'", [userId])).rows;
  assert.deepEqual(cafe, [{ pending: false, plaid_transaction_id: "simplefin:A1:t3-posted" }], "one row, the posted one");
  await q("update public.plaid_items set feed_calls = '{}' where user_id = $1", [userId]);
  sf.status = 403;
  await post("/api/plaid/sync");
  const [it] = await item();
  assert.equal(it.status, "SFIN_403");
  assert.match(it.error, /turned this connection off[^]*new setup token/);
  assert.equal((await q("select count(*)::int n from public.transactions where user_id = $1", [userId])).rows[0].n, 4, "what came before stays");
  sf.status = 200;
});

test("an account here first from statement files, then from SimpleFIN, counts once", { skip: !ready }, async () => {
  await q("update public.plaid_items set feed_calls = '{}' where user_id = $1", [userId]);
  const acct = (await q("insert into public.accounts (user_id, name, type, subtype, manual, included, current_balance, plaid_account_id) values ($1, 'Savings 4321', 'depository', 'savings', true, true, 300, 'manual:sfin-e2e') returning id", [userId])).rows[0].id;
  for (const [back, amount, name] of [[60, -100, "SAMPLE DEPOSIT"], [40, 25, "SAMPLE FEE"], [3, 10, "SAMPLE TRANSFER"]])
    await q("insert into public.transactions (user_id, account_id, plaid_transaction_id, date, amount, name, pending, manual) values ($1, $2, $3, $4, $5, $6, false, true)", [userId, acct, `stmt:${name}`, day(back), amount, name]);
  sf.accounts.push({ id: "A3", name: "Savings ...4321", conn_id: "C1", currency: "USD", balance: "300.00", transactions: [{ id: "s1", posted: sec(3), amount: "-10.00", description: "SAMPLE TRANSFER" }, { id: "s2", posted: sec(1), amount: "5.00", description: "SAMPLE INTEREST" }] });
  const r = await connect(token("tok-2"));
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.handover.done.length, 1, JSON.stringify(r.body.handover));
  // Counted rows for that savings account, whichever account row holds them: the statement's two older rows moved over,
  // the 3-days-ago transfer once (SimpleFIN's), the interest once.
  const counted = (await q("select t.name, t.amount::float from public.transactions t where t.user_id = $1 and public.tracked(t) and t.name in ('SAMPLE DEPOSIT', 'SAMPLE FEE', 'SAMPLE TRANSFER', 'SAMPLE INTEREST') order by t.date", [userId])).rows;
  assert.deepEqual(counted.map((x) => [x.name, x.amount]), [["SAMPLE DEPOSIT", -100], ["SAMPLE FEE", 25], ["SAMPLE TRANSFER", 10], ["SAMPLE INTEREST", -5]]);
  const balances = (await q("select count(*)::int n from public.accounts where user_id = $1 and included and (name ilike '%4321%' or mask = '4321')", [userId])).rows[0].n;
  assert.equal(balances, 1, "one balance counts");
});

test("the token, the access URL and its password never reach a log", { skip: !ready }, () => {
  const all = logs.join("\n");
  assert.ok(!all.includes(PASSWORD), "no password");
  assert.ok(!/claim\/tok-/.test(all), "no claim address");
  assert.ok(!all.includes(token("tok-1")), "no token");
});
