// The whole embedded desktop stack with the real PostgREST: own Postgres, PostgREST, sign-in service, gateway and
// Bagman's built server, started the way the app starts them. Then Bagman is used like a person would: signed in
// by the app, data written through the gateway under row security, and the main pages opened.
// Needs the PostgREST binary in BAGMAN_TEST_POSTGREST (a folder) and desktop/app-server built; skipped otherwise.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { mkdtempSync, rmSync, chmodSync, existsSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { randomBytes, randomUUID } = require("node:crypto");
const { startServices, GATEWAY_PORT, PLACEHOLDER_KEY } = require("../lib/services.cjs");
const { findPostgrest } = require("../lib/postgrest.cjs");
const { holdGateway } = require("./fixtures/gateway-lock.cjs");

const appDir = join(__dirname, "..", "app-server");
const binDir = process.env.BAGMAN_TEST_POSTGREST;
const ready = existsSync(join(appDir, "server.js")) && !!binDir && !!findPostgrest([binDir]);
const GW = `http://127.0.0.1:${GATEWAY_PORT}`;
let dir, svc, jar, token, userId, vaultKey, release;
const logs = [];

const rest = (path, { key = PLACEHOLDER_KEY, bearer, ...init } = {}) =>
  fetch(`${GW}/rest/v1${path}`, { ...init, headers: { apikey: key, ...(bearer ? { authorization: `Bearer ${bearer}` } : {}), "content-type": "application/json", origin: svc.siteUrl, ...(init.headers ?? {}) } });

// @supabase/ssr keeps the session in one or more cookies: "base64-" + base64url(JSON), split into .0, .1, … when long.
function sessionFrom(cookies) {
  const parts = cookies.map((c) => c.split(";")[0]).filter((c) => c.startsWith("sb-127-auth-token"));
  const one = parts.find((c) => c.startsWith("sb-127-auth-token="));
  const raw = one ? one.slice(one.indexOf("=") + 1) : parts.sort().map((c) => c.slice(c.indexOf("=") + 1)).join("");
  const s = decodeURIComponent(raw);
  return JSON.parse(s.startsWith("base64-") ? Buffer.from(s.slice(7), "base64url").toString("utf8") : s);
}

before(async () => {
  if (!ready) return;
  dir = mkdtempSync(join(tmpdir(), "bagman-e2e-"));
  chmodSync(dir, 0o777);
  const secrets = { jwtSecret: randomBytes(48).toString("base64url"), dbPassword: randomBytes(24).toString("base64url"), authenticatorPassword: randomBytes(24).toString("base64url"), vaultKey: randomBytes(32).toString("base64url") };
  vaultKey = secrets.vaultKey;
  release = await holdGateway(); // refresh-e2e.test.cjs runs the stack on the same port
  svc = await startServices({ dataDir: dir, appDir, binDirs: [binDir], settings: { mode: "embedded" }, secrets, log: (m) => logs.push(m) });
  // A person who has finished Bagman's first-run questions, so the pages open instead of the welcome steps.
  const made = await fetch(`${GW}/auth/v1/admin/users`, {
    method: "POST",
    headers: { apikey: svc.serviceKey, authorization: `Bearer ${svc.serviceKey}`, "content-type": "application/json" },
    body: JSON.stringify({ email: "me@bagman.local", email_confirm: true, user_metadata: { profile: { country: "US", currency: "USD", onboarding: "done" } } }),
  });
  assert.equal(made.status, 200, await made.clone().text());
  userId = (await made.json()).id;
});
after(async () => {
  await svc?.stop();
  release?.();
  if (dir) rmSync(dir, { recursive: true, force: true });
});


// The pages and the tray count "today" in the person's time zone (America/New York when none is set, as here),
// not UTC; between 7 PM and midnight Eastern those differ, and a charge dated by UTC would land tomorrow.
const appToday = () => new Date().toLocaleDateString("en-CA", { timeZone: "America/New_York" });

test("PostgREST is up behind the gateway and every migration is in", { skip: !ready }, async () => {
  const n = (await svc.pool.query("select count(*)::int n from public.schema_migrations")).rows[0].n;
  assert.equal(n, require("node:fs").readdirSync(join(appDir, "supabase", "migrations")).filter((f) => f.endsWith(".sql")).length);
  // As on Supabase after Bagman's 0002_tighten_grants: a visitor with only the public key is refused outright.
  const anon = await rest("/accounts?select=id");
  assert.equal(anon.status, 401, await anon.clone().text());
  assert.equal((await anon.json()).code, "42501");
});

test("the app signs its person in, and the session works against PostgREST", { skip: !ready }, async () => {
  const r = await fetch(`${svc.siteUrl}/auth/desktop?k=${svc.desktopKey}&next=/`, { redirect: "manual" });
  assert.equal(r.status, 303, logs.slice(-30).join("\n"));
  const cookies = r.headers.getSetCookie();
  jar = cookies.map((c) => c.split(";")[0]).join("; ");
  const s = sessionFrom(cookies);
  token = s.access_token;
  assert.equal(s.user.id, userId);
  const me = await fetch(`${GW}/auth/v1/user`, { headers: { apikey: PLACEHOLDER_KEY, authorization: `Bearer ${token}` } });
  assert.equal((await me.json()).user_metadata.profile.country, "US");
});

test("writes go through under row security: own manual account and spending", { skip: !ready }, async () => {
  const acct = await rest("/accounts?select=id,user_id", { method: "POST", bearer: token, headers: { prefer: "return=representation" }, body: JSON.stringify({ name: "Test checking", type: "depository", subtype: "checking", current_balance: 2500, manual: true }) });
  assert.equal(acct.status, 201, await acct.clone().text());
  const [{ id: accountId, user_id }] = await acct.json();
  assert.equal(user_id, userId);
  const today = appToday();
  const tx = await rest("/transactions", { method: "POST", bearer: token, body: JSON.stringify([
    { account_id: accountId, date: today, amount: 42.5, name: "Groceries", manual: true },
    { account_id: accountId, date: today, amount: -1000, name: "Paycheck", manual: true },
  ]) });
  assert.equal(tx.status, 201, await tx.clone().text());
  // A card carrying $300.25 from before plus a $40 charge today: "left this month" takes off the $40 put on it this
  // month, not the carried balance (and a savings account doesn't count).
  for (const a of [{ name: "Test card", type: "credit", subtype: "credit card", current_balance: 300.25 }, { name: "Test savings", type: "depository", subtype: "savings", current_balance: 9000 }]) {
    const r = await rest("/accounts?select=id", { method: "POST", bearer: token, headers: { prefer: "return=representation" }, body: JSON.stringify({ ...a, manual: true }) });
    assert.equal(r.status, 201, await r.clone().text());
    if (a.type !== "credit") continue;
    const [{ id }] = await r.json();
    const c = await rest("/transactions", { method: "POST", bearer: token, body: JSON.stringify([{ account_id: id, date: today, amount: 40, name: "Card lunch", manual: true }]) });
    assert.equal(c.status, 201, await c.clone().text());
  }
  const mine = await rest("/transactions?select=name,amount&order=name", { bearer: token });
  assert.deepEqual((await mine.json()).map((t) => t.name), ["Card lunch", "Groceries", "Paycheck"]);
  // Plaid rows stay the bank's: a person can't add one by hand.
  const fake = await rest("/accounts", { method: "POST", bearer: token, body: JSON.stringify({ name: "Fake", type: "depository", manual: false }) });
  assert.ok(fake.status >= 400, `expected a refusal, got ${fake.status}`);
});

test("Subscriptions is a category a person can pick for a charge", { skip: !ready }, async () => {
  const cats = await rest("/categories?select=id,label,kind&key=eq.SUBSCRIPTION&user_id=is.null", { bearer: token });
  const [sub] = await cats.json();
  assert.deepEqual({ label: sub?.label, kind: sub?.kind }, { label: "Subscriptions", kind: "spend" });
  const [{ id }] = await (await rest("/transactions?select=id&name=eq.Groceries", { bearer: token })).json();
  const set = await rest(`/transactions?id=eq.${id}`, { method: "PATCH", bearer: token, body: JSON.stringify({ category_id: sub.id }) });
  assert.ok(set.status < 300, await set.clone().text());
  const [t] = await (await rest(`/transactions?select=category:categories(key)&id=eq.${id}`, { bearer: token })).json();
  assert.equal(t.category.key, "SUBSCRIPTION");
});

test("someone else signed in to the same database sees none of it", { skip: !ready }, async () => {
  const other = await fetch(`${GW}/auth/v1/admin/generate_link`, {
    method: "POST",
    headers: { apikey: svc.serviceKey, authorization: `Bearer ${svc.serviceKey}`, "content-type": "application/json" },
    body: JSON.stringify({ type: "magiclink", email: "someone@else.local" }),
  });
  const { hashed_token, id: otherId } = await other.json();
  const v = await fetch(`${GW}/auth/v1/verify`, { method: "POST", headers: { apikey: PLACEHOLDER_KEY, "content-type": "application/json" }, body: JSON.stringify({ type: "magiclink", token_hash: hashed_token }) });
  const theirs = (await v.json()).access_token;
  assert.ok(theirs);
  for (const t of ["accounts", "transactions"]) {
    const r = await rest(`/${t}?select=id`, { bearer: theirs });
    assert.deepEqual(await r.json(), [], t);
  }
  // The desktop app is for one person; take the visitor out again so the app still knows whose money it is.
  const del = await fetch(`${GW}/auth/v1/admin/users/${otherId}`, { method: "DELETE", headers: { apikey: svc.serviceKey, authorization: `Bearer ${svc.serviceKey}` } });
  assert.equal(del.status, 200);
});

test("Bagman's pages open signed in, with the money on them", { skip: !ready }, async () => {
  for (const path of ["/", "/calendar", "/debt", "/transactions", "/accounts", "/recurring", "/budgets", "/settings", "/funds", "/more", "/plan", "/spending", "/receipts"]) {
    const r = await fetch(`${svc.siteUrl}${path}`, { headers: { cookie: jar }, redirect: "manual" });
    const body = await r.text();
    assert.equal(r.status, 200, `${path}: ${r.status} ${r.headers.get("location") ?? ""}\n${logs.slice(-20).join("\n")}`);
    assert.doesNotMatch(body, /Application error|Something went wrong/i, path);
    if (path === "/accounts") assert.match(body, /Test checking/, "the account added through PostgREST shows");
    if (path === "/more") assert.match(body, /href="\/funds"/, "More links to Funds");
  }
  // Pages cut in 0.5.2 send an old bookmark somewhere useful instead of a 404.
  for (const [path, to] of [["/optimize", "/plan"], ["/bonuses", "/plan"], ["/cards", "/accounts"], ["/insights", "/plan"]]) {
    const r = await fetch(`${svc.siteUrl}${path}`, { headers: { cookie: jar }, redirect: "manual" });
    assert.ok([307, 308].includes(r.status), `${path}: ${r.status}`);
    assert.equal(new URL(r.headers.get("location"), svc.siteUrl).pathname, to, path);
  }
  const home = await (await fetch(`${svc.siteUrl}/`, { headers: { cookie: jar } })).text();
  assert.match(home, /left this month/i, "Home shows the left-this-month number");
  assert.match(home, /\$3,41[78]/, "checking ($2,500 less $42.50 spent plus $1,000 pay) less $40 put on the card this month");
  assert.doesNotMatch(home, /\$3,157/, "the card's carried $300.25 isn't taken off");
  assert.match(home, /Safe to spend/, "and safe to spend a day");
});

test("Settings opens on Improve Bagman when the link asks for it (where Check for updates lives)", { skip: !ready }, async () => {
  const r = await fetch(`${svc.siteUrl}/settings?group=improve`, { headers: { cookie: jar } });
  assert.equal(r.status, 200);
  const body = await r.text();
  assert.match(body, /Updates, and how to change Bagman yourself/, "the Improve Bagman page is the one open");
  assert.match(body, /Change anything/);
  const plain = await (await fetch(`${svc.siteUrl}/settings?group=nonsense`, { headers: { cookie: jar } })).text();
  assert.match(plain, /Your account, country and money profile/, "an unknown group falls back to Profile");
});

test("background sync runs against the real stack", { skip: !ready }, async () => {
  const r = await fetch(`${svc.siteUrl}/api/desktop/tick`, { method: "POST", headers: { "x-bagman-desktop-key": svc.desktopKey } });
  assert.equal(r.status, 200, await r.clone().text());
  const body = await r.json();
  assert.equal(body.left?.left, 3417.5, JSON.stringify(body));
  assert.equal(body.left.cards, 40, "the tray's number is Home's: checking less this month's card spending");
});

test("the weekly check-in says the same left this month as Home and the tray", { skip: !ready }, async () => {
  const r = await fetch(`${svc.siteUrl}/api/checkins`, { method: "POST", headers: { cookie: jar, "content-type": "application/json" }, body: JSON.stringify({ refresh: true }) });
  assert.equal(r.status, 200, await r.clone().text());
  const { facts } = await r.json();
  assert.equal(facts.leftBasis, "balance");
  assert.equal(facts.left?.left, 3417.5, JSON.stringify(facts.left));
  assert.equal(facts.left.cards, 40);
});

test("planned money: typed in once, on the calendar every month, counted in left this month", { skip: !ready }, async () => {
  let today;
  const tick = async () => {
    const b = await (await fetch(`${svc.siteUrl}/api/desktop/tick`, { method: "POST", headers: { "x-bagman-desktop-key": svc.desktopKey, "content-type": "application/json" }, body: JSON.stringify({ sync: false }) })).json();
    today = b.today;
    return b.left;
  };
  const before = await tick();
  // A roommate's $250 toward the internet bill, on the last day of the month (31 falls back to it), so it's still to come
  // unless today is that day. No user_id sent: it's the signed-in person's.
  const add = await rest("/planned", { method: "POST", bearer: token, headers: { prefer: "return=representation" }, body: JSON.stringify([{ name: "Roommate, internet share", amount: 250, income: true, day: 31 }]) });
  assert.equal(add.status, 201, await add.clone().text());
  const [row] = await add.json();
  assert.equal(row.user_id, userId);
  const after = await tick();
  const lastDay = new Date(Date.UTC(Number(today.slice(0, 4)), Number(today.slice(5, 7)), 0)).getUTCDate();
  // Due on the last day: still to come before it, and still owed on it (not in yet), so it counts every day of the month.
  // (Until Dec 31, 2026 this read "before the last day" and failed on the last day of every month.)
  const still = Number(today.slice(8)) <= lastDay;
  assert.equal(after.left, Math.round((before.left + (still ? 250 : 0)) * 100) / 100, JSON.stringify({ before, after }));
  assert.equal(after.income - before.income, still ? 250 : 0);
  const cal = await (await fetch(`${svc.siteUrl}/calendar`, { headers: { cookie: jar } })).text();
  assert.match(cal, /Roommate, internet share/);
  assert.match(cal, /Planned money/);
  const next = await (await fetch(`${svc.siteUrl}/calendar?m=2031-02`, { headers: { cookie: jar } })).text();
  assert.match(next, /Roommate, internet share/, "every month, years out");
  // Paused: off the calendar and out of the number. Then removed.
  const pause = await rest(`/planned?id=eq.${row.id}`, { method: "PATCH", bearer: token, body: JSON.stringify({ active: false }) });
  assert.ok(pause.status < 300, await pause.clone().text());
  assert.equal((await tick()).left, before.left);
  // Nobody else can add one in this person's name.
  const forged = await rest("/planned", { method: "POST", bearer: token, body: JSON.stringify([{ user_id: randomUUID(), name: "x", amount: 1, income: true, day: 1 }]) });
  assert.ok(forged.status >= 400, "row security stops a planned item for another user");
  const del = await rest(`/planned?id=eq.${row.id}`, { method: "DELETE", bearer: token });
  assert.ok(del.status < 300);
});

