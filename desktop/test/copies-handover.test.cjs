// 0059 at a handover (0058): one charge counts once where one way hands an account over to another, and two real
// charges never merge. Every direction the app makes (statement files -> SimpleFIN, SimpleFIN -> Plaid, Plaid ->
// SimpleFIN), the meeting point at starts_on, pending rows on either side, the new way's history reaching back, undo and
// removing the new connection. "What counts" = rows on switched-on accounts that aren't ignored, as every total reads.
// All data is made up.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { mkdtempSync, rmSync, chmodSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { execFileSync } = require("node:child_process");
const { startDb } = require("../lib/db.cjs");

const root = join(__dirname, "..", "..");
let dir, db;
before(async () => {
  dir = mkdtempSync(join(tmpdir(), "bagman-copies-ho-"));
  chmodSync(dir, 0o777);
  db = await startDb({ dir: join(dir, "db"), port: 54473, password: "pw-copies-ho", authenticatorPassword: "auth-pw" });
  execFileSync(process.execPath, ["desktop/test/fixtures/run-migrations.mjs"], { cwd: root, env: { ...process.env, SUPABASE_DB_URL: db.url }, encoding: "utf8" });
});
after(async () => {
  await db?.stop();
  rmSync(dir, { recursive: true, force: true });
});

const q = (sql, args) => db.pool.query(sql, args);
const rows = async (sql, args) => (await q(sql, args)).rows;
const near = (a, b, msg) => assert.ok(Math.abs(a - b) < 0.005, `${msg}: counted ${a}, should be ${b}`);
const sum = (xs) => Math.round(xs.reduce((s, x) => s + x, 0) * 100) / 100;

// The three directions the app hands over in.
const DIRECTIONS = [["files", "simplefin"], ["simplefin", "plaid"], ["plaid", "simplefin"]];

