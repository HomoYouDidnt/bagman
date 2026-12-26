// Bank links that need the user, or will soon. Pure, no "@/" imports, so link-health.test.ts runs with plain node.
// One list for every place that says so: the banner on every page, the Accounts page, the tray and its notifications.

export type LinkRow = {
  id: string;
  institution_name: string | null;
  provider?: string | null;
  status: string | null; // "ok", or the error code of the last sync that failed (sync-user.ts)
  error?: string | null;
  last_synced_at: string | null;
  created_at?: string | null;
  consent_expires_at?: string | null; // Plaid's consent_expiration_time (migration 0041)
};

// signin: only the user can fix it, by signing in to the bank again (Plaid Link's update mode on Accounts).
// expiring: still syncing, but the bank's permission ends on a date; signing in again renews it.
// waiting: the bank or Plaid is down for now; Bagman tries again on its own. Says so, asks nothing.
// stale: says it's fine but hasn't synced in days. broken: anything else; the message is the bank's own.
export type LinkIssue = { id: string; name: string; kind: "signin" | "expiring" | "waiting" | "stale" | "broken"; text: string; fix: boolean };

export const SIGN_IN = new Set([
  "ITEM_LOGIN_REQUIRED", "INVALID_CREDENTIALS", "INVALID_MFA", "INVALID_UPDATED_USERNAME", "ITEM_LOCKED", "USER_SETUP_REQUIRED",
  "ACCESS_NOT_GRANTED", "NO_ACCOUNTS", "PENDING_EXPIRATION", "PENDING_DISCONNECT", "USER_PERMISSION_REVOKED", "MFA_NOT_SUPPORTED",
]);
const WAIT = new Set([
  "INSTITUTION_DOWN", "INSTITUTION_NOT_RESPONDING", "INSTITUTION_NOT_AVAILABLE", "PRODUCT_NOT_READY", "RATE_LIMIT_EXCEEDED",
  "TRANSACTIONS_LIMIT", "INTERNAL_SERVER_ERROR", "PLANNED_MAINTENANCE", "ITEM_NOT_SUPPORTED_YET", "NETWORK", "ECONNRESET", "ETIMEDOUT",
]);

const DAY = 864e5;
export const EXPIRY_WARN_DAYS = 7;
export const STALE_DAYS = 3;
// A temporary outage that has lasted this long is worth telling the user about after all.
export const WAIT_LIMIT_DAYS = 2;

const days = (ms: number) => Math.max(0, Math.ceil(ms / DAY));
const dayWord = (n: number) => `${n} day${n === 1 ? "" : "s"}`;
const when = (n: number) => (n <= 0 ? "today" : n === 1 ? "tomorrow" : `in ${n} days`);

/** What's wrong with each link, worst first. Links that are fine aren't listed. now: ms since epoch. */
export function linkHealth(rows: LinkRow[], now: number): LinkIssue[] {
  const out: LinkIssue[] = [];
  for (const r of rows) {
    const name = r.institution_name?.trim() || "A bank";
    const bank = r.institution_name?.trim() || "your bank";
    const status = (r.status ?? "ok").trim() || "ok";
    const synced = r.last_synced_at ? Date.parse(r.last_synced_at) : NaN;
    const plaid = !r.provider || r.provider === "plaid";
    if (status !== "ok") {
      if (SIGN_IN.has(status)) {
        out.push({ id: r.id, name, kind: "signin", fix: plaid, text: status === "PENDING_EXPIRATION" || status === "PENDING_DISCONNECT"
          ? `${name}'s link is about to stop. Sign in to ${bank} again to keep it.`
          : `${name} stopped syncing. Sign in to ${bank} again to start it back up.` });
      } else if (WAIT.has(status) && !(synced < now - WAIT_LIMIT_DAYS * DAY)) {
        out.push({ id: r.id, name, kind: "waiting", fix: false, text: `${name} isn't answering right now. Bagman will try again on its own.` });
      } else {
        const why = r.error?.trim();
        out.push({ id: r.id, name, kind: "broken", fix: plaid, text: `${name} stopped syncing${Number.isFinite(synced) ? ` ${dayWord(days(now - synced))} ago` : ""}.${why ? ` The bank says: ${why.replace(/\s+/g, " ").slice(0, 160)}` : ""}` });
      }
      continue;
    }
    const expires = r.consent_expires_at ? Date.parse(r.consent_expires_at) : NaN;
    if (Number.isFinite(expires) && expires - now < EXPIRY_WARN_DAYS * DAY) {
      out.push({ id: r.id, name, kind: expires <= now ? "signin" : "expiring", fix: plaid, text: expires <= now
        ? `${name}'s permission to share has run out. Sign in to ${bank} again to start it back up.`
        : `${name}'s permission to share ends ${when(days(expires - now))}. Sign in to ${bank} again to keep it going.` });
      continue;
    }
    if (Number.isFinite(synced) && now - synced > STALE_DAYS * DAY) {
      out.push({ id: r.id, name, kind: "stale", fix: false, text: `${name} hasn't synced in ${dayWord(days(now - synced))}. Try Sync now on Accounts.` });
    }
  }
  const rank = { signin: 0, broken: 1, expiring: 2, stale: 3, waiting: 4 } as const;
  return out.sort((a, b) => rank[a.kind] - rank[b.kind] || a.name.localeCompare(b.name));
}

/** The ones worth a notification or a banner: everything but a short outage. */
export const needsUser = (issues: LinkIssue[]) => issues.filter((i) => i.kind !== "waiting");
