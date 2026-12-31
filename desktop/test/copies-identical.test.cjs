// 0059: one charge counts once, and two real charges stay two. Attacks on the copy matching: identical charges,
// statements imported twice or re-exported, re-syncs, the review flow, rows the person owns, and deletes.
// All data here is made up.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { mkdtempSync, rmSync, chmodSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { execFileSync } = require("node:child_process");
const { randomUUID } = require("node:crypto");
const { startDb } = require("../lib/db.cjs");

const root = join(__dirname, "..", "..");
let dir, db;
before(async () => {
  dir = mkdtempSync(join(tmpdir(), "bagman-copies-"));
  chmodSync(dir, 0o777);
  db = await startDb({ dir: join(dir, "db"), port: 54472, password: "pw-copies", authenticatorPassword: "auth-pw" });
  execFileSync(process.execPath, ["desktop/test/fixtures/run-migrations.mjs"], { cwd: root, env: { ...process.env, SUPABASE_DB_URL: db.url }, encoding: "utf8" });
});
after(async () => {
  await db?.stop();
  rmSync(dir, { recursive: true, force: true });
});

const q = (sql, args) => db.pool.query(sql, args);
let seq = 0;
const D = (day) => `2026-11-${String(day).padStart(2, "0")}`;

async function person() {
  const u = randomUUID();
  await q("insert into auth.users (id, email) values ($1, $2)", [u, `p${++seq}@bagman.test`]);
  return u;
}
async function account(u, { manual = false, name = "Checking" } = {}) {
  return (await q("insert into public.accounts (user_id, name, type, manual) values ($1, $2, 'depository', $3) returning id", [u, name, manual])).rows[0].id;
}