let people = 0;
async function world() {
  const u = `c0c0c0c0-0000-0000-0000-${String(++people).padStart(12, "0")}`;
  await q("insert into auth.users (id, email) values ($1, $2)", [u, `copies-ho-${people}@bagman.test`]);
  let n = 0;
  const w = { u };
  // A way into one real account: statement files go into a hand-added account; a link is its own connection.
  w.way = async (kind) => {
    let item = null;
    if (kind !== "files") {
      item = (await q("insert into public.plaid_items (user_id, plaid_item_id, access_token, institution_name, provider) values ($1, $2, 'access-sandbox-copies', 'Sample Bank', $3) returning id",
        [u, `copies-${people}-${++n}`, kind])).rows[0].id;
    }
    const acct = (await q(`insert into public.accounts (user_id, item_id, plaid_account_id, name, mask, type, subtype, manual, included, current_balance)
      values ($1, $2, $3, 'Everyday Checking', '1234', 'depository', 'checking', $4, true, 0) returning id`,
      [u, item, item ? `copies-acct-${people}-${++n}` : null, !item])).rows[0].id;
    return { kind, item, acct, manual: !item };
  };
  // Rows in one insert, as a sync or an import writes them. r: [date, amount, name, { pending }]
  w.add = async (way, list) => {
    const data = list.map(([date, amount, name, o = {}]) => ({
      date, amount, name, pending: !!o.pending,
      pid: way.manual ? null : `${way.kind}-${people}-${++n}`, key: way.manual ? `${date}|${amount}|${name}|${++n}` : null,
    }));
    const r = await rows(`insert into public.transactions (user_id, account_id, plaid_transaction_id, date, amount, name, merchant_name, pending, manual, import_key)
      select $1, $2, d->>'pid', (d->>'date')::date, (d->>'amount')::numeric, d->>'name', d->>'name', (d->>'pending')::boolean, $3, d->>'key'
        from jsonb_array_elements($4::jsonb) with ordinality as e(d, i) order by i
      returning id, plaid_transaction_id pid`, [u, way.acct, way.manual, JSON.stringify(data)]);
    return r.map((x, i) => ({ id: x.id, pid: x.pid, ...data[i] }));
  };
  w.one = async (way, ...r) => (await w.add(way, [r]))[0];
  // A link's next sync writes a row it already has again, with the row's own ignored (what saveFeed does).
  w.resync = (row, way) => q(`insert into public.transactions (user_id, account_id, plaid_transaction_id, date, amount, name, ignored)
      select user_id, $2, plaid_transaction_id, date, amount, name, ignored from public.transactions where plaid_transaction_id = $1
      on conflict (plaid_transaction_id) do update set account_id = excluded.account_id, amount = excluded.amount, ignored = excluded.ignored`, [row.pid, way.acct]);
  // Plaid: the posted row comes with a pending_transaction_id; carry_pending moves what pointed at the pending row.
  w.plaidPost = async (way, pend, date, amount, name = pend.name) => {
    const p = await w.one(way, date, amount, name);
    await q("select public.carry_pending($1, $2::jsonb)", [u, JSON.stringify([{ pending: pend.pid, posted: p.pid }])]);
    await q("delete from public.transactions where id = $1", [pend.id]);
    return p;
  };
  // SimpleFIN: the posted row has a new id; the sync saves it, then deletes the pending row it no longer sends
  // (src/lib/sync.ts syncSimplefin). order "brief": pending deleted first.
  w.sfPost = async (way, pend, date, amount, name = pend.name, order = "app") => {
    if (order === "brief") await q("delete from public.transactions where id = $1", [pend.id]);
    const p = await w.one(way, date, amount, name);
    if (order !== "brief") await q("delete from public.transactions where id = $1", [pend.id]);
    return p;
  };
  w.post = (way, pend, date, amount, name, order) => (way.kind === "plaid" ? w.plaidPost(way, pend, date, amount, name) : w.sfPost(way, pend, date, amount, name, order));
  w.handOver = async (to, from, auto = true) => (await rows("select public.hand_over($1, $2, $3) id", [to.acct, from.acct, auto]))[0].id;
  w.undo = (h) => q("select public.undo_handover($1)", [h]);
  w.counted = async () => {
    const r = (await rows("select count(*)::int n, coalesce(sum(t.amount), 0)::float s from public.transactions t where t.user_id = $1 and public.tracked(t) and not t.ignored", [u]))[0];
    return { n: r.n, s: Math.round(r.s * 100) / 100 };
  };
  w.copies = () => rows("select copy_id copy, of_id of, how from public.transaction_copies where user_id = $1 order by created_at, copy_id", [u]);
  w.ignored = async () => (await rows("select id from public.transactions where user_id = $1 and ignored order by id", [u])).map((r) => r.id);
  w.startsOn = async (h) => (await rows("select starts_on::text s from public.account_handovers where id = $1", [h]))[0].s;
  w.snapshot = async () => ({
    txns: await rows("select id, account_id, date::text d, amount::float a, pending, ignored from public.transactions where user_id = $1 order by id", [u]),
    copies: await rows("select copy_id, of_id, how from public.transaction_copies where user_id = $1 order by copy_id, of_id", [u]),
    accts: await rows("select id, included from public.accounts where user_id = $1 order by id", [u]),
  });
  // Every row on its own way's account, nothing hidden, no pair, every account switched on: as if no handover was made.
  w.asIfNever = async (home, msg) => {
    const s = await w.snapshot();
    for (const t of s.txns) assert.equal(t.account_id, home.get(t.id) ?? t.account_id, `${msg}: row ${t.d} ${t.a} back on its own account`);
    assert.deepEqual(s.txns.filter((t) => t.ignored).map((t) => `${t.d} ${t.a}`), [], `${msg}: nothing hidden`);
    assert.deepEqual(s.copies.filter((c) => c.how !== "declined"), [], `${msg}: no pairs left`);
    assert.ok(s.accts.every((a) => a.included), `${msg}: every account switched on`);
  };
  return w;
}
const homeOf = (way, list) => new Map(list.map((r) => [r.id, way.acct]));
const home = (...pairs) => new Map(pairs.flatMap(([way, list]) => [...homeOf(way, list)]));

// The real account's charges near a handover (the old way dates the boundary charge the 29th).
const HIST = [["2026-12-03", 40, "SAMPLE GROCER"], ["2026-12-15", 60, "SAMPLE FUEL STOP"]];
const LATER = [["2027-01-02", 25, "SAMPLE BOOKS"], ["2027-01-05", 7.77, "SAMPLE SNACK BAR"]];

