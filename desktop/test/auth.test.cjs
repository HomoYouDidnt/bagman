// Starts the app's own Postgres, the sign-in service and the gateway, then drives them with supabase-js,
// the same client Bagman uses. A throwaway user only.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { mkdtempSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { createRequire } = require("node:module");
const { startDb } = require("../lib/db.cjs");
const { createAuth } = require("../lib/auth.cjs");
const { createGateway } = require("../lib/gateway.cjs");
const jwt = require("../lib/jwt.cjs");

const appRequire = createRequire(join(__dirname, "..", "..", "package.json"));
const { createClient } = appRequire("@supabase/supabase-js");

const PLACEHOLDER = "sb_publishable_bagmandesktop_placeholder";
const SECRET = "test-secret-" + "x".repeat(40);
const anonKey = jwt.apiKey("anon", SECRET);
const serviceKey = jwt.apiKey("service_role", SECRET);
let dir, db, gw, base;
const GW_PORT = 54391;

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "bagman-db-"));
  require("node:fs").chmodSync(dir, 0o777); // the cloud runs as root, and Postgres runs as its own user there
  db = await startDb({ dir: join(dir, "db"), port: 54392, password: "pw-" + Date.now(), authenticatorPassword: "auth-pw" });
  const auth = createAuth({ pool: db.pool, secret: SECRET, siteUrl: "http://127.0.0.1:3210" });
  gw = createGateway({ port: GW_PORT, origins: () => ["http://127.0.0.1:3210"], placeholder: PLACEHOLDER, anonKey, serviceKey, auth, rest: "http://127.0.0.1:1" });
  await gw.listen();
  base = `http://127.0.0.1:${GW_PORT}`;
});
after(async () => {
  await gw?.close();
  await db?.stop();
  rmSync(dir, { recursive: true, force: true });
});

const opts = { auth: { persistSession: false, autoRefreshToken: false } };

test("no key, wrong key and foreign pages are refused", async () => {
  assert.equal((await fetch(`${base}/auth/v1/settings`)).status, 401);
  assert.equal((await fetch(`${base}/auth/v1/settings`, { headers: { apikey: "nope" } })).status, 401);
  assert.equal((await fetch(`${base}/auth/v1/settings`, { headers: { apikey: PLACEHOLDER, origin: "https://evil.example" } })).status, 403);
  const ok = await fetch(`${base}/auth/v1/settings`, { headers: { apikey: PLACEHOLDER, origin: "http://127.0.0.1:3210" } });
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get("access-control-allow-origin"), "http://127.0.0.1:3210");
});

test("admin calls need the service key", async () => {
  const pub = createClient(base, PLACEHOLDER, opts);
  const { error } = await pub.auth.admin.listUsers();
  assert.ok(error);
});

test("desktop sign-in: create user, one-time link, session, user, metadata, refresh, sign out", async () => {
  const admin = createClient(base, serviceKey, opts);
  const { data: created, error: e1 } = await admin.auth.admin.createUser({ email: "me@bagman.test", email_confirm: true });
  assert.equal(e1, null);
  assert.equal(created.user.email, "me@bagman.test");
  const dup = await admin.auth.admin.createUser({ email: "ME@bagman.test", email_confirm: true });
  assert.equal(dup.error?.code, "email_exists");

  const { data: listed } = await admin.auth.admin.listUsers();
  assert.equal(listed.users.length, 1);

  const { data: link, error: e2 } = await admin.auth.admin.generateLink({ type: "magiclink", email: "me@bagman.test" });
  assert.equal(e2, null);
  assert.ok(link.properties.hashed_token);
  assert.equal(link.user.id, created.user.id);

  const pub = createClient(base, PLACEHOLDER, opts);
  const { data: s, error: e3 } = await pub.auth.verifyOtp({ token_hash: link.properties.hashed_token, type: "magiclink" });
  assert.equal(e3, null);
  assert.equal(s.user.id, created.user.id);
  assert.ok(s.session.access_token && s.session.refresh_token);
  // used once
  const again = await createClient(base, PLACEHOLDER, opts).auth.verifyOtp({ token_hash: link.properties.hashed_token, type: "magiclink" });
  assert.equal(again.error?.code, "otp_expired");

  const claims = jwt.verify(s.session.access_token, SECRET);
  assert.equal(claims.role, "authenticated");
  assert.equal(claims.sub, created.user.id);
  assert.equal(claims.email, "me@bagman.test");

  const { data: g, error: e4 } = await pub.auth.getUser();
  assert.equal(e4, null);
  assert.equal(g.user.email, "me@bagman.test");
  const { data: c, error: e5 } = await pub.auth.getClaims();
  assert.equal(e5, null);
  assert.equal(c.claims.sub, created.user.id);

  const { data: u, error: e6 } = await pub.auth.updateUser({ data: { profile: { country: "US", currency: "USD" }, name: "Alex" } });
  assert.equal(e6, null);
  assert.deepEqual(u.user.user_metadata, { profile: { country: "US", currency: "USD" }, name: "Alex" });
  await pub.auth.updateUser({ data: { name: null } });
  const row = (await db.pool.query("select raw_user_meta_data from auth.users where id = $1", [created.user.id])).rows[0];
  assert.deepEqual(row.raw_user_meta_data, { profile: { country: "US", currency: "USD" } });

  const { data: r, error: e7 } = await pub.auth.refreshSession();
  assert.equal(e7, null);
  assert.notEqual(r.session.refresh_token, s.session.refresh_token);
  // the old refresh token works again only within a few seconds (two tabs at once)
  const twin = await createClient(base, PLACEHOLDER, opts).auth.refreshSession({ refresh_token: s.session.refresh_token });
  assert.equal(twin.error, null);

  const { error: e8 } = await pub.auth.signOut();
  assert.equal(e8, null);
  const after = await fetch(`${base}/auth/v1/user`, { headers: { apikey: PLACEHOLDER, authorization: `Bearer ${r.session.access_token}` } });
  assert.equal(after.status, 403);

  const { error: e9 } = await admin.auth.admin.updateUserById(created.user.id, { user_metadata: { profile: { country: "GB" } } });
  assert.equal(e9, null);
  const { error: e10 } = await admin.auth.admin.deleteUser(created.user.id);
  assert.equal(e10, null);
  assert.equal((await admin.auth.admin.listUsers()).data.users.length, 0);
});

test("email codes aren't sent on the desktop", async () => {
  const pub = createClient(base, PLACEHOLDER, opts);
  const { error } = await pub.auth.signInWithOtp({ email: "x@bagman.test" });
  assert.equal(error?.code, "otp_disabled");
});

test("auth.uid() reads PostgREST's token claims", async () => {
  const c = await db.pool.connect();
  try {
    await c.query("begin");
    await c.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: "11111111-1111-1111-1111-111111111111", role: "authenticated", email: "a@b.c" })]);
    const { rows } = await c.query("select auth.uid()::text as uid, auth.role() as role, auth.jwt() ->> 'email' as email");
    assert.deepEqual(rows[0], { uid: "11111111-1111-1111-1111-111111111111", role: "authenticated", email: "a@b.c" });
    await c.query("rollback");
  } finally {
    c.release();
  }
});
