// The built desktop server end to end, minus PostgREST: own Postgres, sign-in service, gateway, Bagman's server.
// Checks it starts, brings its own tables in, signs in by itself, and refuses without the per-launch key.
// Skipped when desktop/app-server hasn't been built (npm run prepare-app).
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { mkdtempSync, rmSync, chmodSync, existsSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const http = require("node:http");
const { startDb } = require("../lib/db.cjs");
const { createAuth } = require("../lib/auth.cjs");
const { createGateway } = require("../lib/gateway.cjs");
const { startNext, waitHttp } = require("../lib/next-server.cjs");
const { GATEWAY_PORT, PLACEHOLDER_KEY } = require("../lib/services.cjs");
const jwt = require("../lib/jwt.cjs");
const { holdGateway } = require("./fixtures/gateway-lock.cjs");

const appDir = join(__dirname, "..", "app-server");
const built = existsSync(join(appDir, "server.js"));
const SECRET = "app-test-secret-" + "y".repeat(40);
const KEY = "k".repeat(43);
let dir, db, gw, child, stub, site, release, logs = [];

before(async () => {
  if (!built) return;
  dir = mkdtempSync(join(tmpdir(), "bagman-app-"));
  chmodSync(dir, 0o777);
  db = await startDb({ dir: join(dir, "db"), port: 54396, password: "pw-app", authenticatorPassword: "auth-pw" });
  // Stands in for PostgREST: answers every data call with an empty list.
  stub = http.createServer((req, res) => { res.writeHead(200, { "content-type": "application/json" }); res.end(req.method === "GET" ? "[]" : "null"); });
  await new Promise((r) => stub.listen(54397, "127.0.0.1", r));
  site = "http://127.0.0.1:3299";
  const anonKey = jwt.apiKey("anon", SECRET), serviceKey = jwt.apiKey("service_role", SECRET);
  release = await holdGateway(); // the other files that run the built server want this port too
  gw = createGateway({ port: GATEWAY_PORT, origins: () => [site], placeholder: PLACEHOLDER_KEY, anonKey, serviceKey, auth: createAuth({ pool: db.pool, secret: SECRET, siteUrl: site }), rest: "http://127.0.0.1:54397" });
  await gw.listen();
  child = startNext({
    execPath: process.execPath, appDir, port: 3299, onLog: (m) => logs.push(m),
    env: { BAGMAN_DATA_DIR: dir, BAGMAN_DESKTOP_KEY: KEY, SUPABASE_SERVICE_ROLE_KEY: serviceKey, SUPABASE_DB_URL: db.url,
      NEXT_PUBLIC_SUPABASE_URL: `http://127.0.0.1:${GATEWAY_PORT}`, NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: PLACEHOLDER_KEY },
  });
  assert.ok(await waitHttp(`${site}/api/setup/first-run`, 90000), logs.join("\n"));
});
after(async () => {
  child?.kill();
  await gw?.close();
  await new Promise((r) => (stub ? stub.close(r) : r()));
  await db?.stop();
  release?.();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

test("Bagman's server brings in all its tables on first start", { skip: !built }, async () => {
  const want = require("node:fs").readdirSync(join(appDir, "supabase", "migrations")).filter((f) => f.endsWith(".sql")).length;
  let n = 0;
  for (let i = 0; i < 60 && n < want; i++) {
    n = (await db.pool.query("select count(*)::int n from public.schema_migrations").catch(() => ({ rows: [{ n: 0 }] }))).rows[0].n;
    if (n < want) await new Promise((r) => setTimeout(r, 500));
  }
  assert.equal(n, want, logs.join("\n"));
});

test("the sign-in route refuses without the per-launch key", { skip: !built }, async () => {
  const r = await fetch(`${site}/auth/desktop?k=wrong&next=/`, { redirect: "manual" });
  assert.equal(r.status, 403);
});

test("the sign-in route signs in by itself and goes on to the page asked for", { skip: !built }, async () => {
  const r = await fetch(`${site}/auth/desktop?k=${KEY}&next=/calendar`, { redirect: "manual" });
  assert.equal(r.status, 303, logs.slice(-20).join("\n"));
  assert.equal(new URL(r.headers.get("location"), site).pathname, "/calendar");
  const cookies = r.headers.getSetCookie();
  assert.ok(cookies.some((c) => /^sb-127-auth-token/.test(c)), cookies.join("\n"));
  const users = (await db.pool.query("select email from auth.users")).rows;
  assert.equal(users.length, 1);
  // a page that needs a sign-in now opens instead of going to /login
  const jar = cookies.map((c) => c.split(";")[0]).join("; ");
  const page = await fetch(`${site}/settings`, { headers: { cookie: jar }, redirect: "manual" });
  assert.notEqual(page.headers.get("location")?.includes("/login"), true, `status ${page.status}`);
  // an outside page can't use the gateway, even signed in
  const foreign = await fetch(`http://127.0.0.1:${GATEWAY_PORT}/auth/v1/user`, { headers: { origin: "https://evil.example", apikey: PLACEHOLDER_KEY } });
  assert.equal(foreign.status, 403);
});

test("an off-site next= is ignored", { skip: !built }, async () => {
  const r = await fetch(`${site}/auth/desktop?k=${KEY}&next=//evil.example/x`, { redirect: "manual" });
  const loc = new URL(r.headers.get("location"), site);
  assert.equal(loc.origin, site);
});

test("background sync needs the per-launch key", { skip: !built }, async () => {
  const bad = await fetch(`${site}/api/desktop/tick`, { method: "POST", headers: { "x-bagman-desktop-key": "nope", "content-type": "application/json" }, body: "{}" });
  assert.equal(bad.status, 403);
  const ok = await fetch(`${site}/api/desktop/tick`, { method: "POST", headers: { "x-bagman-desktop-key": KEY, "content-type": "application/json" }, body: JSON.stringify({ sync: false, tz: "America/New_York" }) });
  const body = await ok.json().catch(() => null);
  assert.equal(ok.status, 200, JSON.stringify(body) + logs.slice(-15).join("\n"));
  assert.ok(Array.isArray(body.due));
});