for (const [from, to] of DIRECTIONS) {
  for (const newDate of ["2026-12-30", "2026-12-31"]) {
    test(`${from} -> ${to}: the old way's posted row on the 29th and the new way's first row on ${newDate.slice(8)} are one charge`, async () => {
      const w = await world();
      const old = await w.way(from), neu = await w.way(to);
      const oldRows = await w.add(old, [...HIST, ["2026-12-29", 12.34, "SAMPLE COFFEE 0042"], ...LATER]);
      const newRows = await w.add(neu, [[newDate, 12.34, "SAMPLE COFFEE"], ...LATER]);
      const real = { n: 5, s: sum([40, 60, 12.34, 25, 7.77]) };
      const both = await w.counted();
      assert.deepEqual(both, { n: 8, s: sum([real.s, 12.34, 25, 7.77]) }, "before: both ways count");
      const before0 = await w.snapshot();
      const h = await w.handOver(neu, old);
      assert.equal(await w.startsOn(h), newDate);
      assert.deepEqual(await w.counted(), real, "after: once");
      const [oldC] = oldRows.filter((r) => r.amount === 12.34), [newC] = newRows;
      assert.deepEqual(await w.copies(), [{ copy: newC.id, of: oldC.id, how: "sure" }], "the new way's row is the copy of the moved one");
      assert.deepEqual(await w.ignored(), [newC.id]);
      // A later sync writes both again (each with its own ignored): nothing changes.
      await w.resync(newC, neu);
      if (!old.manual) await w.resync(oldC, old);
      assert.deepEqual(await w.counted(), real, "re-synced: still once");
      assert.equal((await w.copies()).length, 1);
      // Undo: exactly as before.
      await w.undo(h);
      assert.deepEqual(await w.snapshot(), before0, "undo: rows, ignored, pairs and switches exactly as before");
      assert.deepEqual(await w.counted(), both, "undo: the counts as before");
      // The person makes it again, then removes the new connection: the old way's rows come home and count once.
      await w.handOver(neu, old, false);
      assert.deepEqual(await w.counted(), real, "confirmed: once");
      await q("delete from public.plaid_items where id = $1", [neu.item]);
      await w.asIfNever(homeOf(old, oldRows), "new connection removed");
      assert.deepEqual(await w.counted(), real, "new connection removed: the old way's rows count once");
      assert.deepEqual(await w.copies(), []);
    });
  }

  test(`${from} -> ${to}: the same charge a little apart at the meeting point goes to review; different words stay two`, async () => {
    // Same words, a tip changed it: both count until the person answers.
    for (const answer of [true, false]) {
      const w = await world();
      const old = await w.way(from), neu = await w.way(to);
      const oldRows = await w.add(old, [...HIST, ["2026-12-29", 20, "SAMPLE DINER 0042"], ...LATER]);
      const newRows = await w.add(neu, [["2026-12-30", 24, "SAMPLE DINER"], ...LATER]);
      const h = await w.handOver(neu, old);
      const base = sum([40, 60, 25, 7.77]);
      assert.deepEqual(await w.counted(), { n: 6, s: sum([base, 20, 24]) }, "unsure: both count, nothing merged silently");
      const pairs = await w.copies();
      assert.equal(pairs.length, 1);
      assert.equal(pairs[0].how, "review");
      assert.deepEqual(await w.ignored(), []);
      const pair = (await rows("select id from public.transaction_copies where user_id = $1", [w.u]))[0].id;
      await q("select public.answer_copy($1, $2)", [pair, answer]);
      if (answer) {
        // Ambiguous by design: the pair's copy is the new way's row, so the moved (older) row's 20.00 is what counts.
        assert.deepEqual(await w.counted(), { n: 5, s: sum([base, 20]) }, "same charge: one counts");
        assert.deepEqual(await w.ignored(), [newRows[0].id]);
      } else {
        assert.deepEqual(await w.counted(), { n: 6, s: sum([base, 20, 24]) }, "both real: both count");
        // Checked again (the old way's late row settles the handover): never flagged again.
        await w.one(old, "2026-12-10", 3.5, "SAMPLE PARKING");
        assert.deepEqual((await w.copies()).map((c) => c.how), ["declined"]);
        assert.deepEqual(await w.counted(), { n: 7, s: sum([base, 20, 24, 3.5]) });
      }
      await w.undo(h);
      await w.asIfNever(home([old, oldRows], [neu, newRows]), "undo after an answer");
    }
    // Different words and a different amount: nothing says it's one charge, so both count and nothing is asked.
    const w = await world();
    const old = await w.way(from), neu = await w.way(to);
    await w.add(old, [["2026-12-29", 20, "SAMPLE DINER"], ...LATER]);
    await w.add(neu, [["2026-12-30", 24, "CORNER GRILL"], ...LATER]);
    await w.handOver(neu, old);
    assert.deepEqual(await w.counted(), { n: 4, s: sum([20, 24, 25, 7.77]) });
    assert.deepEqual(await w.copies(), []);
  });

  // The new way's first row is still pending; the old way has the charge settled. A gas hold: 50.00 held, 43.21 posted.
  for (const v of [
    { hold: 50, post: "2026-12-31", style: "app" },
    { hold: 43.21, post: "2026-12-31", style: "app" },
    { hold: 50, post: "2026-12-31", style: "brief" },
    { hold: 50, post: "2027-01-02", style: "app", note: "posts 3 days after the hold, 4 after the old way's date (a holiday weekend)" },
  ]) {
    if (v.style === "brief" && to === "plaid") continue; // Plaid always carries pending to posted
    test(`${from} -> ${to}: the new way's first row is a pending ${v.hold} hold that posts ${v.post.slice(5)}${v.style === "brief" ? " (pending deleted first)" : ""}${v.note ? ` - ${v.note}` : ""}`, async () => {
      const w = await world();
      const old = await w.way(from), neu = await w.way(to);
      const oldRows = await w.add(old, [["2026-12-03", 40, "SAMPLE GROCER"], ["2026-12-29", 43.21, "SAMPLE FUEL 77"], ["2027-01-02", 25, "SAMPLE BOOKS"]]);
      const [pend, books] = await w.add(neu, [["2026-12-30", v.hold, "SAMPLE FUEL", { pending: true }], ["2027-01-02", 25, "SAMPLE BOOKS"]]);
      const real = { n: 3, s: sum([40, 43.21, 25]) };
      const h = await w.handOver(neu, old);
      assert.equal(await w.startsOn(h), "2026-12-30", "a pending first row sets the start");
      assert.deepEqual(await w.counted(), real, "pending hold: hidden while the old way's settled row counts");
      assert.deepEqual(await w.copies(), [{ copy: pend.id, of: oldRows[1].id, how: "pending" }]);
      const posted = await w.post(neu, pend, v.post, 43.21, "SAMPLE FUEL", v.style);
      assert.deepEqual(await w.counted(), real, "posted: still once");
      assert.deepEqual(await w.copies(), [{ copy: posted.id, of: oldRows[1].id, how: "sure" }], "the posted row is the copy now");
      await w.undo(h);
      await w.asIfNever(home([old, oldRows], [neu, [books, posted]]), "undo");
      assert.deepEqual(await w.counted(), { n: 5, s: sum([real.s, 43.21, 25]) });
    });
  }
}

