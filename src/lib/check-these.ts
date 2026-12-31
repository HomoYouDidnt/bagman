// What the Accounts page's "Check these" card lists (CheckThese.tsx): accounts that look like ones you already have
// (handover.ts) and charges that may be one charge brought in two ways (migration 0059's transaction_copies).
// Pure: `node --no-warnings src/lib/check-these.test.ts` runs it. check-these-load.ts reads the rows.
//
// A pair is only worth a question while it could still count twice, so:
//   review  both rows still count: neither is hidden (by you or by another pair) and both accounts are switched on.
//   hidden  a copy Bagman hid on its own (sure or pending) in the last 30 days, still hidden, on a switched-on account.
// A pair whose row is gone (deleted with its connection) is left out.
import { displayName } from "./format.ts";
import type { HandoverSuggestion } from "./handover.ts";

export type CopyRowIn = { id: string; copy_id: string; of_id: string; how: string; created_at: string };
export type TxnIn = {
  id: string; account_id: string; date: string; amount: number; currency: string | null; name: string; merchant_name: string | null;
  custom_name: string | null; manual: boolean; import_key: string | null; pending: boolean; ignored: boolean;
};
export type AcctIn = { id: string; item_id: string | null; official_name: string | null; included: boolean };
export type ItemIn = { id: string; provider: string | null; institution_name: string | null };

/** One charge as the card shows it. way: where it came from ("Statement file", "Typed in by you", the link's bank). */
export type Charge = { id: string; date: string; amount: number; currency: string | null; name: string; way: string; pending: boolean };
export type CopyPair = { id: string; how: "review" | "sure" | "pending"; copy: Charge; of: Charge };
export type CheckLists = { handovers: HandoverSuggestion[]; review: CopyPair[]; hidden: CopyPair[] };

export const HIDDEN_DAYS = 30;

/** Where a row came from. SimpleFIN names the bank per account (official_name); every other link on the connection. */
export function wayOf(t: Pick<TxnIn, "manual" | "import_key">, a: AcctIn | undefined, items: Map<string, ItemIn>) {
  if (t.manual) return t.import_key ? "Statement file" : "Typed in by you";
  const it = a?.item_id ? items.get(a.item_id) : undefined;
  return (it?.provider === "simplefin" ? a?.official_name : null) || it?.institution_name || "Your bank link";
}

/** The two copy lists, newest charge first. now: ms, for the 30-day window. */
export function copyLists(copies: CopyRowIn[], txns: TxnIn[], accts: AcctIn[], items: ItemIn[], now: number) {
  const tx = new Map(txns.map((t) => [t.id, t]));
  const ac = new Map(accts.map((a) => [a.id, a]));
  const it = new Map(items.map((i) => [i.id, i]));
  const on = (t: TxnIn) => ac.get(t.account_id)?.included === true;
  const charge = (t: TxnIn): Charge => ({
    id: t.id, date: t.date, amount: Number(t.amount), currency: t.currency, name: displayName(t), way: wayOf(t, ac.get(t.account_id), it), pending: t.pending,
  });
  const since = now - HIDDEN_DAYS * 864e5;
  const review: CopyPair[] = [];
  const hidden: CopyPair[] = [];
  const seen = new Set<string>();
  for (const c of copies) {
    if (seen.has(c.id)) continue;
    seen.add(c.id);
    const copy = tx.get(c.copy_id), of = tx.get(c.of_id);
    if (!copy || !of) continue;
    if (c.how === "review") {
      if (copy.ignored || of.ignored || !on(copy) || !on(of)) continue;
      review.push({ id: c.id, how: "review", copy: charge(copy), of: charge(of) });
    } else if (c.how === "sure" || c.how === "pending") {
      const at = Date.parse(c.created_at);
      if (!(at >= since) || !copy.ignored || !on(copy)) continue;
      hidden.push({ id: c.id, how: c.how, copy: charge(copy), of: charge(of) });
    }
  }
  const newest = (a: CopyPair, b: CopyPair) => b.copy.date.localeCompare(a.copy.date) || a.id.localeCompare(b.id);
  return { review: review.sort(newest), hidden: hidden.sort(newest) };
}

/** One question per pair of accounts: the same pair can come up from more than one link. */
export function uniqueHandovers(list: HandoverSuggestion[]) {
  const seen = new Set<string>();
  return list.filter((s) => {
    const k = `${s.from.id}>${s.to.id}`;
    if (seen.has(k) || s.from.id === s.to.id) return false;
    seen.add(k);
    return true;
  });
}

/** Why Bagman didn't just do it, in plain words. */
export const WHY: Record<HandoverSuggestion["why"], string> = {
  sure: "Same bank, kind and last four.",
  other_bank: "Same last four and kind, but the banks' names differ.",
  kind_differs: "Same last four, but a different kind of account.",
  no_last_four: "Same kind of account, with no last four to compare.",
  several: "More than one account you have could be this one.",
};

/** The short line over the hidden list. */
export const hiddenLine = (n: number) =>
  n === 1 ? "1 charge was hidden as a copy of one you already had." : `${n} charges were hidden as copies of ones you already had.`;

export const isEmpty = (l: CheckLists) => !l.handovers.length && !l.review.length && !l.hidden.length;