test("Affirm mail: plans fold onto hand-added loans, new plans get one, a second run changes nothing", { skip: !ready }, async () => {
  const q = (sql, args) => svc.pool.query(sql, args);
  // A hand-added Affirm loan like the carry-over made ($54 a month), and made-up emails: that plan with one payment,
  // a second plan with no loan yet, and one paid off.
  const hand = (await q(`insert into public.accounts (user_id, name, type, manual, current_balance, owed_as_of, pay_match, debt_payment, included)
    values ($1, 'Affirm: Lamp Works', 'loan', true, 400, '2026-12-01', 'affirm', 54, true) returning id`, [userId])).rows[0].id;
  const ev = (id, kind, loan, merchant, amount, date, data = {}) =>
    q("insert into public.affirm_events (user_id, message_id, kind, loan_id, merchant, amount, event_date, data) values ($1,$2,$3,$4,$5,$6,$7,$8)", [userId, id, kind, loan, merchant, amount, date, data]);
  await ev("e1", "plan", "QX7P-2LMA", "Lamp Works", 300, "2026-12-01", { total: 324, schedule: [1, 2, 3, 4, 5, 6].map((m) => ({ date: `2027-0${m}-10`, amount: 54 })) });
  await ev("e2", "payment", "QX7P-2LMA", "Lamp Works", 54, "2027-01-10", { next_amount: 54, next_due: "2027-02-10" });
  await ev("e3", "plan", "NEWP-0001", "Tea Shop", 90, "2026-12-02", { total: 90, schedule: [{ date: "2027-01-02", amount: 30 }, { date: "2027-02-02", amount: 30 }, { date: "2027-03-02", amount: 30 }] });
  await ev("e4", "plan", "DONE-0001", "Corner Books", 60, "2026-10-01", { total: 60, schedule: [] });
  await ev("e5", "payoff", "DONE-0001", "Corner Books", 60, "2026-11-01");
  await ev("e6", "other", null, null, null, null);
  // Not execFileSync: the gateway it calls runs in this process.
  const run = async () => JSON.parse((await require("node:util").promisify(require("node:child_process").execFile)(process.execPath, ["desktop/test/fixtures/affirm-apply.mjs"], {
    cwd: join(__dirname, "..", ".."), encoding: "utf8", timeout: 60000, env: { ...process.env, SUPABASE_URL: GW, SERVICE_KEY: svc.serviceKey, USER_ID: userId, TODAY: "2027-01-15" } })).stdout);
  assert.deepEqual(await run(), { plans_open: 2, plans_paid: 1, loans_linked: 1, loans_created: 1 });
  const loans = (await q("select name, affirm_loan_id, current_balance::float8 owed, debt_payment::float8 pay, pay_day, subtype, public.balance(a)::float8 bal from public.accounts a where user_id = $1 and affirm_loan_id is not null order by name", [userId])).rows;
  assert.deepEqual(loans, [
    { name: "Affirm: Lamp Works", affirm_loan_id: "QX7P-2LMA", owed: 270, pay: 54, pay_day: 10, subtype: null, bal: 270 },
    { name: "Affirm: Tea Shop", affirm_loan_id: "NEWP-0001", owed: 90, pay: 30, pay_day: 2, subtype: "bnpl", bal: 90 },
  ]);
  assert.equal((await q("select id from public.accounts where affirm_loan_id = 'QX7P-2LMA'")).rows[0].id, hand, "the existing loan, not a copy");
  // Each loan keeps the date its next payment is due, not just the day, so nothing lands on the calendar before it.
  assert.deepEqual((await q("select affirm_loan_id id, pay_next::text next from public.accounts where user_id = $1 and affirm_loan_id is not null order by 1", [userId])).rows,
    [{ id: "NEWP-0001", next: "2027-02-02" }, { id: "QX7P-2LMA", next: "2027-02-10" }]);
  const plans = (await q("select loan_id, status, account_id is not null linked from public.affirm_plans where user_id = $1 order by loan_id", [userId])).rows;
  assert.deepEqual(plans, [{ loan_id: "DONE-0001", status: "paid", linked: false }, { loan_id: "NEWP-0001", status: "open", linked: true }, { loan_id: "QX7P-2LMA", status: "open", linked: true }]);
  assert.deepEqual(await run(), { plans_open: 2, plans_paid: 1, loans_linked: 0, loans_created: 0 }, "a second run adds nothing");
  assert.equal((await q("select count(*)::int n from public.accounts where user_id = $1 and type = 'loan'", [userId])).rows[0].n, 2);

  // The person sees their plans; the sealed sign-in never comes out, and Settings' reader answers.
  const mine = await rest("/affirm_plans?select=loan_id", { bearer: token });
  assert.equal((await mine.json()).length, 3);
  const box = await rest("/gmail_link?select=box", { bearer: token });
  assert.ok(box.status >= 400, "the sign-in table is the server's");
  const status = await (await fetch(`${svc.siteUrl}/api/gmail`, { headers: { cookie: jar } })).json();
  assert.deepEqual({ available: status.available, hasClient: status.hasClient, connected: status.connected, plans: status.plans.length }, { available: true, hasClient: false, connected: false, plans: 3 });
  const post = (body, origin = svc.siteUrl) => fetch(`${svc.siteUrl}/api/gmail`, { method: "POST", headers: { cookie: jar, origin, "content-type": "application/json" }, body: JSON.stringify(body) });
  assert.equal((await post({ action: "client", client_id: "123456789-abcdefgh.apps.googleusercontent.com", client_secret: "GOCSPX-made_up" }, "http://evil.example")).status, 403, "only from Bagman's own page");
  assert.equal((await post({ action: "client", client_id: "not-a-client", client_secret: "GOCSPX-made_up" })).status, 400);
  assert.equal((await post({ action: "client", client_id: "123456789-abcdefgh.apps.googleusercontent.com", client_secret: "GOCSPX-made_up" })).status, 200);
  const sealed = (await q("select box from public.gmail_link where user_id = $1", [userId])).rows[0].box;
  assert.ok(sealed.startsWith("v1.") && !sealed.includes("GOCSPX"), "sealed at rest");
  const connect = await (await post({ action: "connect" })).json();
  const u = new URL(connect.url);
  assert.equal(u.host, "accounts.google.com");
  assert.equal(u.searchParams.get("scope"), "https://www.googleapis.com/auth/gmail.readonly");
  assert.match(u.searchParams.get("redirect_uri"), /^http:\/\/127\.0\.0\.1:\d+\/api\/gmail\/callback$/);
  // Google's answer with a state Bagman never made: nothing happens.
  const forged = await fetch(`${svc.siteUrl}/api/gmail/callback?state=nope&code=x`);
  assert.equal(forged.status, 400);
  assert.match(await forged.text(), /Sign-in expired/);
});