// The old way still had a pending charge when it handed over; it posts later (only a link has pending rows).
for (const [from, to] of DIRECTIONS.filter(([f]) => f !== "files")) {
  for (const v of [{ post: "2026-12-29", newHas: true }, { post: "2026-12-30", newHas: true }, { post: "2026-12-29", newHas: false }]) {
    test(`${from} -> ${to}: the old way's pending lunch posts ${v.post.slice(5)} (${v.post < "2026-12-30" ? "before" : "on"} starts_on), the new way ${v.newHas ? "has it on the 30th" : "never had it"}`, async () => {
      const w = await world();
      const old = await w.way(from), neu = await w.way(to);
      const [groc, pend, oldBooks] = await w.add(old, [["2026-12-03", 40, "SAMPLE GROCER"], ["2026-12-28", 15, "SAMPLE LUNCH", { pending: true }], ["2027-01-02", 25, "SAMPLE BOOKS"]]);
      const newRows = await w.add(neu, [...(v.newHas ? [["2026-12-30", 15, "SAMPLE LUNCH"]] : []), ["2027-01-02", 25, "SAMPLE BOOKS"]]);
      const real = { n: 3, s: sum([40, 15, 25]) };
      const h = await w.handOver(neu, old);
      assert.equal((await rows("select account_id from public.transactions where id = $1", [pend.id]))[0].account_id, old.acct, "a pending row stays");
      assert.deepEqual(await w.counted(), v.newHas ? real : { n: 2, s: sum([40, 25]) }, "while pending on the switched-off old way");
      const posted = await w.post(old, pend, v.post, 15, "SAMPLE LUNCH");
      assert.deepEqual(await w.counted(), real, "posted on the old way: counts once");
      if (v.newHas && v.post < "2026-12-30") {
        assert.deepEqual(await w.copies(), [{ copy: newRows[0].id, of: posted.id, how: "sure" }], "the late moved row meets the new way's own");
      }
      await w.undo(h);
      await w.asIfNever(home([old, [groc, oldBooks, posted]], [neu, newRows]), "undo");
      assert.deepEqual(await w.counted(), { n: 3 + newRows.length, s: sum([real.s, ...newRows.map((r) => r.amount)]) });
    });
  }
}

