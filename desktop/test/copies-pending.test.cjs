// 0059: one charge counts once while the link still has it pending, then after it posts, whichever way it posts.
// Each case checks what counts AND what transaction_copies says at every step. All data made up.
// A case records every step's failures and reports them together, so one wrong step doesn't hide the next.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { mkdtempSync, rmSync, chmodSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { randomUUID } = require("node:crypto");
const { execFileSync } = require("node:child_process");
const { startDb } = require("../lib/db.cjs");

const root = join(__dirname, "..", "..");
let dir, db;
before(async () => {
  dir = mkdtempSync(join(tmpdir(), "bagman-copies-pending-"));
  chmodSync(dir, 0o777);
  db = await startDb({ dir: join(dir, "db"), port: 54471, password: "pw-cp", authenticatorPassword: "auth-pw" });
  execFileSync(process.execPath, ["desktop/test/fixtures/run-migrations.mjs"], { cwd: root, env: { ...process.env, SUPABASE_DB_URL: db.url }, encoding: "utf8" });
});
after(async () => {
  await db?.stop();
  rmSync(dir, { recursive: true, force: true });
});

const q = (sql, args) => db.pool.query(sql, args);
let seq = 0;

// One person with one linked checking account. Rows are known by a label.
async function world() {
  const u = randomUUID(), w = ++seq;
  await q("insert into auth.users (id, email) values ($1, $2)", [u, `cp${w}@bagman.test`]);
  const item = (await q("insert into public.plaid_items (user_id, plaid_item_id, access_token, institution_name) values ($1, $2, 'access-sandbox-cp', 'Example Bank') returning id", [u, `cp-item-${w}`])).rows[0].id;
  const acct = (await q(`insert into public.accounts (user_id, item_id, plaid_account_id, name, type, subtype, manual, included, current_balance)
    values ($1, $2, $3, 'Checking', 'depository', 'checking', false, true, 0) returning id`, [u, item, `cp-acct-${w}`])).rows[0].id;
  const ids = new Map(); // label -> id
  const pid = (label) => `cp${w}-${label}`;
  const name = (id) => [...ids].find(([, v]) => v === id)?.[0] ?? `?${id.slice(0, 8)}`;
  const link = async (label, { date, amount, name: nm, pending = false, ignored = false }) => {
    const id = (await q(`insert into public.transactions (user_id, account_id, plaid_transaction_id, date, amount, name, merchant_name, pending, ignored)
      values ($1, $2, $3, $4, $5, $6, $6, $7, $8) returning id`, [u, acct, pid(label), date, amount, nm, pending, ignored])).rows[0].id;
    ids.set(label, id);
    return id;
  };
  // A statement row as the import writes it (the import's own on-conflict; 0058's skip may drop it).
  const file = async (label, { date, amount, name: nm }) => {
    const r = (await q(`insert into public.transactions (user_id, account_id, date, amount, name, merchant_name, import_key, manual)
      values ($1, $2, $3, $4, $5, $5, $6, true) on conflict (account_id, import_key) do nothing returning id`, [u, acct, date, amount, nm, `cp${w}|${label}`])).rows[0];
    if (r) ids.set(label, r.id);
    return r?.id ?? null;
  };
  const drop = (label) => q("delete from public.transactions where id = $1", [ids.get(label)]);
  // Plaid as the app does it (plaid-save.ts): the posted row is written with the pending row's edits, `ignored`
  // included; then carry_pending; then the pending row comes in Plaid's removed list. `carryIgnored: false` is the
  // brief's simpler mimic.
  const plaidPost = async (pend, label, row, { carryIgnored = true, alsoRemoved = [] } = {}) => {
    const p = (await q("select ignored from public.transactions where id = $1", [ids.get(pend)])).rows[0];
    await link(label, { ...row, ignored: carryIgnored ? p.ignored : false });
    await q("select public.carry_pending($1, $2::jsonb)", [u, JSON.stringify([{ pending: pid(pend), posted: pid(label) }])]);
    await drop(pend);
    for (const r of alsoRemoved) await drop(r);
  };
  // SimpleFIN: the posted row comes under a new id; the pending one goes. The app (syncSimplefin) writes the new rows
  // first and deletes the stale pending after; `deleteFirst` is the other order.
  const sfPost = async (pends, label, row, { deleteFirst = false } = {}) => {
    const ps = [].concat(pends);
    if (deleteFirst) for (const p of ps) await drop(p);
    await link(label, row);
    if (!deleteFirst) for (const p of ps) await drop(p);
  };
  const counted = async () => Number((await q("select coalesce(sum(t.amount), 0)::numeric s from public.transactions t where t.user_id = $1 and public.tracked(t) and not t.ignored", [u])).rows[0].s);
  const rows = async () => Object.fromEntries((await q("select id, ignored from public.transactions where user_id = $1", [u])).rows.map((r) => [name(r.id), r.ignored ? "hidden" : "counts"]));
  const copies = async () => (await q("select copy_id, of_id, how from public.transaction_copies where user_id = $1", [u])).rows.map((r) => `${name(r.copy_id)}->${name(r.of_id)}:${r.how}`).sort();
  return { u, acct, ids, link, file, drop, plaidPost, sfPost, counted, rows, copies };
}

