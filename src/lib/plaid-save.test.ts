// Run: node --no-warnings src/lib/plaid-save.test.ts
// Saving a Plaid sync against a fake database. Everything here is made up.
import assert from "node:assert/strict";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { RemovedTransaction, Transaction } from "plaid";
import { plaidDate, plaidRow, REMOVE_CHUNK, savePlaidSync } from "./plaid-save.ts";

type Call = { table: string; op: string; rows?: unknown; filters: [string, string, unknown][] };
/** A fake Supabase client: records every call; `fail(call)` returns an error message for the calls it should fail. */
function fakeDb(fail: (c: Call) => string | null = () => null, pending: Record<string, unknown>[] = []) {
  const calls: Call[] = [];
  const query = (table: string) => {
    const c: Call = { table, op: "select", filters: [] };
    const done = () => {
      calls.push(c);
      const msg = fail(c);
      return { data: msg ? null : c.op === "select" ? pending : [], error: msg ? new Error(msg) : null };
    };
    const q = {
      select: () => q,
      upsert: (rows: unknown) => ((c.op = "upsert"), (c.rows = rows), q),
      update: (rows: unknown) => ((c.op = "update"), (c.rows = rows), q),
      delete: () => ((c.op = "delete"), q),
      eq: (k: string, v: unknown) => (c.filters.push(["eq", k, v]), q),
      in: (k: string, v: unknown) => (c.filters.push(["in", k, v]), q),
      then: (ok: (r: unknown) => unknown, bad?: (e: unknown) => unknown) => Promise.resolve(done()).then(ok, bad),
    };
    return q;
  };
  const db = { from: query, rpc: async (fn: string, args: unknown) => (calls.push({ table: `rpc:${fn}`, op: "rpc", rows: args, filters: [] }), { data: 1, error: null }) };
  return { db: db as unknown as SupabaseClient, calls };
}

const item = { id: "item-1", user_id: "user-1" };
const accounts = new Map([["plaid-acct-1", "acct-1"]]);
const txn = (id: string, x: Partial<Transaction> = {}) => ({
  transaction_id: id, account_id: "plaid-acct-1", amount: 42.5, name: "SAMPLE COFFEE", merchant_name: "Sample Coffee", logo_url: null,
  pending: false, pending_transaction_id: null, date: "2026-12-02", authorized_date: null, personal_finance_category: null, ...x,
}) as unknown as Transaction;
const opts = { rules: [], toCat: () => "cat-other" };

// 2. A posted row keeps the day it was made, not the day it posted: bought Nov 30, posted Dec 2, it's November's.
assert.equal(plaidDate({ date: "2026-12-02", authorized_date: "2026-11-30" }), "2026-11-30");
assert.equal(plaidDate({ date: "2026-12-02", authorized_date: null }), "2026-12-02", "no authorized date: the date Plaid gives");
assert.equal(plaidRow(item, accounts, txn("t1", { authorized_date: "2026-11-30" })).date, "2026-11-30");
{
  // The posted row replaces its pending one on the same day, edits carried (carry_pending matches by id, not date).
  const { db, calls } = fakeDb(() => null, [{ plaid_transaction_id: "p1", category_id: "cat-food", custom_name: "Coffee", note: null, ignored: false, tax_deductible: false, tags: [], checked_at: null }]);
  await savePlaidSync(db, item, accounts, { added: [txn("t1", { pending_transaction_id: "p1", authorized_date: "2026-11-30" })], modified: [], removed: [], cursor: "c2" }, opts);
  const up = calls.find((c) => c.op === "upsert")!.rows as { date: string; category_id: string; plaid_transaction_id: string }[];
  assert.deepEqual(up.map((r) => [r.plaid_transaction_id, r.date, r.category_id]), [["t1", "2026-11-30", "cat-food"]]);
  assert.ok(calls.some((c) => c.table === "rpc:carry_pending"));
}

// 3. Removed rows: deleted a few hundred at a time, only the user's own, and a failed delete stops the cursor.
const removed = Array.from({ length: 450 }, (_, i) => ({ transaction_id: `gone-${i}` }) as RemovedTransaction);
{
  const { db, calls } = fakeDb();
  let after = 0;
  await savePlaidSync(db, item, accounts, { added: [txn("t2")], modified: [], removed, cursor: "c3" }, { ...opts, after: async () => void after++ });
  const dels = calls.filter((c) => c.op === "delete");
  assert.deepEqual(dels.map((d) => (d.filters.find((f) => f[0] === "in")![2] as string[]).length), [REMOVE_CHUNK, REMOVE_CHUNK, 50]);
  assert.ok(dels.every((d) => d.filters.some(([op, k, v]) => op === "eq" && k === "user_id" && v === "user-1")), "scoped to the user");
  const saved = calls.at(-1)!;
  assert.deepEqual([saved.table, saved.op, (saved.rows as { cursor: string }).cursor], ["plaid_items", "update", "c3"], "cursor saved last");
  assert.equal(after, 1);
}
{
  const { db, calls } = fakeDb((c) => (c.op === "delete" && (c.filters.find((f) => f[0] === "in")![2] as string[])[0] === "gone-200" ? "statement timeout" : null));
  let after = 0;
  await assert.rejects(savePlaidSync(db, item, accounts, { added: [], modified: [], removed, cursor: "c4" }, { ...opts, after: async () => void after++ }), /statement timeout/);
  assert.equal(calls.some((c) => c.table === "plaid_items"), false, "the cursor doesn't move: the next sync asks for the removals again");
  assert.equal(after, 0);
}
{
  // Any other write failing stops it the same way.
  const { db, calls } = fakeDb((c) => (c.op === "upsert" ? "duplicate key" : null));
  await assert.rejects(savePlaidSync(db, item, accounts, { added: [txn("t3")], modified: [], removed: [], cursor: "c5" }, opts), /duplicate key/);
  assert.equal(calls.some((c) => c.table === "plaid_items"), false);
}
console.log("plaid-save ok");