// The new way's history reaches further back later (Plaid fills in after the first sync; SimpleFIN asked for more).
for (const [from, to] of DIRECTIONS) {
  test(`${from} -> ${to}: the new way's history reaches back twice; starts_on moves back and the counts stay right`, async () => {
    const w = await world();
    const old = await w.way(from), neu = await w.way(to);
    const oldRows = await w.add(old, [["2026-11-20", 500, "SAMPLE RENT"], ...HIST, ["2026-12-29", 12.34, "SAMPLE COFFEE 0042"], ...LATER]);
    const newRows = await w.add(neu, [["2026-12-30", 12.34, "SAMPLE COFFEE"], ...LATER]);
    const real = { n: 6, s: sum([500, 40, 60, 12.34, 25, 7.77]) };
    const h = await w.handOver(neu, old);
    assert.deepEqual(await w.counted(), real);
    // First fill: the fuel stop, dated a day later than the old way did.
    const fill1 = await w.add(neu, [["2026-12-16", 60, "SAMPLE FUEL STOP"]]);
    assert.equal(await w.startsOn(h), "2026-12-16");
    assert.deepEqual(await w.counted(), real, "first fill: once");
    assert.deepEqual(await w.copies(), [{ copy: fill1[0].id, of: oldRows[2].id, how: "sure" }], "the coffee pair went with its moved row; the fuel pair is new");
    assert.equal((await rows("select account_id from public.transactions where id = $1", [oldRows[3].id]))[0].account_id, old.acct, "the old coffee went back");
    // Second fill: the grocer, and a charge the old way never had.
    const fill2 = await w.add(neu, [["2026-12-04", 40, "SAMPLE GROCER"], ["2026-12-08", 9.99, "SAMPLE NEWSSTAND"]]);
    assert.equal(await w.startsOn(h), "2026-12-04");
    assert.deepEqual(await w.counted(), { n: real.n + 1, s: sum([real.s, 9.99]) }, "second fill: once each, the new charge counts");
    assert.deepEqual(await w.copies(), [{ copy: fill2[0].id, of: oldRows[1].id, how: "sure" }]);
    await w.undo(h);
    await w.asIfNever(home([old, oldRows], [neu, [...newRows, ...fill1, ...fill2]]), "undo after fills");
    assert.deepEqual(await w.counted(), { n: 6 + 6, s: sum([real.s, 12.34, 25, 7.77, 60, 40, 9.99]) });
  });
}