// Soft checks: every step is checked, all failures are reported at the end of the case.
function checker() {
  const bad = [];
  const near = (a, b) => Math.abs(a - b) < 0.005;
  return {
    total: async (W, want, step) => { const got = await W.counted(); if (!near(got, want)) bad.push(`${step}: counted ${got.toFixed(2)}, real money ${want.toFixed(2)}`); },
    copies: async (W, want, step) => { const got = await W.copies(); try { assert.deepEqual(got, [...want].sort()); } catch { bad.push(`${step}: copies ${JSON.stringify(got)}, want ${JSON.stringify([...want].sort())}`); } },
    rows: async (W, want, step) => { const got = await W.rows(); try { assert.deepEqual(got, want); } catch { bad.push(`${step}: rows ${JSON.stringify(got)}, want ${JSON.stringify(want)}`); } },
    that: (ok, step) => { if (!ok) bad.push(step); },
    done: () => assert.deepEqual(bad, []),
  };
}

const COFFEE_LINK = "Brightleaf Coffee", COFFEE_FILE = "BRIGHTLEAF COFFEE 0042 ANYTOWN";

// ---------- 1. Same amount: statement imported while the link has it pending, then the link posts it. ----------
for (const way of ["plaid (app: ignored carried)", "plaid (ignored not carried)", "simplefin (insert, then delete)", "simplefin (delete, then insert)"]) {
  test(`same amount, file while pending, posts by ${way}: once at every step; removing the file brings the posted row back`, async () => {
    const W = await world(), c = checker();
    await W.link("P", { date: "2026-12-10", amount: 12.34, name: COFFEE_LINK, pending: true });
    await c.total(W, 12.34, "pending only");
    await W.file("F", { date: "2026-12-11", amount: 12.34, name: COFFEE_FILE });
    await c.total(W, 12.34, "file in while pending");
    await c.copies(W, ["P->F:pending"], "file in while pending");
    await c.rows(W, { P: "hidden", F: "counts" }, "file in while pending");
    const posted = { date: "2026-12-10", amount: 12.34, name: COFFEE_LINK };
    if (way.startsWith("plaid")) await W.plaidPost("P", "Q", posted, { carryIgnored: way.includes("app") });
    else await W.sfPost("P", "Q", posted, { deleteFirst: way.includes("delete, then") });
    await c.total(W, 12.34, "posted");
    await c.copies(W, ["Q->F:sure"], "posted (the hide has a reason on record)");
    await c.rows(W, { F: "counts", Q: "hidden" }, "posted");
    await W.drop("F"); // the person removes the statement import
    await c.total(W, 12.34, "statement removed: the bank's posted row must count again");
    await c.copies(W, [], "statement removed");
    c.done();
  });
}