// As the signed-in person, in one committed transaction (how the app's own reads, imports and answers run).
async function asUser(u, fn) {
  const c = await db.pool.connect();
  try {
    await c.query("begin");
    await c.query("set local role authenticated");
    await c.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: u, role: "authenticated" })]);
    const out = await fn(c);
    await c.query("commit");
    return out;
  } catch (e) {
    await c.query("rollback").catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

// A link's row (Plaid or SimpleFIN), written by the server.
async function link(u, acct, pid, day, amount, name, { pending = false } = {}) {
  return (await q(
    `insert into public.transactions (user_id, account_id, plaid_transaction_id, date, amount, name, merchant_name, pending, manual)
     values ($1, $2, $3, $4, $5, $6, $6, $7, false) returning id`, [u, acct, pid, D(day), amount, name, pending])).rows[0].id;
}
// A statement import, as ImportStatement.tsx does it: an upsert on (account_id, import_key) that ignores duplicates.
async function file(u, acct, rows) {
  return asUser(u, async (c) => {
    const ids = [];
    for (const r of rows) {
      const { rows: got } = await c.query(
        `insert into public.transactions (account_id, date, amount, name, merchant_name, import_key, manual)
         values ($1, $2, $3, $4, $4, $5, true) on conflict (account_id, import_key) do nothing returning id`,
        [acct, D(r.day), r.amount, r.name, r.key]);
      ids.push(got[0]?.id ?? null);
    }
    return ids;
  });
}
// Typed in by hand.
async function byHand(u, acct, day, amount, name) {
  return asUser(u, async (c) => (await c.query(
    "insert into public.transactions (account_id, date, amount, name, manual) values ($1, $2, $3, $4, true) returning id", [acct, D(day), amount, name])).rows[0].id);
}
// Plaid: posted row in, carry_pending, pending row out.
async function plaidPost(u, acct, pendingPid, postedPid, day, amount, name) {
  const id = await link(u, acct, postedPid, day, amount, name);
  await q("select public.carry_pending($1, $2::jsonb)", [u, JSON.stringify([{ pending: pendingPid, posted: postedPid }])]);
  await q("delete from public.transactions where user_id = $1 and plaid_transaction_id = $2", [u, pendingPid]);
  return id;
}
// SimpleFIN: pending row out, posted row in with a new id.
async function simplefinPost(u, acct, pendingPid, postedPid, day, amount, name) {
  await q("delete from public.transactions where user_id = $1 and plaid_transaction_id = $2", [u, pendingPid]);
  return link(u, acct, postedPid, day, amount, name);
}
// A sync writing a row it already has: the provider's fields again, the row's own ignored written back.
async function resync(u, acct, pid) {
  const { rows } = await q("select * from public.transactions where plaid_transaction_id = $1", [pid]);
  const r = rows[0];
  await q(
    `insert into public.transactions (user_id, account_id, plaid_transaction_id, date, amount, name, merchant_name, pending, ignored)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     on conflict (plaid_transaction_id) do update set amount = excluded.amount, name = excluded.name, pending = excluded.pending, ignored = excluded.ignored`,
    [u, acct, pid, r.date, r.amount, r.name, r.merchant_name, r.pending, r.ignored]);
}

// What counts, as every total in the app reads it.
async function counted(u) {
  const { rows } = await q(
    "select count(*)::int n, coalesce(sum(t.amount), 0)::numeric s from public.transactions t where t.user_id = $1 and public.tracked(t) and not t.ignored", [u]);
  return { n: rows[0].n, sum: Number(rows[0].s) };
}
async function money(u) { return (await counted(u)).sum; }
async function pairs(u) {
  return (await q("select id, copy_id, of_id, how from public.transaction_copies where user_id = $1 order by created_at, id", [u])).rows;
}
async function ignored(id) { return (await q("select ignored from public.transactions where id = $1", [id])).rows[0]?.ignored; }
async function idOf(pid) { return (await q("select id from public.transactions where plaid_transaction_id = $1", [pid])).rows[0]?.id; }

const coffee = (key, day = 10, amount = 5) => ({ key, day, amount, name: "CORNER BEAN COFFEE" });

// ---- Two real identical charges on one day ----

test("two real $5.00 coffees, both ways have both, file first then link: two count", async () => {
  const u = await person(), a = await account(u);
  await file(u, a, [coffee("k|1"), coffee("k|2")]);
  assert.equal(await money(u), 10);
  await link(u, a, `p-${u}-1`, 10, 5, "CORNER BEAN COFFEE");
  assert.equal(await money(u), 10);
  await link(u, a, `p-${u}-2`, 10, 5, "CORNER BEAN COFFEE");
  assert.deepEqual(await counted(u), { n: 2, sum: 10 });
  const p = await pairs(u);
  assert.equal(p.length, 2);
  assert.ok(p.every((x) => x.how === "sure"));
  assert.notEqual(p[0].of_id, p[1].of_id, "each file row stands in for one link row");
});

test("two real $5.00 coffees, both ways have both, link first then file: two count", async () => {
  const u = await person(), a = await account(u);
  await link(u, a, `p-${u}-1`, 10, 5, "CORNER BEAN COFFEE");
  await link(u, a, `p-${u}-2`, 10, 5, "CORNER BEAN COFFEE");
  await file(u, a, [coffee("k|1"), coffee("k|2")]);
  assert.deepEqual(await counted(u), { n: 2, sum: 10 });
});

test("file has two coffees, link has one, the link's second comes later (both orders): always $10", async () => {
  { // file first
    const u = await person(), a = await account(u);
    await file(u, a, [coffee("k|1"), coffee("k|2")]);
    await link(u, a, `p-${u}-1`, 10, 5, "CORNER BEAN COFFEE");
    assert.equal(await money(u), 10);
    await link(u, a, `p-${u}-2`, 11, 5, "CORNER BEAN COFFEE"); // the bank dates it a day later
    assert.deepEqual(await counted(u), { n: 2, sum: 10 });
  }
  { // link's first, then the file, then the link's second
    const u = await person(), a = await account(u);
    await link(u, a, `p-${u}-1`, 10, 5, "CORNER BEAN COFFEE");
    await file(u, a, [coffee("k|1"), coffee("k|2")]);
    assert.equal(await money(u), 10);
    await link(u, a, `p-${u}-2`, 11, 5, "CORNER BEAN COFFEE");
    assert.deepEqual(await counted(u), { n: 2, sum: 10 });
  }
});

test("link has two coffees, file has one (both orders): $10, the second link row never hidden", async () => {
  { // file first
    const u = await person(), a = await account(u);
    await file(u, a, [coffee("k|1")]);
    await link(u, a, `p-${u}-1`, 10, 5, "CORNER BEAN COFFEE");
    await link(u, a, `p-${u}-2`, 10, 5, "CORNER BEAN COFFEE");
    assert.deepEqual(await counted(u), { n: 2, sum: 10 });
  }
  { // link first
    const u = await person(), a = await account(u);
    await link(u, a, `p-${u}-1`, 10, 5, "CORNER BEAN COFFEE");
    await link(u, a, `p-${u}-2`, 10, 5, "CORNER BEAN COFFEE");
    await file(u, a, [coffee("k|1")]);
    assert.deepEqual(await counted(u), { n: 2, sum: 10 });
  }
});

test("two coffees still pending at the bank, file has both: $10 while pending and after Plaid or SimpleFIN posts them", async () => {
  for (const post of [plaidPost, simplefinPost]) {
    const u = await person(), a = await account(u);
    await link(u, a, `pend-${u}-1`, 10, 5, "CORNER BEAN COFFEE", { pending: true });
    await link(u, a, `pend-${u}-2`, 10, 5, "CORNER BEAN COFFEE", { pending: true });
    await file(u, a, [coffee("k|1"), coffee("k|2")]);
    assert.equal(await money(u), 10, `${post.name}: while pending`);
    await post(u, a, `pend-${u}-1`, `post-${u}-1`, 11, 5, "CORNER BEAN COFFEE");
    assert.equal(await money(u), 10, `${post.name}: one posted`);
    await post(u, a, `pend-${u}-2`, `post-${u}-2`, 11, 5, "CORNER BEAN COFFEE");
    assert.deepEqual(await counted(u), { n: 2, sum: 10 }, post.name);
  }
});

// The statement was exported when the first coffee had posted; the link still shows both coffees pending.
test("file has one coffee, link has two still pending: the second real coffee keeps counting", async () => {
  const u = await person(), a = await account(u);
  await file(u, a, [coffee("k|1")]);
  await link(u, a, `pend-${u}-1`, 10, 5, "CORNER BEAN COFFEE", { pending: true });
  await link(u, a, `pend-${u}-2`, 10, 5, "CORNER BEAN COFFEE", { pending: true });
  assert.equal(await money(u), 10, "one settled file row stands in for one pending row, not two");
  await plaidPost(u, a, `pend-${u}-1`, `post-${u}-1`, 11, 5, "CORNER BEAN COFFEE");
  assert.equal(await money(u), 10, "first posted");
  await plaidPost(u, a, `pend-${u}-2`, `post-${u}-2`, 11, 5, "CORNER BEAN COFFEE");
  assert.deepEqual(await counted(u), { n: 2, sum: 10 });
});

// Pending rows match by words at any amount (holds, tips). A second, different purchase at the same shop is real.
test("file has one $5.00 coffee, link has it pending plus a second pending $7.25 coffee (either order): $12.25", async () => {
  for (const order of [[5, 7.25], [7.25, 5]]) {
    const u = await person(), a = await account(u);
    await file(u, a, [coffee("k|1")]);
    for (const [i, amt] of order.entries()) await link(u, a, `pend-${u}-${i}`, 10, amt, "CORNER BEAN COFFEE", { pending: true });
    assert.equal(await money(u), 12.25, `pending ${order.join(", then ")}`);
    // and once both post (Plaid), still $12.25
    for (const [i, amt] of order.entries()) await plaidPost(u, a, `pend-${u}-${i}`, `post-${u}-${i}`, 11, amt, "CORNER BEAN COFFEE");
    assert.deepEqual(await counted(u), { n: 2, sum: 12.25 }, `posted ${order.join(", then ")}`);
  }
});

// ---- The same statement imported twice, and a re-export ----

test("the same statement imported twice (same keys), link first or file first: nothing changes the second time", async () => {
  for (const order of ["link first", "file first"]) {
    const u = await person(), a = await account(u);
    const rows = [coffee("k|1"), coffee("k|2"), { key: "2026-11-12|42.10|NORTHSIDE GROCER|1", day: 12, amount: 42.1, name: "NORTHSIDE GROCER" }];
    const linkAll = async () => {
      await link(u, a, `p-${u}-1`, 10, 5, "CORNER BEAN COFFEE");
      await link(u, a, `p-${u}-2`, 10, 5, "CORNER BEAN COFFEE");
      await link(u, a, `p-${u}-3`, 13, 42.1, "NORTHSIDE GROCER #12");
    };
    if (order === "link first") { await linkAll(); await file(u, a, rows); } else { await file(u, a, rows); await linkAll(); }
    const once = { c: await counted(u), p: await pairs(u) };
    assert.deepEqual(once.c, { n: 3, sum: 52.1 }, order);
    const again = await file(u, a, rows);
    assert.deepEqual(again, [null, null, null], `${order}: no row added`);
    assert.deepEqual(await counted(u), once.c, order);
    assert.deepEqual(await pairs(u), once.p, `${order}: pairs untouched`);
  }
});

// The same rows under other keys: a CSV export first ("date|amount|name|n"), then the bank's OFX ("id:<fitid>").
// Counted must be the real money, or at worst the extra rows wait on the review list: never a silent double.
async function noSilentDouble(u, real, label) {
  const c = await money(u);
  if (Math.abs(c - real) < 0.005) return;
  const { rows } = await q(
    `select coalesce(sum(t.amount), 0)::numeric s from public.transactions t
      where t.user_id = $1 and not t.ignored and exists (select 1 from public.transaction_copies c where c.how = 'review' and t.id in (c.copy_id, c.of_id))`, [u]);
  assert.ok(Number(rows[0].s) > 0 && c - real <= Number(rows[0].s) / 2 + 0.005,
    `${label}: counts $${c} for $${real} of real money, and the extra isn't on the review list`);
}

test("a re-export of the same statement (same rows, other keys) into a linked account: no silent double", async () => {
  const csv = [coffee("2026-11-10|5.00|CORNER BEAN COFFEE|1")];
  const ofx = [coffee("id:FIT0001")];
  { // link first, then the CSV, then the OFX
    const u = await person(), a = await account(u);
    await link(u, a, `p-${u}-1`, 10, 5, "CORNER BEAN COFFEE");
    await file(u, a, csv);
    assert.equal(await money(u), 5);
    await file(u, a, ofx);
    await noSilentDouble(u, 5, "link, csv, ofx");
  }
  { // CSV, OFX, then the link
    const u = await person(), a = await account(u);
    await account(u, { manual: true, name: "Cash" }); // another account, so the linked one isn't the only one
    await file(u, a, csv);
    await file(u, a, ofx);
    await link(u, a, `p-${u}-1`, 10, 5, "CORNER BEAN COFFEE");
    await noSilentDouble(u, 5, "csv, ofx, link");
  }
});

// ---- Re-syncs and declined pairs ----

test("a re-sync of rows already there never re-flags or un-hides anything", async () => {
  const u = await person(), a = await account(u);
  await file(u, a, [coffee("k|1"), { key: "k|g", day: 14, amount: 20, name: "MAPLE FUEL STOP" }]);
  const hid = await link(u, a, `p-${u}-1`, 10, 5, "CORNER BEAN COFFEE"); // sure: hidden
  await link(u, a, `p-${u}-2`, 15, 24, "MAPLE FUEL #88"); // review: both count
  const before = { c: await counted(u), p: await pairs(u) };
  assert.equal(await ignored(hid), true);
  assert.deepEqual(before.p.map((x) => x.how).sort(), ["review", "sure"]);
  for (let i = 0; i < 2; i++) {
    await resync(u, a, `p-${u}-1`);
    await resync(u, a, `p-${u}-2`);
  }
  assert.deepEqual(await counted(u), before.c);
  assert.deepEqual(await pairs(u), before.p);
  assert.equal(await ignored(hid), true);
});

test("a pair the person declined is never flagged again: not on re-sync, check_copy or recheck_copies", async () => {
  { // a review pair, declined
    const u = await person(), a = await account(u);
    await file(u, a, [{ key: "k|g", day: 14, amount: 20, name: "MAPLE FUEL STOP" }]);
    const l = await link(u, a, `p-${u}-1`, 15, 24, "MAPLE FUEL #88");
    const [p] = await pairs(u);
    assert.equal(p.how, "review");
    await asUser(u, (c) => c.query("select public.answer_copy($1, false)", [p.id]));
    for (let i = 0; i < 2; i++) {
      await resync(u, a, `p-${u}-1`);
      assert.equal((await q("select public.check_copy($1) k", [l])).rows[0].k, null);
      assert.equal((await q("select public.check_copy($1) k", [p.of_id])).rows[0].k, null);
      assert.equal((await q("select public.recheck_copies($1, $2, $3) n", [a, D(1), D(28)])).rows[0].n, 0);
    }
    assert.deepEqual((await pairs(u)).map((x) => [x.id, x.how]), [[p.id, "declined"]]);
    assert.deepEqual(await counted(u), { n: 2, sum: 44 });
  }
  { // a sure hide, undone by the person ("both are real")
    const u = await person(), a = await account(u);
    await file(u, a, [coffee("k|1")]);
    const l = await link(u, a, `p-${u}-1`, 10, 5, "CORNER BEAN COFFEE");
    const [p] = await pairs(u);
    assert.equal(p.how, "sure");
    await asUser(u, (c) => c.query("select public.answer_copy($1, false)", [p.id]));
    assert.equal(await ignored(l), false, "undoing a hide shows the row again");
    for (let i = 0; i < 2; i++) {
      await resync(u, a, `p-${u}-1`);
      assert.equal((await q("select public.check_copy($1) k", [l])).rows[0].k, null);
      assert.equal((await q("select public.recheck_copies($1, $2, $3) n", [a, D(1), D(28)])).rows[0].n, 0);
    }
    assert.deepEqual((await pairs(u)).map((x) => x.how), ["declined"]);
    assert.deepEqual(await counted(u), { n: 2, sum: 10 });
  }
});

// ---- The review flow ----

async function reviewPair() {
  const u = await person(), a = await account(u);
  const [f] = await file(u, a, [{ key: "k|g", day: 14, amount: 20, name: "MAPLE FUEL STOP" }]);
  const l = await link(u, a, `p-${u}-1`, 15, 24, "MAPLE FUEL #88"); // 1.2x, shares "maple" and "fuel"
  const p = await pairs(u);
  assert.equal(p.length, 1);
  assert.equal(p[0].how, "review");
  return { u, a, f, l, pair: p[0] };
}

test("an unsure pair counts both until answered; same = exactly one hidden; both real = both count", async () => {
  { // unsure: both count; amounts outside 0.7-1.43x or no shared words: no pair at all
    const { u, a } = await reviewPair();
    assert.deepEqual(await counted(u), { n: 2, sum: 44 });
    await file(u, a, [{ key: "k|x", day: 20, amount: 10, name: "LAKESIDE BOOKS" }]);
    await link(u, a, `p-${u}-far`, 20, 15, "LAKESIDE BOOKS"); // 1.5x
    await link(u, a, `p-${u}-other`, 20, 10.5, "RIVER CINEMA"); // close amount, no shared words
    assert.equal((await pairs(u)).length, 1);
    assert.equal(await money(u), 44 + 10 + 15 + 10.5);
  }
  { // same charge: exactly the copy is hidden
    const { u, f, l, pair } = await reviewPair();
    await asUser(u, (c) => c.query("select public.answer_copy($1, true)", [pair.id]));
    assert.equal((await pairs(u))[0].how, "confirmed");
    assert.equal(await ignored(pair.copy_id), true);
    assert.equal(await ignored(pair.of_id), false);
    assert.deepEqual(new Set([f, l]), new Set([pair.copy_id, pair.of_id]));
    assert.equal((await counted(u)).n, 1);
    // and changing their mind shows it again
    await asUser(u, (c) => c.query("select public.answer_copy($1, false)", [pair.id]));
    assert.deepEqual(await counted(u), { n: 2, sum: 44 });
  }
  { // both real
    const { u, pair } = await reviewPair();
    await asUser(u, (c) => c.query("select public.answer_copy($1, false)", [pair.id]));
    assert.equal((await pairs(u))[0].how, "declined");
    assert.deepEqual(await counted(u), { n: 2, sum: 44 });
  }
});

test("another signed-in person can't answer, read or write someone's pairs", async () => {
  const { u, pair } = await reviewPair();
  const other = await person();
  await assert.rejects(asUser(other, (c) => c.query("select public.answer_copy($1, true)", [pair.id])), (e) => e.code === "42501");
  await assert.rejects(asUser(other, (c) => c.query("select public.answer_copy($1, false)", [pair.id])), (e) => e.code === "42501");
  assert.equal((await pairs(u))[0].how, "review");
  assert.deepEqual(await counted(u), { n: 2, sum: 44 });
  // Reading: only their own.
  const o = await reviewPair();
  assert.equal((await asUser(u, (c) => c.query("select id from public.transaction_copies"))).rows.map((r) => r.id).join(), pair.id);
  assert.equal((await asUser(o.u, (c) => c.query("select id from public.transaction_copies"))).rows.map((r) => r.id).join(), o.pair.id);
  assert.equal((await asUser(other, (c) => c.query("select count(*)::int n from public.transaction_copies"))).rows[0].n, 0);
  // Writing: no one hides a charge, or makes a pair, by hand; anon can't answer at all.
  await assert.rejects(asUser(u, (c) => c.query("update public.transaction_copies set how = 'confirmed' where id = $1", [pair.id])), (e) => e.code === "42501");
  await assert.rejects(asUser(u, (c) => c.query("insert into public.transaction_copies (user_id, copy_id, of_id, how) values ($1, $2, $3, 'sure')", [u, pair.of_id, pair.copy_id])), (e) => e.code === "42501");
  await assert.rejects(asUser(u, (c) => c.query("delete from public.transaction_copies where id = $1", [pair.id])), (e) => e.code === "42501");
  for (const fn of ["check_copy(uuid)", "recheck_copies(uuid, date, date)", "settle_handover(uuid)"]) {
    const { rows } = await q("select has_function_privilege('authenticated', $1, 'execute') a, has_function_privilege('anon', $1, 'execute') n", [`public.${fn}`]);
    assert.deepEqual(rows[0], { a: false, n: false }, fn);
  }
  const { rows } = await q("select has_function_privilege('anon', 'public.answer_copy(uuid, boolean)', 'execute') n");
  assert.equal(rows[0].n, false);
  assert.equal((await pairs(u))[0].how, "review");
});

// ---- Rows the person owns ----

test("rows the person ignored themselves are never un-hidden by a released pair", async () => {
  const u = await person(), a = await account(u);
  const [f1, f2] = await file(u, a, [coffee("k|1"), coffee("k|2")]);
  await q("update public.transactions set ignored = true where id = $1", [f2]); // they decided it isn't theirs to count
  const pend = await link(u, a, `pend-${u}-x`, 18, 9, "HILLTOP DELI", { pending: true });
  await q("update public.transactions set ignored = true where id = $1", [pend]);
  await file(u, a, [{ key: "k|d", day: 18, amount: 9, name: "HILLTOP DELI" }]); // the pending row they hid meets a file row
  const l1 = await link(u, a, `p-${u}-1`, 10, 5, "CORNER BEAN COFFEE");
  const l2 = await link(u, a, `p-${u}-2`, 10, 5, "CORNER BEAN COFFEE");
  assert.ok((await pairs(u)).every((p) => ![f2, pend].includes(p.copy_id) && ![f2, pend].includes(p.of_id)), "their own hides are never paired");
  // Release everything: delete the file rows, decline what's left.
  await asUser(u, (c) => c.query("delete from public.transactions where id = $1", [f1]));
  for (const p of await pairs(u)) if (p.how !== "declined") await asUser(u, (c) => c.query("select public.answer_copy($1, false)", [p.id]));
  assert.equal(await ignored(f2), true);
  assert.equal(await ignored(pend), true);
  assert.equal(await ignored(l1), false);
  assert.equal(await ignored(l2), false);
});

test("hand-typed rows are never copies or originals, on a linked account or one that also gets files", async () => {
  { // typed first, then the link's same charge
    const u = await person(), a = await account(u);
    await byHand(u, a, 10, 5, "CORNER BEAN COFFEE");
    await link(u, a, `p-${u}-1`, 10, 5, "CORNER BEAN COFFEE");
    await link(u, a, `pend-${u}-1`, 10, 5, "CORNER BEAN COFFEE", { pending: true });
    assert.deepEqual(await counted(u), { n: 3, sum: 15 });
    assert.equal((await pairs(u)).length, 0);
  }
  { // link first, a file on the account too, then typed
    const u = await person(), a = await account(u);
    await link(u, a, `p-${u}-1`, 10, 5, "CORNER BEAN COFFEE");
    await file(u, a, [{ key: "k|x", day: 3, amount: 12, name: "LAKESIDE BOOKS" }]);
    const h = await byHand(u, a, 10, 5, "CORNER BEAN COFFEE");
    const h2 = await byHand(u, a, 4, 12, "LAKESIDE BOOKS");
    await link(u, a, `pend-${u}-1`, 11, 5, "CORNER BEAN COFFEE", { pending: true });
    await q("select public.recheck_copies($1, $2, $3)", [a, D(1), D(28)]);
    assert.equal((await q("select public.check_copy($1) k", [h])).rows[0].k, null);
    assert.ok((await pairs(u)).every((p) => ![h, h2].includes(p.copy_id) && ![h, h2].includes(p.of_id)));
    assert.equal(await ignored(h), false);
    assert.equal(await ignored(h2), false);
  }
});

// A hand-added account's typed history handed over to a new link: the typed rows move onto the linked account, and
// the link's own first row is the day after a typed one. The brief: typed rows are never copies or originals. Chosen
// reading (ambiguous: the typed row may well be the same coffee): never merged silently. Both count until the person
// answers; a review pair is allowed, a hide Bagman makes on its own is not.
test("hand-typed history moved in a handover is never silently an original for the new link's rows", async () => {
  const u = await person();
  const old = await account(u, { manual: true, name: "Checking (by hand)" });
  const fresh = await account(u, { name: "Checking" });
  const typed = await byHand(u, old, 9, 5, "CORNER BEAN COFFEE");
  await link(u, fresh, `p-${u}-1`, 10, 5, "CORNER BEAN COFFEE"); // its own first row: starts_on = day 10
  await q("select public.hand_over($1, $2, true)", [fresh, old]);
  assert.equal((await q("select account_id from public.transactions where id = $1", [typed])).rows[0].account_id, fresh, "the typed row moved");
  const p = await pairs(u);
  assert.ok(p.every((x) => (x.of_id !== typed && x.copy_id !== typed) || x.how === "review"), JSON.stringify(p));
  assert.deepEqual(await counted(u), { n: 2, sum: 10 });
});

test("a statement into a hand-added account never pairs", async () => {
  const u = await person(), m = await account(u, { manual: true, name: "Cash" });
  await byHand(u, m, 10, 5, "CORNER BEAN COFFEE");
  await file(u, m, [coffee("k|1"), coffee("k|2")]);
  await file(u, m, [coffee("id:FIT0001")]);
  await file(u, m, [coffee("k|1")]); // again
  await q("select public.recheck_copies($1, $2, $3)", [m, D(1), D(28)]);
  assert.equal((await pairs(u)).length, 0);
  assert.deepEqual(await counted(u), { n: 4, sum: 20 });
});

test("another person's identical rows are never touched", async () => {
  const u = await person(), a = await account(u);
  const v = await person(), b = await account(v);
  // v: link only, the same coffees on the same days; then u's file and link interleave with v's own rows.
  await link(v, b, `p-${v}-1`, 10, 5, "CORNER BEAN COFFEE");
  await file(u, a, [coffee("k|1"), coffee("k|2")]);
  await link(v, b, `pend-${v}-1`, 10, 5, "CORNER BEAN COFFEE", { pending: true });
  await file(v, b, [coffee("k|1")]); // v's own statement: v's link row covers it
  await link(u, a, `p-${u}-1`, 10, 5, "CORNER BEAN COFFEE");
  await link(u, a, `p-${u}-2`, 10, 5, "CORNER BEAN COFFEE");
  await q("select public.recheck_copies($1, $2, $3)", [a, D(1), D(28)]);
  const vIds = new Set((await q("select id from public.transactions where user_id = $1", [v])).rows.map((r) => r.id));
  for (const p of await pairs(u)) assert.ok(!vIds.has(p.copy_id) && !vIds.has(p.of_id));
  const { rows } = await q(
    `select c.* from public.transaction_copies c join public.transactions x on x.id = c.copy_id join public.transactions y on y.id = c.of_id
      where x.user_id <> y.user_id or c.user_id <> x.user_id`);
  assert.deepEqual(rows, []);
  assert.deepEqual(await counted(u), { n: 2, sum: 10 });
  assert.deepEqual(await counted(v), { n: 2, sum: 10 }, "v's settled coffee and v's pending one, both real");
});

// ---- Deleting the row that counts ----

test("deleting the counted row shows the hidden copy again", async () => {
  { // a sure pair: the person deletes the imported statement row
    const u = await person(), a = await account(u);
    const [f] = await file(u, a, [coffee("k|1")]);
    const l = await link(u, a, `p-${u}-1`, 10, 5, "CORNER BEAN COFFEE");
    assert.equal(await ignored(l), true);
    await asUser(u, (c) => c.query("delete from public.transactions where id = $1", [f]));
    assert.equal(await ignored(l), false);
    assert.deepEqual(await counted(u), { n: 1, sum: 5 });
    assert.equal((await pairs(u)).length, 0);
    // importing it again: the link has it, nothing added
    await file(u, a, [coffee("k|1")]);
    assert.deepEqual(await counted(u), { n: 1, sum: 5 });
  }
  { // a pending pair
    const u = await person(), a = await account(u);
    const p = await link(u, a, `pend-${u}-1`, 10, 6.4, "CORNER BEAN COFFEE", { pending: true }); // a tip still to add
    const [f] = await file(u, a, [coffee("k|1", 10, 5)]);
    assert.equal(await ignored(p), true);
    assert.equal(await money(u), 5);
    await asUser(u, (c) => c.query("delete from public.transactions where id = $1", [f]));
    assert.equal(await ignored(p), false);
    assert.deepEqual(await counted(u), { n: 1, sum: 6.4 });
  }
  { // a confirmed pair
    const { u, pair } = await reviewPair();
    await asUser(u, (c) => c.query("select public.answer_copy($1, true)", [pair.id]));
    const counts = (await q("select manual from public.transactions where id = $1", [pair.of_id])).rows[0].manual;
    if (counts) await asUser(u, (c) => c.query("delete from public.transactions where id = $1", [pair.of_id]));
    else await q("delete from public.transactions where id = $1", [pair.of_id]); // the bank dropped it
    assert.equal(await ignored(pair.copy_id), false);
    assert.equal((await counted(u)).n, 1);
  }
});
