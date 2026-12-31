// Same bank linked twice: each Plaid link is its own connection with its own copy of every account and transaction.
// Matched on the institution and the accounts' last four digits (and their type, when both sides know it), the way
// Plaid suggests before exchanging a token. One account in two connections is enough to count twice: linking a bank
// again with one more account picked still copies the accounts already there.
// Pure: `node src/lib/links.test.ts` runs it.
type Acct = { mask: string | null; type?: string | null; subtype?: string | null };

const key = (a: Acct) => `${a.type ?? ""}:${a.mask}`;
// The same account: same last four, and the same type and subtype wherever both sides give one (a checking ··1234 and
// a card ··1234 at one bank are two accounts).
export const sameAccount = (a: Acct, b: Acct) => !!a.mask && a.mask === b.mask && (!a.type || !b.type || a.type === b.type) && (!a.subtype || !b.subtype || a.subtype === b.subtype);

/** The accounts in `next` that are already in `existing`. */
export const sharedAccounts = <T extends Acct>(next: T[], existing: Acct[]) => next.filter((a) => existing.some((e) => sameAccount(a, e)));

/** True when any account in the new link (that has a mask) is already in an existing connection to that bank. */
export function sameAccounts(next: Acct[], existing: Acct[]) {
  return sharedAccounts(next, existing).length > 0;
}

/** Connections that copy an earlier one at the same bank (at least one account in both): id -> the earlier connection's id. */
export function duplicateItems(items: { id: string; institution_id: string | null; created_at: string; accounts: Acct[] }[]) {
  const copies = new Map<string, string>();
  const sorted = [...items].sort((a, b) => a.created_at.localeCompare(b.created_at));
  sorted.forEach((it, i) => {
    const first = sorted.slice(0, i).find((e) => !copies.has(e.id) && e.institution_id && e.institution_id === it.institution_id && sameAccounts(it.accounts, e.accounts));
    if (first) copies.set(it.id, first.id);
  });
  return copies;
}

/** A copy that holds exactly the earlier connection's accounts (removing it loses nothing), or not. */
export const wholeCopy = (copy: Acct[], first: Acct[]) => copy.map(key).sort().join() === first.map(key).sort().join();
