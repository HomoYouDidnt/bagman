// One active way per real account. Right after a link saves its accounts and first rows, handOver finds the accounts
// in it that the person already has another way (a statement file's account, an earlier SimpleFIN or Plaid link) and
// has the database hand them over (migration 0058): the new account takes over from its first row, the old one's
// earlier rows move onto it and the old one is switched off. Sure matches are made; the rest come back as questions.
// Takes the server's client (createAdminClient), which skips row security, so every read names the person.
// No "@/" imports: handover.test.ts runs it with plain node against a stand-in client.
import type { SupabaseClient } from "@supabase/supabase-js";
import { matchHandovers, maskFromName, type Side, type Why } from "./handover-match.ts";

type Item = { id: string; provider: string | null; institution_name: string | null; created_at: string };
type Acct = { id: string; item_id: string | null; name: string; custom_name: string | null; official_name: string | null; mask: string | null;
  type: string; subtype: string | null; manual: boolean; included: boolean };
type Row = { from_account: string; to_account: string; state: "active" | "undone" | "declined" };

/** One account as the setup screens show it in a question. */
export type HandoverSide = { id: string; name: string; institution: string | null; last4: string | null; manual: boolean };
/** "Is this the same account?" Confirm: rpc("hand_over", { new_acct: to.id, old_acct: from.id }). No: rpc("decline_handover", same). */
export type HandoverSuggestion = { from: HandoverSide; to: HandoverSide; why: Why };
export type HandoverResult = { done: { id: string; from: HandoverSide; to: HandoverSide }[]; suggest: HandoverSuggestion[] };

// SimpleFIN names the bank per account (accounts.official_name); every other way names it on the connection.
const institution = (a: Acct, items: Map<string, Item>) => {
  const it = a.item_id ? items.get(a.item_id) : null;
  if (!it) return null;
  return (it.provider === "simplefin" ? a.official_name : null) || it.institution_name;
};
const side = (a: Acct, items: Map<string, Item>): Side => ({ ...a, institution: institution(a, items) });
const show = (a: Acct, items: Map<string, Item>): HandoverSide => ({ id: a.id, name: a.custom_name || a.name, institution: institution(a, items), last4: a.mask || maskFromName(a.name), manual: a.manual });

async function load(db: SupabaseClient, userId: string) {
  const [{ data: items, error: e1 }, { data: accts, error: e2 }, { data: recs, error: e3 }] = await Promise.all([
    db.from("plaid_items").select("id, provider, institution_name, created_at").eq("user_id", userId),
    // every account: a switched-off one is matched only to be left alone, and its id names what took it over
    db.from("accounts").select("id, item_id, name, custom_name, official_name, mask, type, subtype, manual, included").eq("user_id", userId),
    db.from("account_handovers").select("from_account, to_account, state").eq("user_id", userId),
  ]);
  if (e1 || e2 || e3) throw e1 ?? e2 ?? e3;
  const decided = new Set<string>();
  for (const r of (recs ?? []) as Row[]) {
    decided.add(`${r.from_account}>${r.to_account}`);
    if (r.state === "active") decided.add(`*>${r.to_account}`);
  }
  return { items: new Map(((items ?? []) as Item[]).map((i) => [i.id, i])), accts: (accts ?? []) as Acct[], decided };
}

const plan = (accts: Acct[], items: Map<string, Item>, decided: Set<string>, itemId: string, older?: (a: Acct) => boolean) => {
  const fresh = accts.filter((a) => a.item_id === itemId);
  const existing = accts.filter((a) => a.item_id !== itemId && (!older || older(a)));
  return matchHandovers(fresh.map((a) => side(a, items)), existing.map((a) => side(a, items)), decided);
};

/**
 * Call right after a link saves its accounts and first rows (linkItem, linkFeed). Safe to call again: a handover
 * already made is left as it is, and a pair the person undid or said no to isn't made again.
 */
export async function handOver(db: SupabaseClient, userId: string, itemId: string): Promise<HandoverResult> {
  const { items, accts, decided } = await load(db, userId);
  const byId = new Map(accts.map((a) => [a.id, a]));
  const { auto, suggest } = plan(accts, items, decided, itemId);
  const done: HandoverResult["done"] = [];
  const ask = [...suggest];
  for (const p of auto) {
    const { data, error } = await db.rpc("hand_over", { new_acct: p.to, old_acct: p.from, auto: true });
    if (error) {
      // Something changed since the read (the person switched it off): ask instead.
      console.error("[bagman] handover:", error.message);
      ask.push({ ...p, why: "sure" });
    } else if (data) done.push({ id: data as string, from: show(byId.get(p.from)!, items), to: show(byId.get(p.to)!, items) });
  }
  return { done, suggest: ask.map((p) => ({ from: show(byId.get(p.from)!, items), to: show(byId.get(p.to)!, items), why: p.why ?? "sure" })) };
}

/** Every open question, for a screen opened later: each link against the ones before it and the hand-added accounts. */
export async function handoverSuggestions(db: SupabaseClient, userId: string): Promise<HandoverSuggestion[]> {
  const { items, accts, decided } = await load(db, userId);
  const byId = new Map(accts.map((a) => [a.id, a]));
  const order = [...items.values()].sort((a, b) => a.created_at.localeCompare(b.created_at));
  const out: HandoverSuggestion[] = [];
  order.forEach((it, i) => {
    const before = new Set(order.slice(0, i).map((x) => x.id));
    const { auto, suggest } = plan(accts, items, decided, it.id, (a) => a.manual || (!!a.item_id && before.has(a.item_id)));
    // A sure match that wasn't made (the link came before 0.5.5) is a question here: nothing moves without a link or a tap.
    for (const p of [...auto, ...suggest]) out.push({ from: show(byId.get(p.from)!, items), to: show(byId.get(p.to)!, items), why: p.why ?? "sure" });
  });
  return out;
}