// ---------- 2. Tip: pending $20.00, posted $24.50, statement $24.50. ----------
for (const order of ["file before link", "link-pending before file"]) {
  for (const way of ["plaid", "simplefin"]) {
    test(`tip, ${order}, posts by ${way}: $24.50 once at every step`, async () => {
      const W = await world(), c = checker();
      const P = { date: "2026-12-04", amount: 20.0, name: "Copperpot Bistro", pending: true };
      const F = { date: "2026-12-05", amount: 24.5, name: "COPPERPOT BISTRO 0042 ANYTOWN" };
      if (order === "file before link") {
        await W.file("F", F);
        await c.total(W, 24.5, "file only");
        await W.link("P", P);
      } else {
        await W.link("P", P);
        await c.total(W, 20.0, "pending only");
        await W.file("F", F);
      }
      await c.total(W, 24.5, "both in");
      await c.copies(W, ["P->F:pending"], "both in");
      const posted = { date: "2026-12-04", amount: 24.5, name: "Copperpot Bistro" };
      if (way === "plaid") await W.plaidPost("P", "Q", posted);
      else await W.sfPost("P", "Q", posted);
      await c.total(W, 24.5, "posted");
      await c.copies(W, ["Q->F:sure"], "posted");
      await W.drop("F");
      await c.total(W, 24.5, "statement removed");
      c.done();
    });
  }
}

// ---------- 3. Gas holds: pending $1.00 and $150.00 at one station, statement $43.10, then posted $43.10. ----------
for (const order of ["holds before file", "file before holds"]) {
  for (const way of ["plaid", "simplefin"]) {
    test(`gas holds, ${order}, posts by ${way}: $43.10 once at every step`, async () => {
      const W = await world(), c = checker();
      const H1 = { date: "2026-12-08", amount: 1.0, name: "Juniper Fuel", pending: true };
      const H2 = { date: "2026-12-08", amount: 150.0, name: "Juniper Fuel", pending: true };
      const F = { date: "2026-12-09", amount: 43.1, name: "JUNIPER FUEL 0042 ANYTOWN" };
      if (order === "holds before file") {
        await W.link("H1", H1); await W.link("H2", H2);
        await W.file("F", F);
      } else {
        await W.file("F", F);
        await W.link("H1", H1); await W.link("H2", H2);
      }
      await c.total(W, 43.1, "holds and file in");
      await c.copies(W, ["H1->F:pending", "H2->F:pending"], "holds and file in");
      const posted = { date: "2026-12-08", amount: 43.1, name: "Juniper Fuel" };
      // Plaid ties the posted row to one hold (the big one) and removes the other.
      if (way === "plaid") await W.plaidPost("H2", "Q", posted, { alsoRemoved: ["H1"] });
      else await W.sfPost(["H1", "H2"], "Q", posted);
      await c.total(W, 43.1, "posted");
      await c.copies(W, ["Q->F:sure"], "posted");
      c.done();
    });
  }
}

// ---------- 4. A pending charge that never posts; a pending charge that isn't in the statement. ----------
test("a pending copy the bank drops: the file row counts once; a pending row not in the statement counts until it goes", async () => {
  const W = await world(), c = checker();
  await W.link("P", { date: "2026-12-10", amount: 12.34, name: COFFEE_LINK, pending: true });
  await W.link("OTHER", { date: "2026-12-11", amount: 30.0, name: "Larkspur Books", pending: true });
  await W.file("F", { date: "2026-12-11", amount: 12.34, name: COFFEE_FILE });
  await c.total(W, 42.34, "file in: the coffee once, the books pending counts");
  await c.copies(W, ["P->F:pending"], "file in");
  await c.rows(W, { P: "hidden", OTHER: "counts", F: "counts" }, "file in");
  await W.drop("P"); // the bank drops it (SimpleFIN stops sending it / Plaid removes it)
  await c.total(W, 42.34, "pending copy dropped");
  await c.copies(W, [], "pending copy dropped");
  await c.rows(W, { OTHER: "counts", F: "counts" }, "pending copy dropped");
  await W.drop("OTHER"); // the books hold is dropped too: it never was real money
  await c.total(W, 12.34, "other pending dropped");
  c.done();
});

