// Plaid's free Trial plan: 10 bank links per Plaid account, for good. Removing a bank never gives its link back, and
// linking the same bank twice uses two (plaid.com/docs/account/billing, read 2026-12-14). Plaid's dashboard is the
// final word; Bagman counts the links it made itself. Pure: `node src/lib/link-guard.test.ts` runs it.
export const FREE_LINKS = 10;

export type LogRow = { env: string; plaid_client: string | null; institution_name: string | null; institution_id: string | null };

/** Real-bank links made with these keys, removed ones included. Links from before the log count toward the keys in use. */
export function linksUsed(log: LogRow[], tag: string | null) {
  return log.filter((r) => r.env === "production" && (r.plaid_client === null || r.plaid_client === tag)).length;
}

export function linkCountText(used: number) {
  const left = Math.max(0, FREE_LINKS - used);
  return `${used} of ${FREE_LINKS} free bank links used${used >= FREE_LINKS ? ". Plaid's free plan has none left" : left <= 2 ? `, ${left} left` : ""}`;
}

/** Banks linked before with these keys, by name, for "already linked" warnings. */
export function linkedBefore(log: LogRow[], tag: string | null) {
  return [...new Set(log.filter((r) => r.env === "production" && (r.plaid_client === null || r.plaid_client === tag)).map((r) => r.institution_name ?? "A bank"))];
}

export const REMOVE_WARNING = "On Plaid's free plan, removing a bank never gives its free link back. If it stopped working, use Reconnect instead.";