// Two real, identical charges right at the boundary: both stay.
for (const [from, to] of DIRECTIONS) {
  const C = (d) => [d, 5, "SAMPLE COFFEE"];
  const B = ["2027-01-02", 25, "SAMPLE BOOKS"];
  for (const v of [
    { name: "one each side (the 29th and the 30th), the old way has both", old: [C("2026-12-29"), C("2026-12-30"), B], neu: [C("2026-12-30"), B], real: [5, 5, 25] },
    { name: "two on the 30th plus one on the 28th, both ways have the 30th's", old: [C("2026-12-28"), C("2026-12-30"), C("2026-12-30"), B], neu: [C("2026-12-30"), C("2026-12-30"), B], real: [5, 5, 5, 25] },
    { name: "two on the 29th that the new way dates the 30th", old: [C("2026-12-29"), C("2026-12-29"), B], neu: [C("2026-12-30"), C("2026-12-30"), B], real: [5, 5, 25], pairs: 2 },
    { name: "two on the 28th, before the new way's reach", old: [C("2026-12-28"), C("2026-12-28"), B], neu: [B], real: [5, 5, 25] },
  ]) {
    test(`${from} -> ${to}: two real $5 coffees at the boundary, ${v.name}: both stay`, async () => {
      const w = await world();
      const old = await w.way(from), neu = await w.way(to);
      const oldRows = await w.add(old, v.old), newRows = await w.add(neu, v.neu);
      const h = await w.handOver(neu, old);
      assert.deepEqual(await w.counted(), { n: v.real.length, s: sum(v.real) }, "every real charge once");
      if (v.pairs) assert.equal((await w.copies()).filter((c) => c.how === "sure").length, v.pairs);
      await w.undo(h);
      await w.asIfNever(home([old, oldRows], [neu, newRows]), "undo");
    });
  }

  test(`${from} -> ${to}: the new way's history reaches back to one of two real coffees (the 20th and 22nd): both stay`, async () => {
    const w = await world();
    const old = await w.way(from), neu = await w.way(to);
    const oldRows = await w.add(old, [C("2026-12-20"), C("2026-12-22"), B]);
    const newRows = await w.add(neu, [B]);
    const h = await w.handOver(neu, old);
    assert.deepEqual(await w.counted(), { n: 3, s: 35 });
    const fill = await w.add(neu, [C("2026-12-22")]); // its window starts the 21st
    assert.equal(await w.startsOn(h), "2026-12-22");
    assert.deepEqual(await w.counted(), { n: 3, s: 35 }, "the 20th's coffee (moved) and the 22nd's (the new way's own) both count");
    await w.undo(h);
    await w.asIfNever(home([old, oldRows], [neu, [...newRows, ...fill]]), "undo");
  });
}

// A link, then statement files into a hand-added account (the only place the app imports a file): no handover exists
// in this direction (0058: a hand-added account can't take over), and a file into a hand-added account meets nothing.
test("a link -> statement files into a hand-added account: what happens today", async () => {
  const w = await world();
  const link = await w.way("simplefin"), file = await w.way("files");
  await w.add(link, [HIST[0], HIST[1], ["2026-12-29", 12.34, "SAMPLE COFFEE"]]);
  await w.add(file, [HIST[1], ["2026-12-29", 12.34, "SAMPLE COFFEE"], LATER[0]]);
  await assert.rejects(w.handOver(file, link), /hand-added account can't take over/);
  assert.deepEqual(await w.copies(), [], "nothing paired");
  assert.deepEqual(await w.counted(), { n: 6, s: sum([40, 60, 12.34, 60, 12.34, 25]) }, "today: the overlap (60.00, 12.34) counts twice");
  // The supported way: remove the link (its rows go with it), and the files count once.
  await q("delete from public.plaid_items where id = $1", [link.item]);
  assert.deepEqual(await w.counted(), { n: 3, s: sum([60, 12.34, 25]) });
});

test("a link -> statement files into a hand-added account, link kept: the overlap should at least be asked about", { todo: "0058/0059 gap: no handover or pair in this direction; see report" }, async () => {
  const w = await world();
  const link = await w.way("simplefin"), file = await w.way("files");
  await w.add(link, [HIST[0], HIST[1]]);
  await w.add(file, [HIST[1], LATER[0]]);
  const pairs = await w.copies();
  assert.ok(pairs.length === 1 && ["review", "sure"].includes(pairs[0].how), "the 60.00 in both is flagged");
});