// ---------- 5. Dates apart between the ways (1-4 days) and different descriptions. ----------
for (const k of [1, 2, 3, 4]) {
  for (const way of ["plaid", "simplefin"]) {
    test(`statement dated ${k} day(s) after the link's date, posts by ${way}: never a silent double`, async () => {
      const W = await world(), c = checker();
      const day = (n) => `2026-12-${String(n).padStart(2, "0")}`;
      await W.link("P", { date: day(10), amount: 8.75, name: COFFEE_LINK, pending: true });
      await W.file("F", { date: day(10 + k), amount: 8.75, name: COFFEE_FILE });
      const silentDouble = async (step) => {
        const got = await W.counted(), cps = await W.copies();
        if (k <= 3) await c.total(W, 8.75, step);
        // Past the 3-day window a double may stay, but never unflagged: it must be on the review list.
        else c.that(Math.abs(got - 8.75) < 0.005 || cps.some((x) => x.endsWith(":review")), `${step}: counted ${got} with no review pair (${JSON.stringify(cps)})`);
      };
      await silentDouble("file in while pending");
      // The posted row uses the authorized date (0.5.2), the same day as the pending one.
      if (way === "plaid") await W.plaidPost("P", "Q", { date: day(10), amount: 8.75, name: COFFEE_LINK });
      else await W.sfPost("P", "Q", { date: day(10), amount: 8.75, name: COFFEE_LINK });
      await silentDouble("posted");
      if (k <= 3) await c.copies(W, ["Q->F:sure"], "posted");
      c.done();
    });
  }
}

// ---------- 6. Money in (refunds, deposits: negative amounts) behaves the same; money in never pairs with money out. ----------
for (const way of ["plaid", "simplefin"]) {
  test(`refund pending, statement in, posts by ${way}: -$15.00 once; a $15.00 charge isn't its copy`, async () => {
    const W = await world(), c = checker();
    await W.link("P", { date: "2026-12-12", amount: -15.0, name: "Larkspur Books", pending: true });
    await W.link("CHG", { date: "2026-12-12", amount: 15.0, name: "Larkspur Books", pending: true });
    await W.file("F", { date: "2026-12-13", amount: -15.0, name: "LARKSPUR BOOKS REFUND ANYTOWN" });
    await c.total(W, 0, "file in: refund once, charge pending counts");
    await c.copies(W, ["P->F:pending"], "file in");
    const posted = { date: "2026-12-12", amount: -15.0, name: "Larkspur Books" };
    if (way === "plaid") await W.plaidPost("P", "Q", posted);
    else await W.sfPost("P", "Q", posted);
    await c.total(W, 0, "posted");
    await c.copies(W, ["Q->F:sure"], "posted");
    await W.drop("F");
    await c.total(W, 0, "statement removed: the bank's refund counts");
    c.done();
  });
}
test("a deposit pending at $500.00, statement $500.00, posts by plaid: once", async () => {
  const W = await world(), c = checker();
  await W.link("P", { date: "2026-12-15", amount: -500, name: "Northwind Payroll", pending: true });
  await W.file("F", { date: "2026-12-15", amount: -500, name: "NORTHWIND PAYROLL DIRECT DEP" });
  await c.total(W, -500, "file in");
  await W.plaidPost("P", "Q", { date: "2026-12-15", amount: -500, name: "Northwind Payroll" });
  await c.total(W, -500, "posted");
  await c.copies(W, ["Q->F:sure"], "posted");
  c.done();
});

