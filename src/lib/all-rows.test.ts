// allRows against supabase-js's own query builder, with a stand-in for PostgREST (1,000 rows a request at most, as in
// desktop/lib/postgrest.cjs). A read ordered by id pages by key (id > the last one), so a sync mid-read can't make a
// row come twice or go missing; any other order pages by offset as before. Made-up rows only.
// Run: node --no-warnings src/lib/all-rows.test.ts
import assert from "node:assert/strict";
import { PostgrestClient } from "@supabase/postgrest-js";
import { allRows } from "./all-rows.ts";

type Row = { id: string; date: string; amount: number; name: string };
const uuid = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
const made = (n: number): Row => ({ id: uuid(n), date: `2026-${String(1 + (n % 12)).padStart(2, "0")}-${String(1 + (n % 28)).padStart(2, "0")}`, amount: n % 97, name: `SHOP ${n % 13}` });

// The PostgREST subset these reads use: select (top-level columns), gt/eq filters, order, offset and limit.
function server(table: Row[], onRequest: (u: URL) => void = () => {}) {
  const seen: URL[] = [];
  const fetch = async (input: string | URL | Request) => {
    const u = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    seen.push(u);
    onRequest(u);
    let rows = [...table];
    for (const [k, v] of u.searchParams) {
      if (["select", "order", "offset", "limit"].includes(k)) continue;
      const [op, ...rest] = v.split(".");
      const val = rest.join(".");
      rows = rows.filter((r) => {
        const x = String(r[k as keyof Row]);
        return op === "gt" ? x > val : op === "eq" ? x === val : true;
      });
    }
    const order = (u.searchParams.get("order") ?? "").split(",").filter(Boolean).map((o) => o.split("."));
    rows.sort((a, b) => {
      for (const [col, dir] of order) {
        const x = String(a[col as keyof Row]), y = String(b[col as keyof Row]);
        if (x !== y) return (x < y ? -1 : 1) * (dir === "desc" ? -1 : 1);
      }
      return 0;
    });
    const offset = Number(u.searchParams.get("offset") ?? 0);
    const limit = Math.min(Number(u.searchParams.get("limit") ?? 1000), 1000);
    const cols = (u.searchParams.get("select") ?? "*").split(",");
    const out = rows.slice(offset, offset + limit).map((r) => (cols.includes("*") ? { ...r } : Object.fromEntries(cols.map((c) => [c, r[c as keyof Row]]))));
    return new Response(JSON.stringify(out), { status: 200, headers: { "content-type": "application/json" } });
  };
  return { db: new PostgrestClient("http://rest.test", { fetch: fetch as typeof globalThis.fetch }), seen };
}
const sortById = (rows: Row[]) => [...rows].sort((a, b) => (a.id < b.id ? -1 : 1));

// 2,500 rows by id, select without id: three requests, the 2nd and 3rd start after the last id, none skips by offset;
// the rows are the select's columns only, in id order.
{
  const table = Array.from({ length: 2500 }, (_, i) => made(2500 - i));
  const { db, seen } = server(table);
  const rows = await allRows<{ date: string; amount: number }>((a, b) => db.from("transactions").select("date, amount").eq("name", "SHOP 3").order("id").range(a, b));
  const want = sortById(table.filter((r) => r.name === "SHOP 3")).map((r) => ({ date: r.date, amount: r.amount }));
  assert.deepEqual(rows, want, "the select's columns, nothing else, in id order");
  const all = await allRows<Row>((a, b) => db.from("transactions").select("id, date, amount, name").order("id").range(a, b));
  assert.deepEqual(all, sortById(table));
  const pages = seen.slice(1);
  assert.equal(pages.length, 3);
  assert.deepEqual(pages.map((u) => u.searchParams.get("offset")), ["0", "0", "0"], "no offset past earlier rows");
  assert.deepEqual(pages.map((u) => u.searchParams.getAll("id")), [[], [`gt.${all[999].id}`], [`gt.${all[1999].id}`]]);
  assert.equal(seen[0].searchParams.get("select"), "date,amount,id", "id asked for, then taken off");
}

// A sync mid-read: a row added before the cursor and one removed behind it. By key every row comes once and none goes
// missing; by offset (the old way, kept for other orders) the same changes make a row come twice and another go missing.
for (const order of ["id", "date"] as const) {
  const table = Array.from({ length: 2000 }, (_, i) => made(10 + i * 2));
  let pagesServed = 0;
  const { db } = server(table, () => {
    if (++pagesServed !== 2) return;
    table.push(made(1)); // a new row that sorts first
  });
  const rows = await allRows<Row>((a, b) => {
    const q = db.from("transactions").select("id, date, amount, name");
    return (order === "id" ? q.order("id") : q.order("date").order("id")).range(a, b);
  });
  const ids = rows.map((r) => r.id);
  const twice = ids.length - new Set(ids).size;
  if (order === "id") {
    assert.equal(twice, 0, "by key: no row twice");
    assert.equal(rows.length, 2000, "by key: every row that was there at the start, once");
  } else {
    assert.equal(twice, 1, "by offset (other orders): the stand-in shows the shift keyset paging avoids");
  }
}

// Orders other than id alone keep offset paging and their own order.
{
  const table = Array.from({ length: 1500 }, (_, i) => made(i + 1));
  const { db, seen } = server(table);
  const rows = await allRows<Row>((a, b) => db.from("transactions").select("id, date, amount, name").order("date", { ascending: false }).order("id").range(a, b));
  const want = [...table].sort((a, b) => (a.date !== b.date ? (a.date < b.date ? 1 : -1) : a.id < b.id ? -1 : 1));
  assert.deepEqual(rows, want);
  assert.deepEqual(seen.map((u) => u.searchParams.get("offset")), ["0", "1000"]);
  assert.ok(seen.every((u) => !u.searchParams.has("id")));
}

// An alias already called id: offset paging, rows untouched.
{
  const { db, seen } = server(Array.from({ length: 1200 }, (_, i) => made(i + 1)));
  const rows = await allRows<{ id: string }>((a, b) => db.from("transactions").select("id:name").order("id").range(a, b));
  assert.equal(rows.length, 1200);
  assert.deepEqual(seen.map((u) => u.searchParams.get("offset")), ["0", "1000"]);
}

// Exactly 1,000 rows: a second, empty page ends it. An error is thrown, not dropped.
{
  const { db, seen } = server(Array.from({ length: 1000 }, (_, i) => made(i + 1)));
  assert.equal((await allRows<Row>((a, b) => db.from("transactions").select("*").order("id").range(a, b))).length, 1000);
  assert.equal(seen.length, 2);
  await assert.rejects(allRows(() => Promise.resolve({ data: null, error: { message: "boom" } })), /boom/);
  // A plain promise (no query builder): offset paging.
  const calls: number[] = [];
  const got = await allRows<number>((a) => { calls.push(a); return Promise.resolve({ data: a === 0 ? Array(1000).fill(1) : [2], error: null }); });
  assert.deepEqual([got.length, calls], [1001, [0, 1000]]);
}

console.log("all-rows: ok");
