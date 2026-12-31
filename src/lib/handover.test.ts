// Run: node --no-warnings src/lib/handover.test.ts
// handOver against a stand-in for the server's client: it reads only the person's rows (that client skips row
// security), hands over sure matches and asks about the rest. Made-up data only.
import assert from "node:assert/strict";
import type { SupabaseClient } from "@supabase/supabase-js";
import { handOver, handoverSuggestions } from "./handover.ts";

type Row = Record<string, unknown>;
function fakeDb(tables: Record<string, Row[]>, rpcError?: string) {
  const calls: { fn: string; args: Row }[] = [];
  const unfiltered: string[] = [];
  const db = {
    from(table: string) {
      const filters: [string, unknown][] = [];
      const q = {
        select: () => q,
        eq: (col: string, val: unknown) => (filters.push([col, val]), q),
        then: (ok: (r: { data: Row[]; error: null }) => unknown) => {
          if (!filters.some(([c]) => c === "user_id")) unfiltered.push(table);
          return Promise.resolve({ data: (tables[table] ?? []).filter((r) => filters.every(([c, v]) => r[c] === v)), error: null }).then(ok);
        },
      };
      return q;
    },
    rpc: async (fn: string, args: Row) => {
      calls.push({ fn, args });
      return rpcError ? { data: null, error: { message: rpcError } } : { data: `h-${calls.length}`, error: null };
    },
  };
  return { db: db as unknown as SupabaseClient, calls, unfiltered };
}

const me = "u-me", them = "u-them";
const items = [
  { id: "i-sf", user_id: me, provider: "simplefin", institution_name: "SimpleFIN", created_at: "2026-11-01T00:00:00Z" },
  { id: "i-pl", user_id: me, provider: "plaid", institution_name: "Sample Fargo", created_at: "2026-12-01T00:00:00Z" },
  { id: "i-x", user_id: them, provider: "plaid", institution_name: "Sample Fargo", created_at: "2026-10-01T00:00:00Z" },
];
const a = (o: Row) => ({ item_id: null, custom_name: null, official_name: null, mask: null, type: "depository", subtype: "checking", manual: false, included: true, ...o });
const accounts = [
  // SimpleFIN names the bank per account, and often sends no mask.
  a({ id: "sf-chk", user_id: me, item_id: "i-sf", name: "Everyday Checking (1234)", official_name: "Sample Fargo" }),
  a({ id: "sf-card", user_id: me, item_id: "i-sf", name: "Card x4242", official_name: "Other Example", type: "credit", subtype: "credit card" }),
  a({ id: "pl-chk", user_id: me, item_id: "i-pl", name: "Checking", mask: "1234" }),
  a({ id: "pl-card", user_id: me, item_id: "i-pl", name: "Card", mask: "4242", type: "credit", subtype: "credit card" }),
  // Another person's identical account: never matched.
  a({ id: "x-chk", user_id: them, item_id: "i-x", name: "Checking", mask: "1234" }),
];

{
  const { db, calls, unfiltered } = fakeDb({ plaid_items: items, accounts, account_handovers: [] });
  const r = await handOver(db, me, "i-pl");
  assert.deepEqual(unfiltered, [], "every read names the person");
  assert.deepEqual(calls, [{ fn: "hand_over", args: { new_acct: "pl-chk", old_acct: "sf-chk", auto: true } }], "the sure one only");
  assert.deepEqual(r.done.map((d) => [d.id, d.from.id, d.to.id]), [["h-1", "sf-chk", "pl-chk"]]);
  assert.deepEqual(r.suggest, [{
    from: { id: "sf-card", name: "Card x4242", institution: "Other Example", last4: "4242", manual: false },
    to: { id: "pl-card", name: "Card", institution: "Sample Fargo", last4: "4242", manual: false },
    why: "other_bank",
  }]);
}
// Already undone: not made again, not asked again.
{
  const { db, calls } = fakeDb({ plaid_items: items, accounts, account_handovers: [{ user_id: me, from_account: "sf-chk", to_account: "pl-chk", state: "undone" }] });
  const r = await handOver(db, me, "i-pl");
  assert.deepEqual(calls, []);
  assert.deepEqual(r.done, []);
  assert.deepEqual(r.suggest.map((s) => s.from.id), ["sf-card"]);
}
// The database refused (something changed since the read): a question instead, nothing thrown.
{
  const { db } = fakeDb({ plaid_items: items, accounts, account_handovers: [] }, "is switched off");
  const err = console.error;
  console.error = () => {};
  const r = await handOver(db, me, "i-pl");
  console.error = err;
  assert.deepEqual(r.done, []);
  assert.deepEqual(r.suggest.map((s) => [s.from.id, s.to.id, s.why]), [["sf-card", "pl-card", "other_bank"], ["sf-chk", "pl-chk", "sure"]]);
}
// Later, on a setup screen: each link against the ones before it. Nothing is made from here.
{
  const { db, calls } = fakeDb({ plaid_items: items, accounts, account_handovers: [] });
  const s = await handoverSuggestions(db, me);
  assert.deepEqual(calls, []);
  assert.deepEqual(s.map((x) => [x.from.id, x.to.id, x.why]), [["sf-chk", "pl-chk", "sure"], ["sf-card", "pl-card", "other_bank"]]);
}
console.log("handover ok");