// ---------- 7. A pending row that matches by words but is a different real charge. ----------
// While pending, 0059 hides a pending row that shares words with a statement row at ANY amount (holds, tips), so a
// second visit is hidden for a while by design. Once it posts it must count (at a different amount: both count, review).
for (const way of ["plaid", "simplefin"]) {
  test(`two visits to one store, one in the file, one pending, posts by ${way}: both count once posted`, async () => {
    const W = await world(), c = checker();
    await W.file("V1", { date: "2026-12-03", amount: 6.25, name: COFFEE_FILE });
    await W.link("V2", { date: "2026-12-05", amount: 7.8, name: COFFEE_LINK, pending: true });
    // Documented, by design (not asserted as right): the second visit is hidden as a pending copy of the first.
    const mid = { total: await W.counted(), copies: await W.copies() };
    c.that(mid.total === 6.25 && JSON.stringify(mid.copies) === JSON.stringify(["V2->V1:pending"]), `while pending (documented): ${JSON.stringify(mid)}`);
    const posted = { date: "2026-12-05", amount: 7.8, name: COFFEE_LINK };
    if (way === "plaid") await W.plaidPost("V2", "Q", posted);
    else await W.sfPost("V2", "Q", posted);
    await c.total(W, 14.05, "posted: two real visits");
    await c.copies(W, ["Q->V1:review"], "posted: unsure pair goes to review, nothing merged");
    c.done();
  });
  // A city name is a "word": two different shops in one town share it.
  test(`a different shop in the same town, pending, posts by ${way}: counts once posted`, async () => {
    const W = await world(), c = checker();
    await W.file("FUEL", { date: "2026-12-09", amount: 43.1, name: "JUNIPER FUEL 0042 ANYTOWN" });
    await W.link("BISTRO", { date: "2026-12-10", amount: 18.0, name: "Copperpot Bistro Anytown", pending: true });
    await c.total(W, 61.1, "pending: a different shop isn't a copy (shares only the town)");
    await c.copies(W, [], "pending");
    const posted = { date: "2026-12-10", amount: 18.0, name: "Copperpot Bistro Anytown" };
    if (way === "plaid") await W.plaidPost("BISTRO", "Q", posted);
    else await W.sfPost("BISTRO", "Q", posted);
    await c.total(W, 61.1, "posted");
    await c.copies(W, [], "posted");
    c.done();
  });
}
// Two coffees at the same price, one on each way, two days apart: the data can't tell this from one coffee dated two
// days apart. Recorded as chosen (one charge, hidden as 'sure'): if each way had both, both would stay (0059's header).
test("same price, one visit on each way two days apart: indistinguishable from one charge (documented choice)", async () => {
  const W = await world(), c = checker();
  await W.file("V1", { date: "2026-12-03", amount: 6.25, name: COFFEE_FILE });
  await W.link("V2", { date: "2026-12-05", amount: 6.25, name: COFFEE_LINK, pending: true });
  await W.sfPost("V2", "Q", { date: "2026-12-05", amount: 6.25, name: COFFEE_LINK });
  await c.total(W, 6.25, "posted (choice: one charge)");
  await c.copies(W, ["Q->V1:sure"], "posted");
  // Both ways having both visits: both stay.
  await W.file("V2F", { date: "2026-12-05", amount: 6.25, name: COFFEE_FILE });
  await W.link("V1L", { date: "2026-12-03", amount: 6.25, name: COFFEE_LINK });
  await c.total(W, 12.5, "each way has both: two coffees");
  c.done();
});

// ---------- 8. The person's answer on a pending pair must outlive the pending row. ----------
for (const way of ["plaid", "simplefin"]) {
  test(`"both real" said on a pending pair, then it posts by ${way}: both still count, not hidden again`, async () => {
    const W = await world(), c = checker();
    await W.file("F", { date: "2026-12-10", amount: 9.4, name: COFFEE_FILE });
    await W.link("P", { date: "2026-12-11", amount: 9.4, name: COFFEE_LINK, pending: true });
    await c.copies(W, ["P->F:pending"], "pending");
    const pair = (await q("select id from public.transaction_copies where copy_id = $1", [W.ids.get("P")])).rows[0].id;
    await q("select public.answer_copy($1, false)", [pair]);
    await c.total(W, 18.8, "answered both real");
    const posted = { date: "2026-12-11", amount: 9.4, name: COFFEE_LINK };
    if (way === "plaid") await W.plaidPost("P", "Q", posted);
    else await W.sfPost("P", "Q", posted);
    // SimpleFIN gives no tie between the pending and posted rows, so at least it must not be hidden silently.
    if (way === "plaid") { await c.total(W, 18.8, "posted: the answer holds"); await c.copies(W, ["Q->F:declined"], "posted"); }
    else c.that((await W.counted()) > 18.79 || (await W.copies()).some((x) => x.endsWith(":review")), `posted: answer lost silently: ${await W.counted()} ${JSON.stringify(await W.copies())}`);
    c.done();
  });
}
test(`"same charge" said on a pending tip pair, then it posts by plaid at the tipped amount: still one, still the person's answer`, async () => {
  const W = await world(), c = checker();
  await W.file("F", { date: "2026-12-06", amount: 31.0, name: "COPPERPOT BISTRO 0042 ANYTOWN" });
  await W.link("P", { date: "2026-12-05", amount: 26.0, name: "Copperpot Bistro", pending: true });
  const pair = (await q("select id from public.transaction_copies where copy_id = $1", [W.ids.get("P")])).rows[0].id;
  await q("select public.answer_copy($1, true)", [pair]);
  await W.plaidPost("P", "Q", { date: "2026-12-05", amount: 31.0, name: "Copperpot Bistro" });
  await c.total(W, 31.0, "posted");
  await c.copies(W, ["Q->F:confirmed"], "posted: the answer carries");
  c.done();
});