test("receipts: added by hand or found in email, matched to the charge, shown only to their owner, exported for taxes", { skip: !ready }, async () => {
  const q = (sql, args) => svc.pool.query(sql, args);
  const fs = require("node:fs");
  const acct = (await q("insert into public.accounts (user_id, name, type, manual) values ($1, 'Receipt card', 'credit', true) returning id", [userId])).rows[0].id;
  const charge = async (date, amount, name) => (await q("insert into public.transactions (user_id, account_id, plaid_transaction_id, date, amount, name) values ($1, $2, $3, $4, $5, $6) returning id", [userId, acct, `rc-${name}-${date}`, date, amount, name])).rows[0].id;
  const lantern = await charge("2026-12-03", 21.2, "LANTERN HW 0042");
  const kettle = await charge("2026-12-08", 33.1, "KETTLE PINE");
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
  const upload = (fields, origin = svc.siteUrl) => {
    const f = new FormData();
    for (const [k, v] of Object.entries(fields)) f.append(k, v);
    return fetch(`${svc.siteUrl}/api/receipts/upload`, { method: "POST", headers: { cookie: jar, origin }, body: f });
  };
  const file = (bytes, name, type) => new Blob([bytes], { type });
  // From another site, a program dressed as a photo, or no file: refused.
  assert.equal((await upload({ file: file(png, "r.png", "image/png") }, "http://evil.example")).status, 403);
  const exe = await upload({ file: file(Buffer.from("MZ\x90\x00 made up"), "r.png", "image/png") });
  assert.equal(exe.status, 400);
  assert.match((await exe.json()).error, /isn't a photo or a PDF/);
  assert.equal((await upload({ merchant: "x" })).status, 400);
  // A photo with the amount and the day: saved on this computer and matched to its charge by itself.
  const up = await upload({ file: file(png, "lantern.png", "image/png"), merchant: "Lantern Hardware", amount: "$21.20", date: "2026-12-01", tax: "on" });
  assert.equal(up.status, 200, await up.clone().text());
  assert.equal((await up.json()).matched, true);
  const [r] = (await q("select id, transaction_id, matched, tax, files from public.receipts where user_id = $1 and source = 'upload'", [userId])).rows;
  assert.deepEqual({ txn: r.transaction_id, matched: r.matched, tax: r.tax }, { txn: lantern, matched: "auto", tax: true });
  const name = r.files[0].file;
  assert.match(name, /^[0-9a-f]{64}\.png$/);
  assert.ok(fs.existsSync(join(dir, "receipts", name)), "kept in the data folder");
  // The file: its owner gets it, as what it is; any other name, nothing.
  const got = await fetch(`${svc.siteUrl}/api/receipts/file/${name}`, { headers: { cookie: jar } });
  assert.equal(got.status, 200);
  assert.equal(got.headers.get("content-type"), "image/png");
  assert.equal(got.headers.get("x-content-type-options"), "nosniff");
  assert.deepEqual(Buffer.from(await got.arrayBuffer()), png);
  assert.equal((await fetch(`${svc.siteUrl}/api/receipts/file/${name}`)).status, 401, "signed out");
  assert.equal((await fetch(`${svc.siteUrl}/api/receipts/file/${"c".repeat(64)}.png`, { headers: { cookie: jar } })).status, 404);
  assert.equal((await fetch(`${svc.siteUrl}/api/receipts/file/..%2Fsecrets.bin`, { headers: { cookie: jar } })).status, 404);
  // Row security: no adding a receipt through the database's own door.
  const forged = await rest("/receipts", { method: "POST", bearer: token, body: JSON.stringify([{ source: "upload", files: [{ file: name }] }]) });
  assert.ok(forged.status >= 400, "only the server adds receipts");

  // Email: a made-up Gmail with a receipt (HTML and a PDF), its shipping note, a second email about the same order and
  // a newsletter. One receipt, the PDF kept, outside pictures and links gone, matched to its charge.
  const find = async (seal) => JSON.parse((await require("node:util").promisify(require("node:child_process").execFile)(process.execPath, ["desktop/test/fixtures/receipt-find.mjs"], {
    cwd: join(__dirname, "..", ".."), encoding: "utf8", timeout: 60000,
    env: { ...process.env, SUPABASE_URL: GW, SERVICE_KEY: svc.serviceKey, BAGMAN_VAULT_KEY: vaultKey, BAGMAN_DATA_DIR: dir, USER_ID: userId, SEAL: seal ? "1" : "" } })).stdout);
  const first = await find(true);
  // 4 store mails and Amazon's 2 (its box has no charge in this database: left open, not matched to anything).
  assert.deepEqual(first.result, { looked: 6, found: 1, same_order: 1, matched: 1, more: false, amazon: { charges: 0, open: 1, affirm: 0, more: false } }, JSON.stringify(first));
  const amz = (await q("select kind, day::text d, data from public.amazon_mail where user_id = $1 order by message_id", [userId])).rows;
  assert.deepEqual(amz.map((m) => [m.kind, m.d]), [["order", "2026-12-09"], ["ship", "2026-12-10"]]);
  assert.deepEqual(amz[1].data, { total: 4250, orders: ["111-0000009-0000009"], label: "Sample Lamp" }, "float noise rounded to the cent");
  const [e] = (await q("select merchant, amount::float8 amount, receipt_date::text d, order_ref, transaction_id, files from public.receipts where user_id = $1 and source = 'email' and message_id not like 'amz%'", [userId])).rows;
  assert.deepEqual({ m: e.merchant, a: e.amount, d: e.d, o: e.order_ref, t: e.transaction_id }, { m: "Kettle & Pine", a: 33.1, d: "2026-12-07", o: "KP-55120", t: kettle });
  assert.deepEqual(e.files.map((f) => f.mime), ["text/html", "application/pdf"]);
  const copy = fs.readFileSync(join(dir, "receipts", e.files[0].file), "utf8");
  assert.ok(copy.includes("$33.10") && !/\ssrc="https:\/\/pixel/.test(copy) && !/\shref="https:\/\/track/.test(copy), copy);
  const html = await fetch(`${svc.siteUrl}/api/receipts/file/${e.files[0].file}`, { headers: { cookie: jar } });
  assert.match(html.headers.get("content-security-policy"), /default-src 'none'.*sandbox/);
  const again = await find(false);
  assert.equal(again.result.looked, 6, "nothing read twice");
  assert.deepEqual(again.calls.filter((c) => c.includes("/messages/")), [], "no email opened a second time");

  // The page lists both; the tax export has the spreadsheet and both receipts' files.
  const page = await (await fetch(`${svc.siteUrl}/receipts`, { headers: { cookie: jar } })).text();
  assert.match(page, /Lantern Hardware/);
  assert.match(page, /Kettle &amp; Pine/);
  const zip = await fetch(`${svc.siteUrl}/api/receipts/export?from=2026-01-01&to=2026-12-31`, { headers: { cookie: jar } });
  assert.equal(zip.headers.get("content-type"), "application/zip");
  const zipped = Buffer.from(await zip.arrayBuffer());
  assert.equal(zipped.subarray(0, 2).toString(), "PK");
  for (const n of ["receipts.csv", "receipts/2026-12-01 Lantern Hardware 21.20.png", "receipts/2026-12-07 Kettle & Pine 33.10.pdf"]) assert.ok(zipped.includes(Buffer.from(n)), n);
  const taxOnly = Buffer.from(await (await fetch(`${svc.siteUrl}/api/receipts/export?tax=1`, { headers: { cookie: jar } })).arrayBuffer());
  assert.ok(taxOnly.includes(Buffer.from("Lantern")) && !taxOnly.includes(Buffer.from("Kettle")), "only the one marked for taxes");

  // Wrong charge: unmatched, and the matcher leaves it alone. Delete: the row and its file go.
  const post = (body) => fetch(`${svc.siteUrl}/api/receipts`, { method: "POST", headers: { cookie: jar, origin: svc.siteUrl, "content-type": "application/json" }, body: JSON.stringify(body) });
  assert.equal((await post({ action: "match", id: r.id, txn: null })).status, 200);
  await post({ action: "match_all" });
  assert.deepEqual((await q("select transaction_id, matched from public.receipts where id = $1", [r.id])).rows[0], { transaction_id: null, matched: "hand" });
  assert.equal((await post({ action: "delete", id: r.id })).status, 200);
  assert.equal((await q("select count(*)::int n from public.receipts where id = $1", [r.id])).rows[0].n, 0);
  assert.ok(!fs.existsSync(join(dir, "receipts", name)), "its file is gone");
});

test("repeat payments found by a sync wait on the calendar until the person adds them", { skip: !ready }, async () => {
  const q = (sql, args) => svc.pool.query(sql, args);
  const tick = async () => (await (await fetch(`${svc.siteUrl}/api/desktop/tick`, { method: "POST", headers: { "x-bagman-desktop-key": svc.desktopKey, "content-type": "application/json" }, body: JSON.stringify({ sync: false }) })).json());
  const before = await tick();
  const today = before.today;
  const lastDay = new Date(Date.UTC(Number(today.slice(0, 4)), Number(today.slice(5, 7)), 0)).getUTCDate();
  const day = Math.min(Number(today.slice(8)) + 1, lastDay);
  const next = `${today.slice(0, 8)}${String(day).padStart(2, "0")}`;
  const last = new Date(Date.parse(next) - 30 * 864e5).toISOString().slice(0, 10);
  // Inserted the way a sync does: nothing said about review or shown.
  const id = (await q(`insert into public.recurring (user_id, plaid_stream_id, merchant_name, frequency, average_amount, last_date, next_date, is_income, status)
    values ($1, 'bagman:e2e:quillstream', 'Quillstream Plus', 'MONTHLY', 13.37, $2, $3, false, 'MATURE') returning id, active`, [userId, last, next])).rows[0];
  assert.equal(id.active, false);
  assert.equal((await tick()).left.left, before.left.left, "not counted before it's added");
  const page = await (await fetch(`${svc.siteUrl}/calendar`, { headers: { cookie: jar } })).text();
  assert.match(page, /repeat payment/);
  assert.match(page, /Quillstream Plus/);
  const review = (body, origin = svc.siteUrl) => fetch(`${svc.siteUrl}/api/calendar/review`, { method: "POST", headers: { cookie: jar, origin, "content-type": "application/json" }, body: JSON.stringify(body) });
  assert.equal((await review({ add: true, items: [{ kind: "stream", id: id.id }] }, "https://evil.example")).status, 403);
  assert.equal((await review({ add: true, items: [{ kind: "stream", id: "nope" }] })).status, 400);
  const r = await review({ add: true, items: [{ kind: "stream", id: id.id }] });
  assert.deepEqual(await r.json(), { ok: true, done: 1 });
  assert.deepEqual((await q("select active, cal_review from public.recurring where id = $1", [id.id])).rows[0], { active: true, cal_review: "yes" });
  const after = await tick();
  if (next > today) assert.equal(after.left.left, Math.round((before.left.left - 13.37) * 100) / 100, "counted once added");
  // Answering again changes nothing: only waiting ones move.
  assert.deepEqual(await (await review({ add: false, items: [{ kind: "stream", id: id.id }] })).json(), { ok: true, done: 0 });
  await q("delete from public.recurring where id = $1", [id.id]);
});

test("card interest and stopped copies never show as subscriptions", { skip: !ready }, async () => {
  const q = (sql, args) => svc.pool.query(sql, args);
  const cat = async (key) => (await q("select id from public.categories where user_id is null and key = $1", [key])).rows[0].id;
  const today = appToday();
  const ago = (days) => new Date(Date.parse(today) - days * 864e5).toISOString().slice(0, 10);
  const ahead = (days) => new Date(Date.parse(today) + days * 864e5).toISOString().slice(0, 10);
  // Made-up streams, inserted the way a bank sync stores them and already shown.
  const add = async (id, name, amount, last, next, key) => (await q(`insert into public.recurring (user_id, plaid_stream_id, merchant_name, frequency, average_amount, last_date, next_date, is_income, status, active, cal_review, category_id)
    values ($1, $2, $3, 'MONTHLY', $4, $5, $6, false, 'MATURE', true, 'yes', $7) returning id`, [userId, id, name, amount, last, next, key ? await cat(key) : null])).rows[0].id;
  const ids = [
    await add("e2e-int-now", "Interest on Cash Advances", 98.76, ago(19), ahead(11), "BANK_FEES"),
    await add("e2e-int-old", "Interest on Cash Advances", 87.65, ago(230), ahead(10), "BANK_FEES"), // an old copy the bank kept
    await add("e2e-buy-int", "Interest on Purchases", 54.32, ago(19), ahead(11), null), // no label at all: the name says interest
    await add("e2e-sub", "Quillstream Plus", 12.34, ago(19), ahead(11), "ENTERTAINMENT"),
    await add("e2e-sub-old", "Quillstream Plus", 12.34, ago(300), ahead(12), "ENTERTAINMENT"), // a dead copy: not a second one
  ];
  const html = await (await fetch(`${svc.siteUrl}/recurring`, { headers: { cookie: jar } })).text();
  const between = (a, b) => { const i = html.indexOf(a); assert.ok(i >= 0, a); const j = html.indexOf(b, i + a.length); return html.slice(i, j < 0 ? undefined : j); };
  const subs = between(">Subscriptions<", ">Bills &amp; Utilities<");
  assert.match(subs, /Quillstream Plus/);
  assert.equal(subs.match(/font-medium">Quillstream Plus</g).length, 1, "the stopped copy isn't a second subscription");
  assert.doesNotMatch(subs, /Interest on/, "interest is never a subscription");
  assert.doesNotMatch(html, /2 Quillstream|Quillstream Plus subscriptions/, "no duplicate alert from a dead copy");
  const costs = between(">Interest &amp; fees<", "Per month");
  assert.match(costs, /Interest on Cash Advances/);
  assert.match(costs, /Interest on Purchases/);
  assert.equal(costs.match(/font-medium">Interest on Cash Advances</g).length, 1, "one stream, not one per old copy");
  assert.doesNotMatch(costs, />Cancel</, "interest has no Cancel button");
  assert.doesNotMatch(costs, /Bagman doesn.{1,8}t know that card/, "and no card offer");
  assert.match(costs, /href="\/debt"/);
  // The finder retires stopped bank copies so every other page drops them too.
  const r = await fetch(`${svc.siteUrl}/api/recurring/find`, { method: "POST", headers: { cookie: jar, origin: svc.siteUrl } });
  assert.equal(r.status, 200);
  const st = Object.fromEntries((await q("select plaid_stream_id, status from public.recurring where id = any($1)", [ids])).rows.map((x) => [x.plaid_stream_id, x.status]));
  assert.deepEqual(st, { "e2e-int-now": "MATURE", "e2e-int-old": "TOMBSTONED", "e2e-buy-int": "MATURE", "e2e-sub": "MATURE", "e2e-sub-old": "TOMBSTONED" });
  await q("delete from public.recurring where id = any($1)", [ids]);
});

// Bagman's actions (lib/actions): what the app's buttons do and what Ask Bagman offers, run only on the person's own
// page with their sign-in, logged with Undo. Names here are made up.
const act = (body, { cookie = jar, origin = svc.siteUrl, headers = {} } = {}) =>
  fetch(`${svc.siteUrl}/api/act`, { method: "POST", redirect: "manual", headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}), ...(origin ? { origin } : {}), ...headers }, body: JSON.stringify(body) });
const page = async (path) => (await (await fetch(`${svc.siteUrl}${path}`, { headers: { cookie: jar } })).text()).replace(/<!-- -->/g, "");
const monthOf = (d) => d.slice(0, 7);
const addMonths = (ym, n) => { const [y, m] = ym.split("-").map(Number); const d = new Date(Date.UTC(y, m - 1 + n, 1)); return d.toISOString().slice(0, 7); };
const lastDayOf = (ym) => `${ym}-${String(new Date(Date.UTC(Number(ym.slice(0, 4)), Number(ym.slice(5, 7)), 0)).getUTCDate()).padStart(2, "0")}`;
const dayByDay = (html) => html.slice(html.indexOf("Day by day"));
const leftNow = async () => (await (await fetch(`${svc.siteUrl}/api/desktop/tick`, { method: "POST", headers: { "x-bagman-desktop-key": svc.desktopKey, "content-type": "application/json" }, body: JSON.stringify({ sync: false }) })).json()).left;

test("actions only run from Bagman's own page, signed in, and a delete needs its word", { skip: !ready }, async () => {
  const body = { action: "calendar.add_once", args: { name: "Sample fee", amount: 5, date: appToday() } };
  assert.equal((await act(body, { origin: null })).status, 403, "no Origin: not from this page");
  assert.equal((await act(body, { origin: "https://evil.example" })).status, 403, "another site");
  assert.ok([401, 307].includes((await act(body, { cookie: null })).status), "not signed in: sent to sign-in or refused");
  assert.equal((await svc.pool.query("select count(*)::int n from public.cal_changes where name = 'Sample fee'")).rows[0].n, 0, "nothing saved by any refused call");
  // The AI's own token (what a Claude Code session uses for read-only tools) gets nowhere near it.
  assert.ok([403, 307].includes((await act(body, { cookie: null, headers: { authorization: `Bearer ${token}` } })).status));
  assert.equal((await act(body, { headers: { authorization: `Bearer ${token}` } })).status, 403);
  assert.equal((await act({ action: "data.clear", args: {} })).status, 400, "wiping data is only ever on its own screen");
  assert.equal((await act({ action: "bank.unlink", args: {} })).status, 400);
  assert.equal((await act({ action: "calendar.add_once", args: { ...body.args, extra: 1 } })).status, 400, "unknown fields are refused");
  const q = (sql, args) => svc.pool.query(sql, args);
  const { rows: [a] } = await q("insert into public.accounts (user_id, name, type, manual, current_balance) values ($1, 'Sample coin jar', 'depository', true, 12) returning id", [userId]);
  const no = await act({ action: "account.delete", args: { account: "Sample coin jar" }, by: "ai" });
  assert.equal(no.status, 400);
  assert.match((await no.json()).error, /Type DELETE/);
  assert.equal((await q("select count(*)::int n from public.accounts where id = $1", [a.id])).rows[0].n, 1, "nothing deleted without the word");
  const yes = await act({ action: "account.delete", args: { account: "Sample coin jar" }, by: "ai", confirm: "DELETE" });
  assert.equal(yes.status, 200, await yes.clone().text());
  assert.equal((await yes.json()).undoable, false);
  assert.equal((await q("select count(*)::int n from public.accounts where id = $1", [a.id])).rows[0].n, 0);
});

test("\"I cancelled this subscription\": off the calendar, the forecast, the totals and the active list, kept through a resync, flagged if it charges again, undone", { skip: !ready }, async () => {
  const q = (sql, args) => svc.pool.query(sql, args);
  const today = appToday();
  const month = monthOf(today);
  const due = lastDayOf(month); // still to come this month, whatever today is
  const prev = `${addMonths(month, -1)}-${due.slice(8) > "28" ? "28" : due.slice(8)}`;
  const { rows: [g] } = await q(`insert into public.recurring (user_id, plaid_stream_id, merchant_name, frequency, average_amount, last_date, next_date, is_income, status, active, cal_review)
    values ($1, 'e2e-gym', 'Ironhaus Gym', 'MONTHLY', 39.99, $2, $3, false, 'MATURE', true, 'yes') returning id`, [userId, prev, due]);
  const ids = [g.id];
  try {
    const before = await leftNow();
    assert.match(dayByDay(await page("/calendar")), /Ironhaus Gym/);
    assert.match(await page("/recurring"), /font-medium">Ironhaus Gym</);
    // What Ask Bagman's card sends once the person presses Apply.
    const r = await act({ action: "recurring.cancel", args: { stream: "ironhaus gym" }, by: "ai" });
    assert.equal(r.status, 200, await r.clone().text());
    const done = await r.json();
    assert.match(done.summary, /Marked Ironhaus Gym as cancelled/);
    assert.ok(done.undoable && done.log);
    const cal = await page("/calendar");
    assert.doesNotMatch(dayByDay(cal), /Ironhaus Gym/, "off this month's calendar");
    assert.doesNotMatch(dayByDay(await page(`/calendar?m=${addMonths(month, 1)}`)), /Ironhaus Gym/, "and next month's");
    const after = await leftNow();
    // On the month's last day the bill is due today and wasn't counted before the cancel either (seen failing on Dec 31,
    // 2026), so the drop is checked on every other day.
    if (due > today) assert.equal(Math.round((after.bills - before.bills) * 100) / 100, -39.99, "out of left this month (and the forecast, which reads the same calendar)");
    let rec = await page("/recurring");
    const cancelled = rec.slice(rec.indexOf(">Cancelled<"));
    assert.match(cancelled, /Ironhaus Gym/);
    assert.match(cancelled, /It&#x27;s back|It's back/);
    assert.doesNotMatch(rec.slice(0, rec.indexOf(">Cancelled<")), /font-medium">Ironhaus Gym</, "not in the active list");
    // A sync rewrites the bank's columns; a re-detection may start a fresh copy of the stream. Neither brings it back.
    await q("update public.recurring set average_amount = 41.5, last_date = $2, next_date = $3, status = 'MATURE' where id = $1", [g.id, prev, due]);
    const { rows: [fresh] } = await q(`insert into public.recurring (user_id, plaid_stream_id, merchant_name, frequency, average_amount, last_date, next_date, is_income, status, cal_review)
      values ($1, 'e2e-gym-2', 'Ironhaus Gym', 'MONTHLY', 39.99, $2, $3, false, 'MATURE', 'new') returning id`, [userId, prev, due]);
    ids.push(fresh.id);
    assert.equal((await fetch(`${svc.siteUrl}/api/recurring/find`, { method: "POST", headers: { cookie: jar, origin: svc.siteUrl } })).status, 200);
    const cal2 = await page("/calendar");
    assert.doesNotMatch(dayByDay(cal2), /Ironhaus Gym/, "still off after a resync and a re-detection");
    assert.doesNotMatch(cal2.slice(0, cal2.indexOf("Day by day")), /Ironhaus Gym/, "and the fresh copy isn't offered for review");
    // It charges anyway: Bagman says so instead of quietly putting it back.
    const { rows: [acct] } = await q("insert into public.accounts (user_id, name, type, manual) values ($1, 'Sample debit', 'depository', true) returning id", [userId]);
    await q("insert into public.transactions (user_id, account_id, plaid_transaction_id, date, amount, name, merchant_name) values ($1, $2, 'e2e-gym-charge', $3, 39.99, 'IRONHAUS GYM', 'Ironhaus Gym')", [userId, acct.id, today]);
    rec = await page("/recurring");
    assert.match(rec, /You said you cancelled Ironhaus Gym<\/span>, but it charged/);
    await q("delete from public.accounts where id = $1", [acct.id]);
    // Logged as Ask Bagman's, and Undo puts it back.
    const { rows: [log] } = await q("select by, action from public.action_log where id = $1", [done.log]);
    assert.deepEqual(log, { by: "ai", action: "recurring.cancel" });
    assert.match(await page("/activity"), /Marked Ironhaus Gym as cancelled/);
    const u = await fetch(`${svc.siteUrl}/api/act/undo`, { method: "POST", headers: { "content-type": "application/json", cookie: jar, origin: svc.siteUrl }, body: JSON.stringify({ id: done.log }) });
    assert.equal(u.status, 200, await u.clone().text());
    assert.deepEqual((await q("select ended_on, active from public.recurring where id = $1", [g.id])).rows[0], { ended_on: null, active: true });
    assert.match(dayByDay(await page("/calendar")), /Ironhaus Gym/, "back on the calendar");
    assert.equal((await fetch(`${svc.siteUrl}/api/act/undo`, { method: "POST", headers: { "content-type": "application/json", cookie: jar, origin: svc.siteUrl }, body: JSON.stringify({ id: done.log }) })).status, 400, "once");
  } finally {
    await q("delete from public.recurring where id = any($1)", [ids]);
  }
});

test("\"I owe someone $300, paying $50 a month\": a debt on Debt, six payments on the calendar, real payments counted", { skip: !ready }, async () => {
  const q = (sql, args) => svc.pool.query(sql, args);
  const today = appToday();
  const r = await act({ action: "debt.add_personal", args: { name: "Marlo Vance", owed: 300, payment: 50, day: 15 }, by: "ai" });
  assert.equal(r.status, 200, await r.clone().text());
  const done = await r.json();
  const { rows: [loan] } = await q("select a.id, a.manual, a.type, a.pay_match, a.pay_amount, a.pay_day, a.cal_review, public.balance(a) as owed from public.accounts a where a.user_id = $1 and a.name = 'Marlo Vance'", [userId]);
  try {
    assert.deepEqual({ ...loan, id: undefined, owed: Number(loan.owed), pay_amount: Number(loan.pay_amount) }, { id: undefined, manual: true, type: "loan", pay_match: "Marlo Vance", pay_amount: 50, pay_day: 15, cal_review: "yes", owed: 300 });
    assert.match(await page("/debt"), /Marlo Vance/);
    // Six payments of $50, then none.
    const start = monthOf(today);
    let n = 0;
    for (let i = 0; i < 9; i++) if (/Marlo Vance/.test(dayByDay(await page(`/calendar?m=${addMonths(start, i)}`)))) n++;
    assert.equal(n, 6);
    // A real payment from the bank, after today, with the name in it: counted toward the debt.
    const { rows: [bank] } = await q("insert into public.accounts (user_id, name, type, manual, plaid_account_id) values ($1, 'Sample bank checking', 'depository', false, 'e2e-bank-chk') returning id", [userId]);
    const later = new Date(Date.now() + 2 * 864e5).toISOString().slice(0, 10);
    await q("insert into public.transactions (user_id, account_id, plaid_transaction_id, date, amount, name) values ($1, $2, 'e2e-marlo-1', $3, 50, 'ZELLE TO MARLO VANCE')", [userId, bank.id, later]);
    const m = await rest("/rpc/match_loan_payments", { method: "POST", bearer: token, body: "{}" });
    assert.equal(m.status, 200, await m.clone().text());
    assert.equal(Number((await q("select public.balance(a) b from public.accounts a where id = $1", [loan.id])).rows[0].b), 250);
    let left = 0;
    for (let i = 0; i < 9; i++) if (/Marlo Vance/.test(dayByDay(await page(`/calendar?m=${addMonths(start, i)}`)))) left++;
    assert.equal(left, 5, "five to go");
    await q("delete from public.accounts where id = $1", [bank.id]);
    // Undo takes the whole debt back out.
    const u = await fetch(`${svc.siteUrl}/api/act/undo`, { method: "POST", headers: { "content-type": "application/json", cookie: jar, origin: svc.siteUrl }, body: JSON.stringify({ id: done.log }) });
    assert.equal(u.status, 200, await u.clone().text());
    assert.equal((await q("select count(*)::int n from public.accounts where id = $1", [loan.id])).rows[0].n, 0);
  } finally {
    await q("delete from public.accounts where id = $1", [loan.id]);
  }
});

test("a debt that starts later: nothing on the calendar before its first payment, then all six", { skip: !ready }, async () => {
  const q = (sql, args) => svc.pool.query(sql, args);
  const start = monthOf(appToday());
  const first = `${addMonths(start, 3)}-15`;
  const r = await act({ action: "debt.add_personal", args: { name: "Juno Park", owed: 300, payment: 50, day: 15, first }, by: "ai" });
  assert.equal(r.status, 200, await r.clone().text());
  const done = await r.json();
  const { rows: [loan] } = await q("select id, pay_next::text next from public.accounts where user_id = $1 and name = 'Juno Park'", [userId]);
  try {
    assert.equal(loan.next, first);
    const months = [];
    for (let i = 0; i < 11; i++) if (/Juno Park/.test(dayByDay(await page(`/calendar?m=${addMonths(start, i)}`)))) months.push(i);
    assert.deepEqual(months, [3, 4, 5, 6, 7, 8], "six payments, starting the month you said");
    // Moving the next payment a month later moves them all, and its day with it.
    const e = await act({ action: "loan.edit", args: { loan: "Juno Park", next: `${addMonths(start, 4)}-02` } });
    assert.equal(e.status, 200, await e.clone().text());
    assert.deepEqual((await q("select pay_day, pay_next::text next from public.accounts where id = $1", [loan.id])).rows[0], { pay_day: 2, next: `${addMonths(start, 4)}-02` });
    assert.ok(!/Juno Park/.test(dayByDay(await page(`/calendar?m=${addMonths(start, 3)}`))));
    assert.match(dayByDay(await page(`/calendar?m=${addMonths(start, 4)}`)), /Juno Park/);
    // Undo the add takes the whole debt back out.
    const u = await fetch(`${svc.siteUrl}/api/act/undo`, { method: "POST", headers: { "content-type": "application/json", cookie: jar, origin: svc.siteUrl }, body: JSON.stringify({ id: done.log }) });
    assert.equal(u.status, 200, await u.clone().text());
  } finally {
    await q("delete from public.accounts where id = $1", [loan.id]);
  }
});

test("one payment: skip, mark paid, move, a one-time item, your own amount through a resync, and names that fit two", { skip: !ready }, async () => {
  const q = (sql, args) => svc.pool.query(sql, args);
  const today = appToday();
  const month = monthOf(today);
  const due = lastDayOf(month);
  const prev = `${addMonths(month, -1)}-28`;
  const { rows: [w] } = await q(`insert into public.recurring (user_id, plaid_stream_id, merchant_name, frequency, average_amount, last_date, next_date, is_income, status, active, cal_review)
    values ($1, 'e2e-water', 'Northwind Water', 'MONTHLY', 61.25, $2, $3, false, 'MATURE', true, 'yes') returning id`, [userId, prev, due]);
  const { rows: [w2] } = await q(`insert into public.recurring (user_id, plaid_stream_id, merchant_name, frequency, average_amount, last_date, next_date, is_income, status, active, cal_review)
    values ($1, 'e2e-water-2', 'Northwind Waterworks', 'MONTHLY', 12, $2, $3, false, 'MATURE', true, 'yes') returning id`, [userId, prev, due]);
  const ids = [w.id, w2.id];
  try {
    const which = await act({ action: "recurring.edit", args: { stream: "Northwind", amount: 70 } });
    assert.equal(which.status, 400);
    assert.match((await which.json()).error, /Which repeating charge: .*Northwind Water.*Northwind Waterworks/);
    const before = await leftNow();
    // Your amount, kept when a sync rewrites the bank's.
    const e = await act({ action: "recurring.edit", args: { stream: "Northwind Water", amount: 70 } });
    assert.equal(e.status, 200, await e.clone().text());
    await q("update public.recurring set average_amount = 58 where id = $1", [w.id]);
    assert.match(dayByDay(await page("/calendar")), /Northwind Water<[\s\S]{0,3000}\$70\.00/);
    assert.equal(Math.round(((await leftNow()).bills - before.bills) * 100) / 100, 70 - 61.25);
    // Skip this month's: still shown, not counted. Undo counts it again.
    const sk = await act({ action: "payment.skip", args: { item: `s:${w.id}`, date: due } });
    assert.equal(sk.status, 200, await sk.clone().text());
    const skipLog = (await sk.json()).log;
    assert.match(await page("/calendar"), /skipped/);
    assert.equal(Math.round(((await leftNow()).bills - before.bills) * 100) / 100, -61.25);
    // Marked paid instead: one change per payment, the new one replaces the old.
    assert.equal((await act({ action: "payment.paid", args: { item: "Northwind Water", date: due } })).status, 200);
    assert.equal((await q("select op from public.cal_changes where item = $1", [`s:${w.id}`])).rows.map((x) => x.op).join(), "paid");
    const both = await act({ action: "payment.paid", args: { item: "Northwind", date: due } });
    assert.equal(both.status, 400);
    assert.match((await both.json()).error, /Which one/);
    // Moved into next month instead.
    const to = `${addMonths(month, 1)}-03`;
    assert.equal((await act({ action: "payment.move", args: { item: `s:${w.id}`, date: due, to } })).status, 200);
    assert.doesNotMatch(dayByDay(await page("/calendar")).split("Northwind Waterworks").join(""), /Northwind Water/);
    assert.match(dayByDay(await page(`/calendar?m=${addMonths(month, 1)}`)), /Northwind Water[\s\S]{0,200}moved from/);
    assert.equal((await act({ action: "payment.reset", args: { item: `s:${w.id}`, date: due } })).status, 200);
    assert.equal((await q("select count(*)::int n from public.cal_changes where item = $1", [`s:${w.id}`])).rows[0].n, 0);
    // An undo that no longer fits (its change was replaced since) says so instead of half-applying.
    const stale = await fetch(`${svc.siteUrl}/api/act/undo`, { method: "POST", headers: { "content-type": "application/json", cookie: jar, origin: svc.siteUrl }, body: JSON.stringify({ id: skipLog }) });
    assert.ok([200, 409].includes(stale.status));
    await q("delete from public.cal_changes where user_id = $1 and item = $2", [userId, `s:${w.id}`]);
    // A one-time item.
    const once = await act({ action: "calendar.add_once", args: { name: "Car registration", amount: 95, date: due, income: false } });
    assert.equal(once.status, 200, await once.clone().text());
    assert.match(dayByDay(await page("/calendar")), /Car registration[\s\S]{0,200}One-time/);
    assert.equal((await act({ action: "payment.hide", args: { item: "Car registration", date: due } })).status, 200);
    assert.doesNotMatch(dayByDay(await page("/calendar")), /Car registration/);
    // Someone else's change can't be made or seen.
    const forged = await rest("/cal_changes", { method: "POST", bearer: token, body: JSON.stringify([{ user_id: randomUUID(), item: "once", op: "add", to_date: due, name: "x", amount: 1 }]) });
    assert.ok(forged.status >= 400);
    const fake = await rest("/action_log", { method: "POST", bearer: token, body: JSON.stringify([{ user_id: randomUUID(), action: "x", by: "you", summary: "x" }]) });
    assert.ok(fake.status >= 400);
  } finally {
    await q("delete from public.recurring where id = any($1)", [ids]);
    await q("delete from public.cal_changes where user_id = $1", [userId]);
  }
});

test("a schedule you set counts in every total: Recurring's per month, Home, the AI's list, and it moves on once its day passes", { skip: !ready }, async () => {
  const q = (sql, args) => svc.pool.query(sql, args);
  const today = appToday();
  const month = monthOf(today);
  const perMonth = async () => Number(/Per month<\/div><div class="figure mt-2">\$([\d,]+(?:\.\d+)?)/.exec(await page("/recurring"))[1].replace(/,/g, ""));
  const { rows: [r] } = await q(`insert into public.recurring (user_id, plaid_stream_id, merchant_name, frequency, average_amount, last_date, next_date, is_income, status, active, cal_review)
    values ($1, 'e2e-laundry', 'Pine Street Laundry', 'MONTHLY', 30, $2, $3, false, 'MATURE', true, 'yes') returning id`, [userId, `${addMonths(month, -1)}-20`, lastDayOf(addMonths(month, 1))]);
  try {
    const before = await perMonth();
    const soon = new Date(Date.now() + 864e5).toLocaleDateString("en-CA", { timeZone: "America/New_York" });
    const e = await act({ action: "recurring.edit", args: { stream: "Pine Street Laundry", frequency: "WEEKLY", next: soon } });
    assert.equal(e.status, 200, await e.clone().text());
    // Recurring's Per month: $30 a month became $30 a week (52/12 a month). The page rounds to whole dollars.
    assert.ok(Math.abs((await perMonth()) - before - (30 * 52 / 12 - 30)) <= 1, "Per month counts your weekly schedule");
    const rec = await page("/recurring");
    assert.match(rec, /Pine Street Laundry[\s\S]{0,1500}Weekly/);
    // The calendar puts it on your weekly schedule even though the bank last saw it a month ago.
    const weeks = (dayByDay(await page(`/calendar?m=${monthOf(soon)}`)).match(/>Pine Street Laundry</g) ?? []).length;
    assert.ok(weeks >= 2, `weekly on the calendar (${weeks} found)`);
    // Home's coming-up list goes by your next date, not the bank's (which is next month).
    assert.match(await page("/"), /Pine Street Laundry/);
    // What every page and the AI's tools read through PostgREST, with your sign-in.
    const res = await rest(`/recurring?id=eq.${r.id}&select=frequency:home_frequency,next_date:home_next,average_amount:home_average,category:home_category(key)`, { bearer: token });
    assert.equal(res.status, 200, await res.clone().text());
    const [row] = await res.json();
    assert.equal(row.frequency, "WEEKLY");
    assert.equal(row.next_date, soon);
    // Your category wins too.
    const { rows: [cat] } = await q("select id, key from public.categories where user_id is null and key is not null and key <> 'LOAN_PAYMENTS' order by key limit 1");
    await q("update public.recurring set my_category_id = $2 where id = $1", [r.id, cat.id]);
    const [row2] = await (await rest(`/recurring?id=eq.${r.id}&select=category:home_category(key)`, { bearer: token })).json();
    assert.equal(row2.category?.key ?? row2.category?.[0]?.key, cat.key);
    // A next date you set that has passed moves on by your schedule (a sync only moves the bank's).
    const past = new Date(Date.now() - 10 * 864e5).toLocaleDateString("en-CA", { timeZone: "America/New_York" });
    await q("update public.recurring set my_next = $2 where id = $1", [r.id, past]);
    const { rows: [moved] } = await q("select to_char(public.home_next(r), 'YYYY-MM-DD') d, to_char(current_date, 'YYYY-MM-DD') t from public.recurring r where id = $1", [r.id]);
    assert.ok(moved.d >= moved.t, `${moved.d} is not before today`);
    assert.equal((Date.parse(moved.d) - Date.parse(past)) / 864e5 % 7, 0, "a whole number of weeks on from your date");
    // Undo the edit: back to the bank's monthly $30.
    await q("update public.recurring set my_frequency = null, my_next = null, my_category_id = null where id = $1", [r.id]);
    assert.ok(Math.abs((await perMonth()) - before) <= 1);
  } finally {
    await q("delete from public.recurring where id = $1", [r.id]);
  }
});

test("splits, learned rules and bank-link alerts work through PostgREST and the pages", { skip: !ready }, async () => {
  const q = (sql, args) => svc.pool.query(sql, args);
  const today = appToday();
  const cat = async (key) => (await q("select id from public.categories where user_id is null and key = $1", [key])).rows[0].id;
  const [shop, food] = [await cat("GENERAL_MERCHANDISE"), await cat("FOOD_AND_DRINK")];
  const [{ id: accountId }] = await (await rest("/accounts?select=id&name=eq.Test checking", { bearer: token })).json();
  const add = await rest("/transactions?select=id", { method: "POST", bearer: token, headers: { prefer: "return=representation" }, body: JSON.stringify([
    { account_id: accountId, date: today, amount: 100, name: "SAMPLE WAREHOUSE ORDER", merchant_name: null, manual: true, category_id: shop },
    { account_id: accountId, date: today, amount: 7.25, name: "DEMO BAKERY", merchant_name: "Demo Bakery", manual: true, category_id: food },
    { account_id: accountId, date: today, amount: 9.75, name: "DEMO BAKERY", merchant_name: "Demo Bakery", manual: true, category_id: food },
  ]) });
  assert.equal(add.status, 201, await add.clone().text());
  const [order, ...bakery] = (await add.json()).map((r) => r.id);
  // Filed by hand, the way picking a category on the list does it (TxnRow).
  const picked = await rest(`/transactions?id=in.(${bakery.join(",")})`, { method: "PATCH", bearer: token, body: JSON.stringify({ category_id: food, checked_at: new Date().toISOString() }) });
  assert.ok(picked.status < 300, await picked.clone().text());
  const before = await (await fetch(`${svc.siteUrl}/api/desktop/tick`, { method: "POST", headers: { "x-bagman-desktop-key": svc.desktopKey, "content-type": "application/json" }, body: JSON.stringify({ sync: false }) })).json();

  // A split: $30 of the order was food. The user's own client saves it; the parts come back with the charge.
  const part = await rest("/transaction_splits", { method: "POST", bearer: token, body: JSON.stringify([{ transaction_id: order, amount: 30, category_id: food }]) });
  assert.equal(part.status, 201, await part.clone().text());
  const over = await rest("/transaction_splits", { method: "POST", bearer: token, body: JSON.stringify([{ transaction_id: order, amount: 80, category_id: food }]) });
  assert.ok(over.status >= 400, "parts can't add up to more than the charge");
  const [withParts] = await (await rest(`/transactions?select=id,splits:transaction_splits(amount,category:categories(key))&id=eq.${order}`, { bearer: token })).json();
  assert.deepEqual(withParts.splits, [{ amount: 30, category: { key: "FOOD_AND_DRINK" } }]);
  const byFood = await (await fetch(`${svc.siteUrl}/transactions?category=${food}`, { headers: { cookie: jar } })).text();
  assert.match(byFood, /SAMPLE WAREHOUSE ORDER/, "a split charge shows under its part's category");
  assert.match(byFood, /Split: /);
  const spending = await fetch(`${svc.siteUrl}/spending`, { headers: { cookie: jar } });
  assert.equal(spending.status, 200);
  const after = await (await fetch(`${svc.siteUrl}/api/desktop/tick`, { method: "POST", headers: { "x-bagman-desktop-key": svc.desktopKey, "content-type": "application/json" }, body: JSON.stringify({ sync: false }) })).json();
  assert.equal(after.left.left, before.left.left, "splitting moves money between categories, not out of the total");

  // Two hand-filed Demo Bakery charges: the list offers a rule for them.
  const list = await (await fetch(`${svc.siteUrl}/transactions`, { headers: { cookie: jar } })).text();
  assert.match(list, /Demo Bakery[^]*times\\?":2/, "the learned rule reaches the page");

  // A bank link that needs a new sign-in: the tick lists it once (names and words, never tokens), Home shows it.
  await q("insert into public.plaid_items (user_id, plaid_item_id, access_token, institution_name, status, error, last_synced_at) values ($1, 'e2e-item', 'access-sandbox-not-real', 'Sample Credit Union', 'ITEM_LOGIN_REQUIRED', 'the login details changed', now() - interval '2 days')", [userId]);
  try {
    const t = await (await fetch(`${svc.siteUrl}/api/desktop/tick`, { method: "POST", headers: { "x-bagman-desktop-key": svc.desktopKey, "content-type": "application/json" }, body: JSON.stringify({ sync: false }) })).json();
    assert.equal(t.links.length, 1, JSON.stringify(t.links));
    assert.deepEqual(Object.keys(t.links[0]).sort(), ["id", "kind", "name", "text"]);
    assert.equal(t.links[0].kind, "signin");
    assert.doesNotMatch(JSON.stringify(t), /access-sandbox/);
    const home = await (await fetch(`${svc.siteUrl}/`, { headers: { cookie: jar } })).text();
    assert.match(home, /Sample Credit Union stopped syncing/);
    assert.match(home, /accounts#connections/);
    const accounts = await (await fetch(`${svc.siteUrl}/accounts`, { headers: { cookie: jar } })).text();
    assert.match(accounts, /id="connections"/);
    assert.match(accounts, /Sign in to Sample Credit Union again/);
  } finally {
    await q("delete from public.plaid_items where plaid_item_id = 'e2e-item'");
    await q("delete from public.transactions where id = any($1)", [[order, ...bakery]]);
  }
});

test("the setup assistant: reopens later, explains pasted keys without saving them, and practice money is flagged everywhere", { skip: !ready }, async () => {
  const q = (sql, args) => svc.pool.query(sql, args);
  const open = (path) => fetch(`${svc.siteUrl}${path}`, { headers: { cookie: jar }, redirect: "manual" });
  const old = await open("/go-live");
  assert.match(String(old.headers.get("location")), /\/welcome\?step=keys$/, "the old real-bank page sends people to the assistant");
  const keys = await open("/welcome?step=keys");
  assert.equal(keys.status, 200, logs.filter((l) => !/schema cache/.test(l)).slice(-15).join("\n"));
  assert.match(await keys.text(), /Make a free Plaid account/);
  assert.match(await (await open("/welcome?step=money")).text(), /Check your pay and bills/);
  assert.match(await (await open("/welcome?step=start")).text(), /bring in your bank data[^]*SimpleFIN[^]*Recommended[^]*\$1\.50 a month[^]*free Trial[^]*Statement files[^]*Try it with practice money/);
  assert.match(await (await open("/welcome?step=simplefin")).text(), /Make a SimpleFIN account[^]*plus tax[^]*Financial Institutions[^]*never to Bagman/);
  const done = await open("/welcome");
  assert.ok([302, 303, 307].includes(done.status), "someone who finished setup isn't sent back through it");
  assert.match(await (await open("/settings?group=appearance")).text(), /Open the setup guide/);

  const send = (body) => fetch(`${svc.siteUrl}/api/setup/plaid-keys`, { method: "POST", headers: { cookie: jar, origin: svc.siteUrl, "content-type": "application/json" }, body: JSON.stringify(body) }).then(async (r) => ({ status: r.status, body: await r.json() }));
  const twice = await send({ clientId: "6ad8eeec19d0000000000000", secret: "6ad8eeec19d0000000000000" });
  assert.equal(twice.body.ok, false);
  assert.match(twice.body.message, /same key went in both boxes/);
  const short = await send({ clientId: " 6ad8eeec19d0000000000000\n", secret: "abc" });
  assert.match(short.body.message, /30 letters and numbers/, "pasted spaces are tidied, then the secret's shape is checked before Plaid is asked");
  const keyFile = join(dir, ".env.local");
  assert.ok(!existsSync(keyFile) || !/PLAID_SECRET=/.test(require("node:fs").readFileSync(keyFile, "utf8")), "keys that fail are never saved");
  const foreign = await fetch(`${svc.siteUrl}/api/setup/plaid-keys`, { method: "POST", headers: { cookie: jar, origin: "http://evil.test", "content-type": "application/json" }, body: "{}" });
  assert.equal(foreign.status, 403, "another site can't post keys");

  const demo = await fetch(`${svc.siteUrl}/api/demo-bank`, { method: "POST", headers: { cookie: jar, origin: svc.siteUrl } });
  assert.equal(demo.status, 200, await demo.clone().text());
  try {
    for (const path of ["/", "/calendar", "/transactions"]) {
      const body = await (await open(path)).text();
      assert.match(body, /Practice money is mixed in with your real accounts/, `${path} flags practice money beside the hand-added account`);
    }
    const home = await (await open("/")).text();
    assert.match(home, /Finish setting up/);
    assert.match(home, /Clear the practice bank/);
    assert.doesNotMatch(home, /Press sync in a minute/);
    const links = await (await fetch(`${svc.siteUrl}/api/plaid/links`, { headers: { cookie: jar } })).json();
    assert.deepEqual({ live: links.live, used: links.used }, { live: false, used: 0 }, "practice money never counts against Plaid's 10 free links");
    const logged = await q("select count(*)::int n from public.plaid_link_log where user_id = $1", [userId]);
    assert.equal(logged.rows[0].n, 0, "the made-up bank isn't a Plaid link, so the link log has nothing for it");
  } finally {
    await q("delete from public.plaid_items where plaid_item_id = $1", [`demo:${userId}`]);
  }
  assert.doesNotMatch(await (await open("/")).text(), /practice money/i, "the banner goes once practice money is cleared");
});

test("the 60-day forecast: on Calendar always, on Home only when checking would run short", { skip: !ready }, async () => {
  const q = (sql, args) => svc.pool.query(sql, args);
  const open = async (path) => (await (await fetch(`${svc.siteUrl}${path}`, { headers: { cookie: jar } })).text()).replace(/<!-- -->/g, "");
  const cal = await open("/calendar");
  assert.match(cal, /Next 60 days in checking/);
  assert.match(cal, /Lowest point|runs short/);
  assert.doesNotMatch(await open("/"), /Checking runs short/, "no warning while the money lasts");
  // A planned $90,000 bill every month on the 28th (synthetic): the forecast runs short, and Home says when.
  const { rows: [p] } = await q("insert into public.planned (user_id, name, amount, income, day, active) values ($1, 'Sample big bill', 90000, false, 28, true) returning id", [userId]);
  try {
    const home = await open("/");
    assert.match(home, /Checking runs short on [A-Z][a-z]{2} \d+, about \$\d/);
    assert.match(await open("/calendar"), /Checking runs short on/);
  } finally {
    await q("delete from public.planned where id = $1", [p.id]);
  }
});

test("transactions export as a spreadsheet-safe CSV, and hide amounts masks every figure on the pages", { skip: !ready }, async () => {
  const r = await fetch(`${svc.siteUrl}/api/transactions/export`, { headers: { cookie: jar } });
  assert.equal(r.status, 200);
  assert.match(String(r.headers.get("content-type")), /text\/csv/);
  assert.match(String(r.headers.get("content-disposition")), /attachment; filename="bagman-transactions-\d{4}-\d{2}-\d{2}\.csv"/);
  const csv = await r.text();
  const lines = csv.replace(/^﻿/, "").trim().split("\r\n");
  assert.equal(lines[0], "Date,Description,Amount,Currency,Category,Account,Pending,Note,Tags,Switched off");
  assert.ok(lines.length > 1, csv);
  assert.ok(lines.slice(1).some((l) => /,-\d+(\.\d+)?,USD,/.test(l)), "money out is negative, in the home currency");
  assert.ok(lines.slice(1).some((l) => /Test checking/.test(l)), "rows name their account");
  const none = await fetch(`${svc.siteUrl}/api/transactions/export`, { redirect: "manual" });
  assert.doesNotMatch(String(none.headers.get("content-type")), /csv/, `no download without a sign-in (${none.status})`);
  const filtered = await (await fetch(`${svc.siteUrl}/api/transactions/export?q=zzzz-no-such-charge`, { headers: { cookie: jar } })).text();
  assert.equal(filtered.replace(/^﻿/, "").trim().split("\r\n").length, 1, "the list's filters apply to the download");
  assert.match(await (await fetch(`${svc.siteUrl}/transactions`, { headers: { cookie: jar } })).text(), /api\/transactions\/export/);

  const hidden = `${jar}; hide_amounts=1`;
  for (const path of ["/", "/calendar", "/transactions", "/accounts", "/debt"]) {
    const body = (await (await fetch(`${svc.siteUrl}${path}`, { headers: { cookie: hidden } })).text()).replace(/<!-- -->/g, "");
    assert.match(body, /\$•••/, `${path} shows masked amounts`);
    assert.doesNotMatch(body, /\$\d[\d,]*\.\d\d|\$\d{1,3}(,\d{3})+/, `${path} shows no dollar figure`);
  }
  const shown = (await (await fetch(`${svc.siteUrl}/`, { headers: { cookie: jar } })).text()).replace(/<!-- -->/g, "");
  assert.match(shown, /\$\d[\d,]*/, "switched off, the numbers come back");
  assert.doesNotMatch(shown, /\$•••/, "and nothing stays masked");
});

// 0.4.5 (migration 0046): each piece of the outside review's database fixes, against the real database.
test("0.4.5 database fixes: a cancel dated ahead, every three months, twice a month on fixed days, hand edits kept, biweekly loan payments, a posted charge keeps its splits", { skip: !ready }, async () => {
  const q = (sql, args) => svc.pool.query(sql, args);
  const made = { accounts: [], recurring: [] };
  try {
    // Postgres's own today is this computer's day (the app sends the same zone with each tick).
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    assert.equal((await q("show timezone")).rows[0].TimeZone, zone);

    const rec = async (name, extra = {}) => {
      const cols = { user_id: userId, plaid_stream_id: `e2e-0046-${name}`, merchant_name: name, frequency: "MONTHLY", average_amount: 10, is_income: false, status: "MATURE", active: true, cal_review: "yes", ...extra };
      const keys = Object.keys(cols);
      const id = (await q(`insert into public.recurring (${keys.join(", ")}) values (${keys.map((k, i) => `$${i + 1}${k.endsWith("date") || k === "ended_on" || k === "my_next" ? "::date" : ""}`).join(", ")}) returning id`, keys.map((k) => cols[k]))).rows[0].id;
      made.recurring.push(id);
      return id;
    };
    const day = async (n) => (await q("select (current_date + $1::int)::text d", [n])).rows[0].d;
    const homeOf = async (id) => (await q("select public.home_active(r) active, public.home_frequency(r) freq, public.home_next(r)::text next from public.recurring r where id = $1", [id])).rows[0];

    // A cancel that ends later stays on until that day, then it's off everywhere that reads home_active.
    const later = await rec("Ends Later Gym", { ended_on: await day(10) });
    const ended = await rec("Ended Gym", { ended_on: await day(0) });
    assert.equal((await homeOf(later)).active, true);
    assert.equal((await homeOf(ended)).active, false);
    const listed = await (await rest(`/recurring?select=merchant_name&home_active=eq.true&id=in.(${later},${ended})`, { bearer: token })).json();
    assert.deepEqual(listed.map((r) => r.merchant_name), ["Ends Later Gym"]);

    // Every three months can be set by the person.
    const water = await rec("Quarterly Water");
    const set = await rest(`/recurring?id=eq.${water}`, { method: "PATCH", bearer: token, body: JSON.stringify({ my_frequency: "QUARTERLY" }) });
    assert.ok(set.status < 300, await set.clone().text());
    assert.equal((await homeOf(water)).freq, "QUARTERLY");

    // Twice a month on the 5th and 20th, set four months ago: still the 5th or the 20th, not drifted by 15-day steps.
    const start = (await q("select (date_trunc('month', current_date) - interval '4 months')::date + 4 d")).rows[0].d.toISOString().slice(0, 10);
    const pay = await rec("Twice Pay", { is_income: true, my_frequency: "SEMI_MONTHLY", my_next: start });
    const next = (await homeOf(pay)).next;
    assert.ok(["05", "20"].includes(next.slice(8)), `twice a month landed on ${next}`);
    assert.ok(next >= (await day(0)) && next <= (await day(16)), next);

    // A payment the person changed on an Affirm loan survives the next Gmail read; what's owed still updates.
    const loan = (await q(`insert into public.accounts (user_id, name, type, manual, current_balance, owed_as_of, pay_match, debt_payment, pay_amount, pay_day, included, affirm_loan_id)
      values ($1, 'Affirm: Kite Barn', 'loan', true, 200, '2026-12-01', 'affirm', 50, 50, 10, true, 'KITE-0046') returning id`, [userId])).rows[0].id;
    made.accounts.push(loan);
    assert.equal((await q("select pay_by_hand from public.accounts where id = $1", [loan])).rows[0].pay_by_hand, false);
    const edit = await rest(`/accounts?id=eq.${loan}`, { method: "PATCH", bearer: token, body: JSON.stringify({ pay_amount: 65, pay_day: 22 }) });
    assert.ok(edit.status < 300, await edit.clone().text());
    assert.equal((await q("select pay_by_hand from public.accounts where id = $1", [loan])).rows[0].pay_by_hand, true, "a person's edit marks it");
    await q("insert into public.affirm_events (user_id, message_id, kind, loan_id, merchant, amount, event_date, data) values ($1, 'k1', 'plan', 'KITE-0046', 'Kite Barn', 200, '2026-12-01', $2)",
      [userId, { total: 200, schedule: [1, 2, 3, 4].map((m) => ({ date: `2027-0${m}-10`, amount: 50 })) }]);
    await q("insert into public.affirm_events (user_id, message_id, kind, loan_id, merchant, amount, event_date, data) values ($1, 'k2', 'payment', 'KITE-0046', 'Kite Barn', 50, '2027-01-10', '{}')", [userId]);
    await require("node:util").promisify(require("node:child_process").execFile)(process.execPath, ["desktop/test/fixtures/affirm-apply.mjs"], {
      cwd: join(__dirname, "..", ".."), encoding: "utf8", timeout: 60000, env: { ...process.env, SUPABASE_URL: GW, SERVICE_KEY: svc.serviceKey, USER_ID: userId, TODAY: "2027-01-15" } });
    assert.deepEqual((await q("select pay_amount::float8 pay, pay_day, current_balance::float8 owed from public.accounts where id = $1", [loan])).rows[0], { pay: 65, pay_day: 22, owed: 150 });

    // Pay-in-4 every two weeks: both bank payments count toward it, not every other one.
    const bi = (await q(`insert into public.accounts (user_id, name, type, manual, current_balance, owed_as_of, pay_match, pay_amount, included)
      values ($1, 'Affirm: Kite Shop', 'loan', true, 100, '2026-01-01', 'kiteshop', 25, true) returning id`, [userId])).rows[0].id;
    made.accounts.push(bi);
    await q("insert into public.affirm_plans (user_id, loan_id, status, schedule, account_id) values ($1, 'KITE-BI46', 'open', $2, $3)",
      [userId, JSON.stringify(["2026-11-01", "2026-11-15", "2026-11-29", "2026-12-13"].map((date) => ({ date, amount: 25 }))), bi]);
    const bank = (await q("insert into public.accounts (user_id, name, type, manual, plaid_account_id) values ($1, 'Sample 0046 checking', 'depository', false, 'e2e-0046-chk') returning id", [userId])).rows[0].id;
    made.accounts.push(bank);
    for (const [id, date] of [["e2e-0046-b1", "2026-11-01"], ["e2e-0046-b2", "2026-11-15"]])
      await q("insert into public.transactions (user_id, account_id, plaid_transaction_id, date, amount, name) values ($1, $2, $3, $4, 25, 'KITESHOP PAYMENT')", [userId, bank, id, date]);
    await q("select public.match_loan_payments_for($1)", [userId]);
    assert.equal((await q("select count(*)::int n from public.loan_payments where account_id = $1", [bi])).rows[0].n, 2);

    // A pending charge posts under a new id: its split, receipt and hand-marked loan payment move to the posted row.
    const txn = async (pid, amount, pending) => (await q("insert into public.transactions (user_id, account_id, plaid_transaction_id, date, amount, name, pending) values ($1, $2, $3, current_date, $4, 'CORNER MARKET', $5) returning id", [userId, bank, pid, amount, pending])).rows[0].id;
    const pend = await txn("e2e-0046-p", 50, true);
    const cat = (await q("select id from public.categories where user_id is null and key = 'GROCERIES'")).rows[0]?.id ?? null;
    await q("insert into public.transaction_splits (user_id, transaction_id, amount, category_id) values ($1, $2, 20, $3)", [userId, pend, cat]);
    const receipt = (await q("insert into public.receipts (user_id, source, merchant, amount, transaction_id, matched) values ($1, 'upload', 'Corner Market', 50, $2, 'hand') returning id", [userId, pend])).rows[0].id;
    await q("insert into public.loan_payments (transaction_id, account_id, user_id, by_hand) values ($1, $2, $3, true)", [pend, bi, userId]);
    const post = await txn("e2e-0046-q", 52, false);
    assert.equal((await q("select public.carry_pending($1, $2::jsonb) n", [userId, JSON.stringify([{ pending: "e2e-0046-p", posted: "e2e-0046-q" }])])).rows[0].n, 1);
    await q("delete from public.transactions where id = $1", [pend]);
    assert.equal((await q("select count(*)::int n from public.transaction_splits where transaction_id = $1", [post])).rows[0].n, 1);
    assert.equal((await q("select transaction_id from public.receipts where id = $1", [receipt])).rows[0].transaction_id, post);
    assert.equal((await q("select count(*)::int n from public.loan_payments where transaction_id = $1 and by_hand", [post])).rows[0].n, 1);
    await q("delete from public.receipts where id = $1", [receipt]);

    // Every table that points at a transaction is one carry_pending moves; a new one fails here until it's added.
    const refs = (await q(`select c.conrelid::regclass::text t from pg_constraint c where c.contype = 'f' and c.confrelid = 'public.transactions'::regclass order by 1`)).rows.map((r) => r.t);
    const body = (await q("select prosrc from pg_proc where proname = 'carry_pending'")).rows[0].prosrc;
    for (const t of refs) assert.ok(body.includes(t), `${t} points at transactions but carry_pending doesn't move it`);
    assert.deepEqual(refs, ["declined_holds", "handover_moves", "import_matches", "loan_payments", "receipts", "transaction_copies", "transaction_copies", "transaction_splits"]);
  } finally {
    await q("delete from public.affirm_events where user_id = $1 and loan_id = 'KITE-0046'", [userId]);
    await q("delete from public.affirm_plans where user_id = $1 and loan_id in ('KITE-0046', 'KITE-BI46')", [userId]);
    if (made.recurring.length) await q("delete from public.recurring where id = any($1)", [made.recurring]);
    if (made.accounts.length) await q("delete from public.accounts where id = any($1)", [made.accounts]);
  }
});

test("0.4.6 spending taper: essential defaults, a rule that only marks a store, no do-nothing rules, and the Budgets card", { skip: !ready }, async () => {
  const q = (sql, args) => svc.pool.query(sql, args);
  const flags = Object.fromEntries((await q("select key, essential from public.categories where user_id is null and key in ('GROCERIES','RENT_AND_UTILITIES','ENTERTAINMENT','FOOD_AND_DRINK')")).rows.map((r) => [r.key, r.essential]));
  assert.deepEqual(flags, { GROCERIES: true, RENT_AND_UTILITIES: true, ENTERTAINMENT: false, FOOD_AND_DRINK: false });
  const madeRules = [];
  try {
    // A rule that only says "this store is essential" is a rule that does something.
    const only = await rest("/rules?select=id,essential", { method: "POST", bearer: token, headers: { prefer: "return=representation" }, body: JSON.stringify({ match: "demo power co", essential: true }) });
    assert.equal(only.status, 201, await only.clone().text());
    madeRules.push((await only.json())[0].id);
    // Counter-example from 0010: with no tags, cardinality(null) is null and the old check let a rule that does nothing in.
    for (const body of [{ match: "demo nothing" }, { match: "demo nothing", add_tags: [] }]) {
      const r = await rest("/rules?select=id", { method: "POST", bearer: token, headers: { prefer: "return=representation" }, body: JSON.stringify(body) });
      if (r.status < 300) madeRules.push(...(await r.json()).map((x) => x.id));
      assert.ok(r.status >= 400, `a rule that does nothing (${JSON.stringify(body)}) was saved: ${r.status}`);
    }

    // Six weeks of spending, then the taper on Steady from today: the Budgets card shows an allowance.
    const fun = (await q("select id from public.categories where user_id is null and key = 'ENTERTAINMENT'")).rows[0].id;
    const [{ id: accountId }] = await (await rest("/accounts?select=id&name=eq.Test checking", { bearer: token })).json();
    const today = appToday();
    const back = (d) => new Date(Date.parse(`${today}T00:00:00Z`) - d * 864e5).toISOString().slice(0, 10);
    const rows = [];
    for (let w = 1; w <= 6; w++) rows.push({ account_id: accountId, date: back(7 * w), amount: 40 + w, name: "DEMO ARCADE", merchant_name: "Demo Arcade", manual: true, category_id: fun },
      { account_id: accountId, date: back(7 * w + 1), amount: 90, name: "DEMO POWER CO", merchant_name: "Demo Power Co", manual: true, category_id: fun });
    const add = await rest("/transactions?select=id", { method: "POST", bearer: token, headers: { prefer: "return=representation" }, body: JSON.stringify(rows) });
    assert.equal(add.status, 201, await add.clone().text());
    const txIds = (await add.json()).map((r) => r.id);
    try {
      const set = await fetch(`${GW}/auth/v1/admin/users/${userId}`, { method: "PUT", headers: { apikey: svc.serviceKey, authorization: `Bearer ${svc.serviceKey}`, "content-type": "application/json" },
        body: JSON.stringify({ user_metadata: { profile: { country: "US", currency: "USD", onboarding: "done" }, taper: { level: "steady", start: today, floor: 0.5 } } }) });
      assert.equal(set.status, 200, await set.clone().text());
      // The app reads settings from the session, so sign in again the way the app does to pick the setting up.
      const r = await fetch(`${svc.siteUrl}/auth/desktop?k=${svc.desktopKey}&next=/budgets`, { redirect: "manual" });
      const fresh = r.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
      const page = await fetch(`${svc.siteUrl}/budgets`, { headers: { cookie: fresh } });
      const body = await page.text();
      assert.equal(page.status, 200, logs.slice(-20).join("\n"));
      assert.doesNotMatch(body, /Application error|Something went wrong/i);
      assert.match(body, /Spending taper/);
      assert.match(body, /aria-checked="true"[^>]*>Steady</, "the speed picked shows as picked");
      assert.match(body, /Allowance/, "with 6 weeks of spending there's an allowance");
      assert.doesNotMatch(body, /needs 4 weeks/);
    } finally {
      await q("delete from public.transactions where id = any($1)", [txIds]);
      await fetch(`${GW}/auth/v1/admin/users/${userId}`, { method: "PUT", headers: { apikey: svc.serviceKey, authorization: `Bearer ${svc.serviceKey}`, "content-type": "application/json" },
        body: JSON.stringify({ user_metadata: { profile: { country: "US", currency: "USD", onboarding: "done" }, taper: null } }) });
    }
  } finally {
    if (madeRules.length) await q("delete from public.rules where id = any($1)", [madeRules]);
  }
});

test("0.4.7 a loan's own payment rows (PRINCIPAL, INTEREST as money in) are never a Home check; a refund in checking still is", { skip: !ready }, async () => {
  const q = (sql, args) => svc.pool.query(sql, args);
  const fees = (await q("select id from public.categories where user_id is null and key = 'BANK_FEES'")).rows[0].id;
  const pay = (await q("select id from public.categories where user_id is null and key = 'LOAN_PAYMENTS'")).rows[0].id;
  const fun = (await q("select id from public.categories where user_id is null and key = 'ENTERTAINMENT'")).rows[0].id;
  const [{ id: checking }] = await (await rest("/accounts?select=id&name=eq.Test checking", { bearer: token })).json();
  const loan = (await q("insert into public.accounts (user_id, name, type, subtype, manual, current_balance) values ($1, 'Sample auto loan', 'loan', 'auto', false, 9000) returning id", [userId])).rows[0].id;
  const day = new Date(Date.parse(`${appToday()}T00:00:00Z`) - 5 * 864e5).toISOString().slice(0, 10);
  const ids = (await q(`insert into public.transactions (user_id, account_id, date, amount, name, category_id, plaid_category, manual, pending, ignored)
      values ($1, $2, $4, -173.29, 'INTEREST', $3, 'BANK_FEES_INTEREST_CHARGE', false, false, false),
             ($1, $2, $4, -611.42, 'PRINCIPAL', $5, 'LOAN_PAYMENTS_OTHER_PAYMENT', false, false, false),
             ($1, $6, $4, -48.17, 'DEMO ARCADE REFUND', $7, null, true, false, false) returning id`, [userId, loan, fees, day, pay, checking, fun])).rows.map((r) => r.id);
  try {
    const page = await fetch(`${svc.siteUrl}/`, { headers: { cookie: jar } });
    const body = await page.text();
    assert.equal(page.status, 200, logs.slice(-20).join("\n"));
    // The check card's rows reach the page as data ("amount":-48.17 beside "reason"); the recent list shows +$173.29 as text, so
    // look only at the check rows' amounts, not the whole page.
    const asked = (n) => new RegExp(`amount\\\\*":${n.replace(".", "\\.")}(?![0-9])`).test(body);
    assert.equal(asked("-173.29"), false, "a loan's interest split is not a question");
    assert.equal(asked("-611.42"), false, "nor its principal");
    assert.equal(asked("-48.17"), true, "money in to checking on a spend category is still asked about");
    assert.match(body, /money-in/);
  } finally {
    await q("delete from public.transactions where id = any($1)", [ids]);
    await q("delete from public.accounts where id = $1", [loan]);
  }
});

// Bagman's own browser engine (Electron's Chromium, headless), pressing the pager like a person. Null where Electron
// can't start here (no binary): the server-side checks above still run.
const pressShowMore = (url, filter) => new Promise((resolve) => {
  const { execFile } = require("node:child_process");
  let bin;
  try { bin = require("electron"); } catch { return resolve(null); }
  // A real window on a virtual screen (xvfb), so the page has a size to scroll and a point to press.
  if (!existsSync("/usr/bin/xvfb-run")) return resolve(null);
  execFile("/usr/bin/xvfb-run", ["-a", "-s", "-screen 0 1280x800x24", bin, "--no-sandbox", "--disable-gpu", "--disable-component-update", join(__dirname, "fixtures", "browser-pager.cjs")],
    { env: { ...process.env, BAGMAN_URL: url, BAGMAN_FILTER: filter ?? "", BAGMAN_COOKIES: jar, ELECTRON_RUN_AS_NODE: "" }, timeout: 90000 },
    (err, stdout) => { const m = /RESULT (.*)/.exec(stdout ?? ""); resolve(m ? JSON.parse(m[1]) : { error: `no result: ${err?.message ?? ""} ${stdout}` }); });
});

test("0.4.8 Transactions pages past 50: Show 50 more brings the next rows, on the server and on screen, and a filter still moves", { skip: !ready }, async () => {
  const q = (sql, args) => svc.pool.query(sql, args);
  const [{ id: checking }] = await (await rest("/accounts?select=id&name=eq.Test checking", { bearer: token })).json();
  const fun = (await q("select id from public.categories where user_id is null and key = 'ENTERTAINMENT'")).rows[0].id;
  const day0 = Date.parse(`${appToday()}T00:00:00Z`);
  const ids = [];
  for (let i = 0; i < 75; i++) {
    const day = new Date(day0 - (10 + (i % 20)) * 864e5).toISOString().slice(0, 10);
    ids.push((await q("insert into public.transactions (user_id, account_id, date, amount, name, category_id, manual, pending, ignored) values ($1, $2, $3, $4, $5, $6, true, false, false) returning id",
      [userId, checking, day, 3 + i / 100, `PAGERROW ${String(i).padStart(2, "0")}`, fun])).rows[0].id);
  }
  // Filed under a category and added by hand, so none is a Home/Transactions check: every PAGERROW on the page is a list row.
  const rows = (body) => new Set(body.match(/PAGERROW \d\d/g) ?? []).size;
  try {
    const first = await (await fetch(`${svc.siteUrl}/transactions?q=PAGERROW`, { headers: { cookie: jar } })).text();
    assert.equal(rows(first), 50, "the first page shows 50");
    const href = first.match(/href="(\/transactions\?[^"]*limit=100[^"]*)"/)?.[1]?.replaceAll("&amp;", "&");
    assert.ok(href, "a Show more link asks for 100");
    assert.match(first, /Show (<!-- -->)?25(<!-- -->)? more/);
    const full = await (await fetch(`${svc.siteUrl}${href}`, { headers: { cookie: jar } })).text();
    assert.equal(rows(full), 75, "a full load of the link shows all 75");
    const rsc = await (await fetch(`${svc.siteUrl}${href}`, { headers: { cookie: jar, rsc: "1", "next-url": "/transactions" } })).text();
    assert.equal(rows(rsc), 75, "the in-app load of the link brings all 75");
    // And on screen, in Bagman's own engine: press the button and the next rows are there, in view.
    // On screen, in Bagman's own engine, arriving from Home inside the app as a person does (the nav's prefetched
    // Transactions page is what 0.4.7 and earlier aliased the press onto, and the press went nowhere).
    const b = await pressShowMore(`${svc.siteUrl}/transactions?q=PAGERROW`, "/transactions?q=PAGERROW+1");
    if (b) {
      const all = JSON.stringify(b);
      assert.equal(b.error, undefined, all);
      assert.equal(b.arrived, true, `the list opened from Home: ${all}`);
      assert.equal(b.before, 50, all);
      assert.equal(b.after, 75, `after pressing, all 75 show: ${all}`);
      assert.equal(b.url, "/transactions?q=PAGERROW&limit=100", `the address keeps the page: ${all}`);
      assert.equal(b.newRowOnScreen, true, `the first new row is on screen, not a jump to the top: ${all}`);
      // A filter on the same page moves the same way (router.replace in Filters.tsx): PAGERROW 10 to 19.
      assert.equal(b.filterUrl, "/transactions?q=PAGERROW+1", `the filter changed the address: ${all}`);
      assert.equal(b.filtered, 10, `the filter shows its 10 rows: ${all}`);
    }
  } finally {
    await q("delete from public.transactions where id = any($1)", [ids]);
  }
});

test("0.4.8 an account switched off (Include in totals off) stays out of every total and list, but its rows still show on Transactions", { skip: !ready }, async () => {
  const q = (sql, args) => svc.pool.query(sql, args);
  const today = appToday();
  const month = monthOf(today);
  const due = lastDayOf(month); // still to come this month
  const baseline = await leftNow();
  // Synthetic: someone else's checking linked in the same Bagman, switched off. A $14.99 charge and the monthly stream
  // it belongs to, the way a family member's subscription shows up.
  const { rows: [acct] } = await q("insert into public.accounts (user_id, name, type, manual, current_balance, included) values ($1, 'Sample other checking', 'depository', true, 500, false) returning id", [userId]);
  const { rows: [txn] } = await q("insert into public.transactions (user_id, account_id, date, amount, name, merchant_name, manual, pending, ignored) values ($1, $2, $3, 14.99, 'SAMPLE STREAMING', 'Sample Streaming', true, false, false) returning id", [userId, acct.id, today]);
  const { rows: [rec] } = await q(`insert into public.recurring (user_id, account_id, plaid_stream_id, merchant_name, frequency, average_amount, last_date, next_date, is_income, status, active, cal_review)
    values ($1, $2, 'e2e-off-stream', 'Sample Streaming', 'MONTHLY', 14.99, $3, $4, false, 'MATURE', true, 'yes') returning id`, [userId, acct.id, today, due]);
  const seen = async () => {
    const [t] = await (await rest(`/transactions?id=eq.${txn.id}&select=tracked`, { bearer: token })).json();
    const [r] = await (await rest(`/recurring?id=eq.${rec.id}&select=home_tracked,home_active`, { bearer: token })).json();
    const [tot] = await (await rest("/rpc/txn_totals", { method: "POST", bearer: token, body: JSON.stringify({ q: "Sample Streaming", cat: null, acct: null, tag: null, start_date: null, end_date: null }) })).json();
    const rp = await page("/recurring");
    return {
      tracked: t.tracked, streamTracked: r.home_tracked, streamActive: r.home_active, out: Number(tot.money_out),
      calendar: /Sample Streaming/.test(dayByDay(await page("/calendar"))),
      recurring: /font-medium">Sample Streaming</.test(rp.includes(">Cancelled<") ? rp.slice(0, rp.indexOf(">Cancelled<")) : rp),
      home: /Sample Streaming/i.test(await page("/")),
      listed: /Sample Streaming/i.test(await page("/transactions?q=Sample+Streaming")),
      left: await leftNow(),
    };
  };
  try {
    const off = await seen();
    assert.deepEqual({ ...off, left: undefined }, { tracked: false, streamTracked: false, streamActive: false, out: 0, calendar: false, recurring: false, home: false, listed: true, left: undefined },
      "switched off: out of PostgREST's shared filter, the totals, the calendar, Recurring and Home; still listed on Transactions");
    assert.deepEqual(off.left, baseline, "left this month (and the forecast, the tray, the check-ins) doesn't move");
    // Counter-example: switch it back on and the same rows count everywhere again.
    await q("update public.accounts set included = true where id = $1", [acct.id]);
    const on = await seen();
    assert.deepEqual({ ...on, left: undefined }, { tracked: true, streamTracked: true, streamActive: true, out: 14.99, calendar: true, recurring: true, home: true, listed: true, left: undefined }, JSON.stringify(on));
    assert.notDeepEqual(on.left, baseline, "switched on, left this month counts it");
  } finally {
    await q("delete from public.recurring where id = $1", [rec.id]);
    await q("delete from public.transactions where id = $1", [txn.id]);
    await q("delete from public.accounts where id = $1", [acct.id]);
  }
});

test("0.4.9 big-purchase alert: your amount fires from the tick with the budget line; bills, card payments and switched-off accounts don't", { skip: !ready }, async () => {
  const q = (sql, args) => svc.pool.query(sql, args);
  const today = appToday();
  const cat = async (key) => (await q("select id from public.categories where user_id is null and key = $1", [key])).rows[0].id;
  const [shop, rent, pay] = [await cat("GENERAL_MERCHANDISE"), await cat("RENT_AND_UTILITIES"), await cat("LOAN_PAYMENTS")];
  const [{ id: checking }] = await (await rest("/accounts?select=id&name=eq.Test checking", { bearer: token })).json();
  const meta = (bigAlert) => fetch(`${GW}/auth/v1/admin/users/${userId}`, { method: "PUT", headers: { apikey: svc.serviceKey, authorization: `Bearer ${svc.serviceKey}`, "content-type": "application/json" },
    body: JSON.stringify({ user_metadata: { profile: { country: "US", currency: "USD", onboarding: "done" }, bigAlert } }) });
  const tick = async () => (await (await fetch(`${svc.siteUrl}/api/desktop/tick`, { method: "POST", headers: { "x-bagman-desktop-key": svc.desktopKey, "content-type": "application/json" }, body: JSON.stringify({ sync: false }) })).json());
  const { rows: [off] } = await q("insert into public.accounts (user_id, name, type, manual, current_balance, included) values ($1, 'Sample other checking', 'depository', true, 500, false) returning id", [userId]);
  // Synthetic rows: one purchase over the flag (pending), the monthly rent with its stream, a card payment, a charge on
  // a switched-off account, and a purchase under the flag.
  const ids = (await q(`insert into public.transactions (user_id, account_id, date, amount, name, merchant_name, category_id, manual, pending, ignored) values
      ($1, $2, $3, 263.40, 'SAMPLE OUTFITTERS', 'Sample Outfitters', $4, true, true, false),
      ($1, $2, $3, 1200, 'SAMPLE COURT APARTMENTS', 'Sample Court Apartments', $5, true, false, false),
      ($1, $2, $3, 640, 'SAMPLE CARD PAYMENT', null, $6, true, false, false),
      ($1, $7, $3, 380, 'SAMPLE ELECTRONICS', 'Sample Electronics', $4, true, false, false),
      ($1, $2, $3, 120, 'SAMPLE BOOKS', 'Sample Books', $4, true, false, false) returning id`, [userId, checking, today, shop, rent, pay, off.id])).rows.map((r) => r.id);
  const { rows: [rec] } = await q(`insert into public.recurring (user_id, account_id, plaid_stream_id, merchant_name, frequency, average_amount, last_date, next_date, is_income, status, active, cal_review)
    values ($1, $2, 'e2e-big-rent', 'Sample Court Apartments', 'MONTHLY', 1200, $3, $3, false, 'MATURE', true, 'yes') returning id`, [userId, checking, today]);
  try {
    assert.equal((await meta(null)).status, 200);
    const quiet = await tick();
    assert.equal(quiet.big, null, "off until you turn it on");

    assert.equal((await meta({ on: true, amount: 200, usual: false, skipCats: [], skipStores: [], since: today })).status, 200);
    const t = await tick();
    const names = (t.big?.hits ?? []).map((h) => h.title);
    assert.ok(names.some((n) => n === "$263.40 at Sample Outfitters (pending)"), JSON.stringify(t.big));
    for (const no of ["Sample Court", "SAMPLE CARD", "Sample Electronics", "Sample Books"]) assert.ok(!names.some((n) => n.includes(no)), `${no} must not fire: ${JSON.stringify(names)}`);
    const hit = t.big.hits.find((h) => h.title.includes("Sample Outfitters"));
    assert.equal(hit.body, "Over your $200 flag.");
    assert.equal(hit.pending, true);
    assert.equal(hit.path, "/transactions?q=Sample%20Outfitters");
    assert.match(t.big.budget, /^(Left this month after it: \$[\d,]+|That puts you \$[\d,]+ past what's left this month\.)/, "says whether the budget can take it");

    // Your exemptions: the store word silences it.
    assert.equal((await meta({ on: true, amount: 200, skipStores: ["sample outfitters"], since: today })).status, 200);
    assert.ok(!((await tick()).big?.hits ?? []).some((h) => h.title.includes("Sample Outfitters")));
    // Turned on from tomorrow: today's charge is history.
    const tomorrow = new Date(Date.parse(`${today}T00:00:00Z`) + 864e5).toISOString().slice(0, 10);
    assert.equal((await meta({ on: true, amount: 200, since: tomorrow })).status, 200);
    assert.ok(!((await tick()).big?.hits ?? []).some((h) => h.title.includes("Sample Outfitters")));
  } finally {
    await meta(null);
    await q("delete from public.recurring where id = $1", [rec.id]);
    await q("delete from public.transactions where id = any($1)", [ids]);
    await q("delete from public.accounts where id = $1", [off.id]);
  }
});

// Dec 21: Claude Code's login ran out on a user's PC and Bagman's assistant just stopped. The real tick, with a stand-in
// `claude` first on the server's PATH (through .env.local, which a restart picks up): signed out is reported with
// the exact command; signed back in, it's gone. Nothing of the person's (no token, no address) is in the answer.
test("0.5.0 sign-in check: a lapsed Claude Code login comes back from the tick with the command, and clears when fixed", { skip: !ready || process.platform === "win32" }, async () => {
  const fs = require("node:fs");
  const bin = mkdtempSync(join(tmpdir(), "bagman-fakecli-"));
  const state = join(bin, "logged-in");
  fs.writeFileSync(join(bin, "claude"), `#!/bin/sh\nif [ "$1 $2" = "auth status" ]; then\n  if [ -f "${state}" ]; then echo '{"loggedIn":true,"subscriptionType":"max"}'; else echo '{"loggedIn":false,"authMethod":"none"}'; fi\n  exit 0\nfi\nexit 1\n`);
  chmodSync(join(bin, "claude"), 0o755);
  const keyFile = join(dir, ".env.local");
  const had = existsSync(keyFile) ? fs.readFileSync(keyFile, "utf8") : null;
  const tick = async () => (await (await fetch(`${svc.siteUrl}/api/desktop/tick`, { method: "POST", headers: { "x-bagman-desktop-key": svc.desktopKey, "content-type": "application/json" }, body: JSON.stringify({ sync: false }) })).json());
  try {
    fs.writeFileSync(keyFile, `${had ?? ""}${had && !had.endsWith("\n") ? "\n" : ""}PATH=${bin}:${process.env.PATH}\n`);
    await svc.restartApp();
    const out = await tick();
    assert.ok(Array.isArray(out.signins), JSON.stringify(out.signins));
    const ai = out.signins.find((x) => x.key === "ai");
    assert.ok(ai, `signed out is reported: ${JSON.stringify(out.signins)}`);
    assert.equal(ai.title, "Bagman's assistant can't reach Claude");
    assert.match(ai.text, /`claude auth login`/);
    assert.equal(ai.path, "/settings#ai");
    assert.deepEqual(Object.keys(ai).sort(), ["key", "path", "text", "title"], "names and words only");

    fs.writeFileSync(state, "");
    const fixed = await tick();
    assert.ok(!fixed.signins.some((x) => x.key === "ai"), `signed in again: nothing to say: ${JSON.stringify(fixed.signins)}`);
  } finally {
    if (had === null) rmSync(keyFile, { force: true }); else fs.writeFileSync(keyFile, had);
    await svc.restartApp();
    rmSync(bin, { recursive: true, force: true });
  }
});

// Dec 21 Windows check: every start re-ran the migration table's DDL, so PostgREST reloaded its table list each time
// Bagman opened, and a request in that moment was told public.accounts doesn't exist. Opening with nothing to update
// now changes nothing, and the tables are there for the very first request.
test("0.5.0: opening Bagman with nothing to update doesn't make PostgREST reload, and the first request finds its tables", { skip: !ready }, async () => {
  const from = logs.length;
  await svc.restartApp();
  const during = logs.slice(from).join("\n");
  assert.doesNotMatch(during, /Received a schema cache reload message/, during.slice(-2000));
  assert.doesNotMatch(during, /database updated/);
  const first = await rest("/accounts?select=id", { bearer: token });
  assert.equal(first.status, 200, await first.clone().text());
});

// Amazon (Dec 23 ask): one order reaches the bank as several charges, and one box can hold two orders. The real tick
// against made-up Amazon mail and charges: each charge gets a receipt that says which order and box it was, a box no
// charge adds up to is left open with why, and a second run changes nothing.
test("0.5.1 Amazon: each charge is tied to its order and box; a box nothing adds up to is open, never guessed", { skip: !ready }, async () => {
  const q = (sql, args) => svc.pool.query(sql, args);
  // Amazon mail an earlier test read (its made-up lamp box) would be planned too: start clean.
  await q("delete from public.receipts where user_id = $1 and message_id like 'amz%'", [userId]);
  await q("delete from public.amazon_mail where user_id = $1", [userId]);
  const today = appToday();
  const ago = (n) => new Date(Date.parse(`${today}T12:00:00Z`) - n * 864e5).toISOString().slice(0, 10);
  const [{ id: checking }] = await (await rest("/accounts?select=id&name=eq.Test checking", { bearer: token })).json();
  const A = "111-0000001-0000001", B = "111-0000002-0000002", C = "111-0000003-0000003", D = "111-0000004-0000004";
  const mail = [
    ["sampleOrderA1", "order", ago(9), { orders: [{ order: A, total: 4010 }], label: "Sample Throws, Sample Notebooks" }],
    ["sampleShipA01", "ship", ago(9), { total: 1467, orders: [A], label: "Sample Supplements" }],
    ["sampleShipA02", "ship", ago(9), { total: 2543, orders: [A], label: "Sample Notebooks" }],
    ["sampleOrderBC", "order", ago(8), { orders: [{ order: B, total: 2611 }, { order: C, total: 3166 }], label: "Sample Mug, Sample Throw" }],
    ["sampleShipBC1", "ship", ago(8), { total: 5777, orders: [B, C], label: "Sample Mug, Sample Throw" }],
    ["sampleOrderD1", "order", ago(7), { orders: [{ order: D, total: 5000 }], label: "Sample Lamp" }],
    ["sampleShipD01", "ship", ago(7), { total: 5000, orders: [D], label: "Sample Lamp" }],
  ];
  for (const [id, kind, day, data] of mail) await q("insert into public.amazon_mail (user_id, message_id, kind, day, data) values ($1, $2, $3, $4, $5)", [userId, id, kind, day, data]);
  const ids = (await q(`insert into public.transactions (user_id, account_id, date, amount, name, manual, pending, ignored) values
      ($1, $2, $3, 14.67, 'AMAZON MARK* SAMPLE01 AMAZON.COM/WA', true, false, false),
      ($1, $2, $3, 25.43, 'AMAZON MARK* SAMPLE02 AMAZON.COM/WA', true, false, false),
      ($1, $2, $4, 26.11, 'AMAZON MARK* SAMPLE03 AMAZON.COM/WA', true, false, false),
      ($1, $2, $4, 31.66, 'AMAZON.COM', true, false, false),
      ($1, $2, $5, 35.00, 'AMAZON MARK* SAMPLE04 AMAZON.COM/WA', true, false, false),
      ($1, $2, $5, 31.66, 'Amazon Prime', true, false, false)
    returning id, amount::float8 as amount, name`, [userId, checking, ago(9), ago(8), ago(7)])).rows;
  const byAmount = (n, name = /AMAZON/) => ids.find((t) => t.amount === n && name.test(t.name)).id;
  const tick = async () => (await fetch(`${svc.siteUrl}/api/desktop/tick`, { method: "POST", headers: { "x-bagman-desktop-key": svc.desktopKey, "content-type": "application/json" }, body: JSON.stringify({}) })).json();
  const mine = async () => (await q("select message_id, amount::float8 as amount, transaction_id, matched, note, order_ref from public.receipts where user_id = $1 and message_id like 'amz%' order by amount", [userId])).rows;
  try {
    await tick();
    const got = await mine();
    const linked = got.filter((r) => r.transaction_id);
    assert.deepEqual(linked.map((r) => [r.amount, r.transaction_id]).sort(), [[14.67, byAmount(14.67)], [25.43, byAmount(25.43)], [26.11, byAmount(26.11)], [31.66, byAmount(31.66, /^AMAZON\.COM$/)]].sort(), JSON.stringify(got));
    assert.ok(linked.every((r) => r.matched === "auto"));
    assert.match(linked.find((r) => r.amount === 14.67).note, /^Amazon: Sample Supplements\. Part of order 111-0000001-0000001 \(\$40\.10\), sent in more than one box\./);
    assert.match(linked.find((r) => r.amount === 26.11).note, /This charge is order 111-0000002-0000002 \(\$26\.11\); the box held 2 orders \(\$57\.77\)/);
    assert.ok(!linked.some((r) => r.transaction_id === byAmount(31.66, /Prime/)), "Prime is never an Amazon box, even at the same amount");
    // The $50 lamp: only a $35 Amazon charge that week. Open, with why; the $35 isn't claimed.
    const open = got.filter((r) => !r.transaction_id);
    assert.equal(open.length, 1);
    assert.equal(open[0].amount, 50);
    assert.equal(open[0].matched, "none");
    assert.match(open[0].note, /No Amazon charge adds up to \$50\.00\. A gift card, points, another card or Affirm/);
    // The receipt shows on its charge in the app, the same way any receipt does.
    const seen = await (await rest(`/receipts?select=note,transaction_id&transaction_id=eq.${byAmount(25.43)}`, { bearer: token })).json();
    assert.equal(seen.length, 1);
    // A second run changes nothing.
    await tick();
    assert.deepEqual(await mine(), got);
    // You pick the $35 for the lamp by hand: it stays yours, and the matcher never moves it.
    await q("update public.receipts set transaction_id = $1, matched = 'hand' where message_id = $2", [byAmount(35), open[0].message_id]);
    await tick();
    const after = await mine();
    assert.equal(after.find((r) => r.message_id === open[0].message_id).transaction_id, byAmount(35));
    assert.equal(after.length, got.length);
    // The plain receipt finder never matches the matcher's own receipts (so nothing is counted twice).
    const generic = (await q("select count(*)::int n from public.receipts where user_id = $1 and message_id like 'amz%' and matched = 'auto' and transaction_id = $2", [userId, byAmount(35)])).rows[0].n;
    assert.equal(generic, 0);
  } finally {
    await q("delete from public.receipts where user_id = $1 and message_id like 'amz%'", [userId]);
    await q("delete from public.amazon_mail where user_id = $1", [userId]);
    await q("delete from public.transactions where id = any($1)", [ids.map((t) => t.id)]);
  }
});

// 0.5.2 review: a switched-off account (Include in totals off) is never the person's money, anywhere. Synthetic: a
// family member's checking and brokerage linked in the same Bagman and switched off. Its balance, a loan payment out of
// it, a holding in it and charges on it that a receipt or an Amazon box would fit: none of it counts.
const ago = (n) => new Date(Date.parse(`${appToday()}T12:00:00Z`) - n * 864e5).toISOString().slice(0, 10);
const uploadReceipt = (fields) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) f.append(k, v);
  f.append("file", new Blob([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 5, 2, 0, 1])], { type: "image/png" }), "r.png");
  return fetch(`${svc.siteUrl}/api/receipts/upload`, { method: "POST", headers: { cookie: jar, origin: svc.siteUrl }, body: f });
};
const tickNow = async () => (await fetch(`${svc.siteUrl}/api/desktop/tick`, { method: "POST", headers: { "x-bagman-desktop-key": svc.desktopKey, "content-type": "application/json" }, body: JSON.stringify({ sync: false }) })).json();

test("0.5.2 a switched-off account counts nowhere: not a fund, not a loan payment, not a holding, not a receipt's or an Amazon box's charge", { skip: !ready }, async () => {
  const q = (sql, args) => svc.pool.query(sql, args);
  const made = { accounts: [], mail: [] };
  // Every leak is checked and listed, not only the first, so one run says all that's still wrong.
  const wrong = [];
  const check = async (what, fn) => { try { await fn(); } catch (e) { wrong.push(`${what}: ${String(e.message).split("\n")[0]}`); } };
  try {
    const off = (await q("insert into public.accounts (user_id, name, type, subtype, manual, plaid_account_id, current_balance, included) values ($1, 'Sample other checking 52', 'depository', 'checking', false, 'e2e-052-off', 500, false) returning id", [userId])).rows[0].id;
    const offInvest = (await q("insert into public.accounts (user_id, name, type, subtype, manual, plaid_account_id, current_balance, included) values ($1, 'Sample other brokerage 52', 'investment', 'brokerage', false, 'e2e-052-inv', 9000, false) returning id", [userId])).rows[0].id;
    const own = (await q("insert into public.accounts (user_id, name, type, subtype, manual, plaid_account_id, current_balance) values ($1, 'Sample own checking 52', 'depository', 'checking', false, 'e2e-052-own', 300) returning id", [userId])).rows[0].id;
    const loan = (await q(`insert into public.accounts (user_id, name, type, manual, current_balance, owed_as_of, pay_match, pay_amount, debt_payment, included)
      values ($1, 'Sample lender loan', 'loan', true, 600, '2026-01-01', 'samplelend', 75, 75, true) returning id`, [userId])).rows[0].id;
    made.accounts.push(off, offInvest, own, loan);
    const txn = async (acct, pid, date, amount, name) => (await q("insert into public.transactions (user_id, account_id, plaid_transaction_id, date, amount, name) values ($1, $2, $3, $4, $5, $6) returning id", [userId, acct, pid, date, amount, name])).rows[0].id;
    // His own payments (70 and 38 days ago), a switched-off account's payment that 0.5.0 already tied to the loan (45
    // days ago; it also kept his own payment 7 days later from matching), and a new one from it (5 days ago).
    const ownA = await txn(own, "e2e-052-a", ago(70), 75, "SAMPLELEND PMT A");
    const oldOff = await txn(off, "e2e-052-b1", ago(45), 75, "SAMPLELEND PMT B");
    const ownC = await txn(own, "e2e-052-c", ago(38), 75, "SAMPLELEND PMT C");
    const newOff = await txn(off, "e2e-052-b2", ago(5), 75, "SAMPLELEND PMT D");
    await q("insert into public.loan_payments (transaction_id, account_id, user_id) values ($1, $2, $3)", [oldOff, loan, userId]);
    // A fund made while the account was switched on (as 0.5.1 allowed); then it was switched off.
    await q("update public.accounts set included = true where id = $1", [off]);
    const fund = (await q("insert into public.funds (user_id, name, target, saved, account_id) values ($1, 'Sample roof fund', 1000, 0, $2) returning id", [userId, off])).rows[0].id;
    await q("update public.accounts set included = false where id = $1", [off]);
    await q("insert into public.holdings (user_id, account_id, security_id, name, ticker, type, quantity, price, value, cost_basis) values ($1, $2, 'e2e-052-sec', 'Sample Index Fund', 'SMPX', 'etf', 100, 90, 9000, 7000)", [userId, offInvest]);
    // A charge on the switched-off checking that a receipt and an Amazon box would both fit.
    const florist = await txn(off, "e2e-052-f", ago(5), 27.4, "SAMPLE FLORIST 52");
    const amz = await txn(off, "e2e-052-z", ago(4), 31.2, "AMAZON MARK* SAMPLE52 AMAZON.COM/WA");
    for (const [id, kind, data] of [["sampleOrder052", "order", { orders: [{ order: "111-0000052-0000052", total: 3120 }], label: "Sample Candle" }], ["sampleShip0052", "ship", { total: 3120, orders: ["111-0000052-0000052"], label: "Sample Candle" }]]) {
      await q("insert into public.amazon_mail (user_id, message_id, kind, day, data) values ($1, $2, $3, $4, $5)", [userId, id, kind, ago(5), data]);
      made.mail.push(id);
    }

    // Debt: opening the page links new bank payments.
    const debt = await page("/debt");
    const links = async () => Object.fromEntries((await q("select transaction_id, account_id from public.loan_payments where transaction_id = any($1)", [[ownA, oldOff, ownC, newOff]])).rows.map((r) => [r.transaction_id, r.account_id]));
    const owed = async () => Number((await q("select public.balance(a) b from public.accounts a where id = $1", [loan])).rows[0].b);
    await check("loan links", async () => assert.deepEqual(await links(), { [ownA]: loan, [oldOff]: loan, [ownC]: loan },
      "his own payments are linked; the switched-off account's new one isn't, and the old link stays as it was (no data changed)"));
    await check("loan owed", async () => assert.equal(await owed(), 450, "only his own two payments lower what's owed: $600 - $150"));
    // The old link is shown with why it doesn't count and a way to take it off; switched-off payments aren't offered.
    await check("debt page old link", () => assert.match(debt, /SAMPLELEND PMT B[\s\S]{0,300}switched off/, "the old link says it's from a switched-off account"));
    const picks = debt.includes("Link a bank payment by hand") ? debt.slice(debt.indexOf("Link a bank payment by hand")) : "";
    await check("debt page picks", () => assert.doesNotMatch(picks.slice(0, picks.indexOf("</select>")), /SAMPLELEND PMT (B|D)/, "a switched-off account's payments aren't offered"));
    const link = (t, account) => rest("/rpc/link_loan_payment", { method: "POST", bearer: token, body: JSON.stringify({ txn: t, account }) });
    await check("link by hand refused", async () => {
      const refused = await link(newOff, loan);
      assert.ok(refused.status >= 400, `linking a switched-off payment by hand is refused (${refused.status})`);
      assert.match(await refused.text(), /switched off/);
    });
    // He takes the old link off: it's kept as "not a loan payment", so it isn't matched again.
    await check("unlink", async () => {
      assert.equal((await link(oldOff, null)).status, 204);
      assert.equal((await links())[oldOff], null);
    });

    // Funds: the fund points at the switched-off account. It counts $0 and says why; a new one can't pick it.
    const funds = await page("/funds");
    const row = funds.slice(funds.indexOf("Sample roof fund"), funds.indexOf("Sample roof fund") + 2000);
    await check("fund counts $0", () => assert.match(row, /font-medium">\$0<\/span> <span class="text-muted">of \$1,000/, "the switched-off balance doesn't count"));
    await check("fund says why", () => assert.match(row, /Sample other checking 52 is switched off/));
    await check("fund account list", () => assert.doesNotMatch(funds, /<option value="[^"]+">Sample other checking 52/, "not offered as an account to count"));
    await check("fund.add refused", async () => {
      const add = await act({ action: "fund.add", args: { name: "Sample porch fund", target: 400, account: "Sample other checking 52" }, by: "ai" });
      assert.equal(add.status, 400);
      assert.match((await add.json()).error, /switched off/);
    });

    // Holdings: out of every reader's filter (Ask Bagman's lists, the plan).
    await check("holding tracked", async () => assert.deepEqual(await (await rest("/holdings?select=name,tracked&security_id=eq.e2e-052-sec", { bearer: token })).json(), [{ name: "Sample Index Fund", tracked: false }]));

    // Receipts: the only charge that fits is on the switched-off account, so nothing is matched.
    const up = await uploadReceipt({ merchant: "Sample Florist", amount: "$27.40", date: ago(6) });
    assert.equal(up.status, 200, await up.clone().text());
    await check("receipt", async () => assert.equal((await up.json()).matched, false, "a receipt never pins on a switched-off account's charge"));
    await tickNow();
    await check("amazon box", async () => assert.deepEqual((await q("select transaction_id, matched from public.receipts where user_id = $1 and message_id like 'amz%' and amount = 31.2", [userId])).rows, [{ transaction_id: null, matched: "none" }], "the Amazon box stays open"));
    await check("no receipt on its charges", async () => assert.equal((await q("select count(*)::int n from public.receipts where transaction_id = any($1)", [[florist, amz]])).rows[0].n, 0));

    // Transactions and the CSV still show its rows, each marked as switched off.
    await check("list marker", async () => assert.match(await page("/transactions?q=SAMPLE+FLORIST"), /Sample Florist[^<]*<\/div>[\s\S]{0,400}>Switched off</i));
    await check("csv marker", async () => {
      const csv = (await (await fetch(`${svc.siteUrl}/api/transactions/export?q=SAMPLE+FLORIST`, { headers: { cookie: jar } })).text()).replace(/^\uFEFF/, "").trim().split("\r\n");
      assert.equal(csv.length, 2, csv.join("\n"));
      assert.match(csv[1], /SAMPLE FLORIST 52.*,yes$/);
    });

    // Counter-example: switched back on, the same rows count again.
    await q("update public.accounts set included = true where id = any($1)", [[off, offInvest]]);
    await q("update public.loan_payments set account_id = $1 where transaction_id = $2", [loan, oldOff]);
    await check("on: loan", async () => assert.equal(await owed(), 375, "a link from a switched-on account counts"));
    await check("on: fund", async () => assert.match(await page("/funds"), /font-medium">\$500<\/span> <span class="text-muted">of \$1,000/));
    // The investment readers' filter (cash.ts, data.ts) is one PostgREST takes.
    await check("investment filter", async () => assert.equal((await rest("/investment_transactions?select=date,account:accounts!inner(included)&account.included=eq.true&limit=1", { bearer: token })).status, 200));
    await check("on: holding", async () => assert.deepEqual(await (await rest("/holdings?select=tracked&security_id=eq.e2e-052-sec", { bearer: token })).json(), [{ tracked: true }]));
    await q("delete from public.funds where id = $1", [fund]);
    assert.deepEqual(wrong, []);
  } finally {
    await q("delete from public.receipts where user_id = $1 and (message_id like 'amz%' or merchant = 'Sample Florist')", [userId]);
    if (made.mail.length) await q("delete from public.amazon_mail where user_id = $1 and message_id = any($2)", [userId, made.mail]);
    await q("delete from public.funds where user_id = $1 and name like 'Sample %fund'", [userId]);
    if (made.accounts.length) await q("delete from public.accounts where id = any($1)", [made.accounts]);
  }
});

// PostgREST sends at most 1,000 rows a request (db-max-rows), with no error past that. With more than 1,000 charges in
// the window, the receipt matcher, the Amazon matcher and Left this month's card spending must still see every one.
test("0.5.2 past 1,000 rows: the receipt and Amazon matchers find the charge, and a card's spending counts every charge", { skip: !ready }, async () => {
  const q = (sql, args) => svc.pool.query(sql, args);
  const [{ id: checking }] = await (await rest("/accounts?select=id&name=eq.Test checking", { bearer: token })).json();
  const made = { accounts: [], txns: [], mail: [] };
  const wrong = [];
  const check = async (what, fn) => { try { await fn(); } catch (e) { wrong.push(`${what}: ${String(e.message).split("\n")[0]}`); } };
  try {
    // 1,100 small charges 3 to 5 days ago, inserted first, and the two that fit, older (8 and 6 days ago) and inserted
    // last: the first 1,000 in insertion order or newest first (the user_id, date desc index) leave both out.
    made.txns.push(...(await q(`insert into public.transactions (user_id, account_id, date, amount, name, manual, pending, ignored)
      select $1, $2, ($3::date + (i % 3)), 1 + (i % 900) / 100.0, 'SAMPLE FILLER ' || i, true, false, false from generate_series(1, 1100) i returning id`, [userId, checking, ago(5)])).rows.map((r) => r.id));
    made.txns.push(...(await q(`insert into public.transactions (user_id, account_id, date, amount, name, manual, pending, ignored) values
      ($1, $2, $3, 43.21, 'SAMPLE HARDWARE 1K', true, false, false), ($1, $2, $4, 65.43, 'AMAZON MARK* SAMPLE1K AMAZON.COM/WA', true, false, false) returning id`, [userId, checking, ago(8), ago(6)])).rows.map((r) => r.id));
    const [hardware, amazon] = made.txns.slice(-2);
    for (const [id, kind, data] of [["sampleOrder1K", "order", { orders: [{ order: "111-0001000-0001000", total: 6543 }], label: "Sample Kettle" }], ["sampleShip01K", "ship", { total: 6543, orders: ["111-0001000-0001000"], label: "Sample Kettle" }]]) {
      await q("insert into public.amazon_mail (user_id, message_id, kind, day, data) values ($1, $2, $3, $4, $5)", [userId, id, kind, ago(5), data]);
      made.mail.push(id);
    }
    const up = await uploadReceipt({ merchant: "Sample Hardware", amount: "$43.21", date: ago(6) });
    assert.equal(up.status, 200, await up.clone().text());
    const [r] = (await q("select transaction_id from public.receipts where user_id = $1 and merchant = 'Sample Hardware'", [userId])).rows;
    await check("receipt", () => assert.equal(r.transaction_id, hardware, "the receipt finds its charge past the first 1,000"));
    await tickNow();
    const [box] = (await q("select transaction_id from public.receipts where user_id = $1 and message_id like 'amz%' and amount = 65.43", [userId])).rows;
    await check("amazon", () => assert.equal(box?.transaction_id, amazon, "the Amazon box finds its charge past the first 1,000"));

    // A card with 1,100 one-dollar charges today: Left this month takes off $1,100, not $1,000.
    const card = (await q("insert into public.accounts (user_id, name, type, manual, current_balance) values ($1, 'Sample filler card', 'credit', true, 0) returning id", [userId])).rows[0].id;
    made.accounts.push(card);
    const before = (await tickNow()).left;
    await q(`insert into public.transactions (user_id, account_id, date, amount, name, manual, pending, ignored)
      select $1, $2, $3::date, 1, 'SAMPLE CARD FILLER ' || i, true, false, false from generate_series(1, 1100) i`, [userId, card, appToday()]);
    const after = (await tickNow()).left;
    await check("left this month", () => assert.equal(Math.round((after.cards - before.cards) * 100) / 100, 1100, `card spending ${before.cards} -> ${after.cards}`));
    assert.deepEqual(wrong, []);
  } finally {
    await q("delete from public.receipts where user_id = $1 and (message_id like 'amz%' or merchant = 'Sample Hardware')", [userId]);
    if (made.mail.length) await q("delete from public.amazon_mail where user_id = $1 and message_id = any($2)", [userId, made.mail]);
    if (made.txns.length) await q("delete from public.transactions where id = any($1)", [made.txns]);
    if (made.accounts.length) await q("delete from public.accounts where id = any($1)", [made.accounts]);
  }
});

test("a bank that went quiet: the tick and Accounts say so in plain words, once activity is back it's gone", { skip: !ready }, async () => {
  const q = (sql, args) => svc.pool.query(sql, args);
  const tick = async () => (await (await fetch(`${svc.siteUrl}/api/desktop/tick`, { method: "POST", headers: { "x-bagman-desktop-key": svc.desktopKey, "content-type": "application/json" }, body: JSON.stringify({ sync: false }) })).json());
  const items = [];
  try {
    // A connection a year old that synced an hour ago; its checking account posted every weekday until 20 days ago.
    const item = (await q("insert into public.plaid_items (user_id, plaid_item_id, access_token, institution_name, status, created_at, last_synced_at) values ($1, 'e2e-quiet', 'access-sandbox-not-real', 'Sample Quiet Bank', 'ok', now() - interval '1 year', now() - interval '1 hour') returning id", [userId])).rows[0].id;
    items.push(item);
    const acct = (await q("insert into public.accounts (user_id, item_id, plaid_account_id, name, mask, type, subtype, current_balance) values ($1, $2, 'e2e-quiet-acct', 'Quiet checking', '0042', 'depository', 'checking', 500) returning id", [userId, item])).rows[0].id;
    await q(`insert into public.transactions (user_id, account_id, plaid_transaction_id, date, amount, name)
      select $1, $2, 'e2e-quiet-' || d::date, d::date, 12.5, 'SAMPLE CAFE' from generate_series(current_date - 200, current_date - 20, interval '1 day') d
      where extract(isodow from d) < 6`, [userId, acct]);
    // A second connection that stopped syncing 30 hours ago while the first kept going.
    items.push((await q("insert into public.plaid_items (user_id, plaid_item_id, access_token, institution_name, status, created_at, last_synced_at) values ($1, 'e2e-quiet-2', 'access-sandbox-not-real', 'Sample Lagging Bank', 'ok', now() - interval '1 year', now() - interval '30 hours') returning id", [userId])).rows[0].id);

    const t = await tick();
    const mine = (t.quiet ?? []).filter((x) => /Sample (Quiet|Lagging) Bank/.test(x.bank));
    assert.equal(mine.length, 2, JSON.stringify(t.quiet));
    const a = mine.find((x) => x.kind === "account");
    assert.match(a.text, /^Sample Quiet Bank · Quiet checking ··0042: nothing new for \d+ business days; it usually shows something every business day\. Open the bank's site to check, or reconnect\.$/);
    assert.ok(a.days >= 10, `${a.days} business days`);
    assert.match(mine.find((x) => x.kind === "item").text, /^Sample Lagging Bank: hasn't synced since .+, while your other banks have\./);
    assert.doesNotMatch(JSON.stringify(t.quiet), /access-sandbox|e2e-quiet-acct/, "words only, no tokens or bank ids");
    const page = await (await fetch(`${svc.siteUrl}/accounts`, { headers: { cookie: jar } })).text();
    assert.match(page, /id="quiet"/);
    assert.match(page, /Quiet checking ··0042: nothing new for/);

    // Something came in: the account isn't quiet any more. Switched off: never judged.
    await q("insert into public.transactions (user_id, account_id, plaid_transaction_id, date, amount, name) values ($1, $2, 'e2e-quiet-back', current_date - 1, 3, 'SAMPLE CAFE')", [userId, acct]);
    assert.equal((await tick()).quiet.filter((x) => x.bank === "Sample Quiet Bank").length, 0);
    await q("delete from public.transactions where plaid_transaction_id = 'e2e-quiet-back'");
    await q("update public.accounts set included = false where id = $1", [acct]);
    assert.equal((await tick()).quiet.filter((x) => x.bank === "Sample Quiet Bank").length, 0, "a switched-off account");
  } finally {
    if (items.length) await q("delete from public.plaid_items where id = any($1)", [items]); // accounts and rows go with it
  }
});
