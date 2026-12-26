// Sync now, asking the bank first: Plaid's /transactions/refresh makes Plaid check the bank right away instead of on
// its own one to four times a day. Pure of "@/" imports: `node src/lib/refresh.test.ts` runs it with fakes, and
// refresh-job.ts wires in Plaid and the database.
//
// How Bagman knows the bank answered, with no webhook (it runs on a PC with no public address): /item/get's
// status.transactions.last_successful_update "will update each time Plaid successfully connects with the
// institution, regardless of whether any new data is available in the update", and last_failed_update each time it
// fails (plaid.com/docs/api/items, read 2026-12-26). A refresh is Plaid connecting to the bank, so either moving past
// the value read just before the ask means the bank answered. Plaid doesn't say outright that a refresh moves them, so
// each round also peeks at /transactions/sync from the saved cursor (one row, nothing saved): new rows there count as an
// answer too. Whatever happens, the normal sync runs at the end, so anything Plaid already had comes in.
import { linkHealth, SIGN_IN, type LinkRow } from "./link-health.ts";

export type RefreshItem = LinkRow & {
  provider?: string | null;
  institution_id?: string | null;
  access_token: string | null;
  refresh_asked_at?: string | null; // last time Bagman asked this bank (migration 0055)
  refresh_blocked?: string | null; // "keys" or "bank": Plaid said no; rechecked a day later or with other keys
  refresh_blocked_at?: string | null;
  refresh_blocked_keys?: string | null; // a one-way tag of the Plaid keys that were told no
};

export const ASK_WINDOW_MIN = 15; // a bank is asked at most once in this long; Plaid allows 2 a minute per bank
export const BLOCK_DAYS = 1; // "not on your plan" is checked again after a day
export const WAIT_MS = 60_000; // how long every bank together gets to answer, before the normal sync
export const STEPS = [2000, 3000, 5000, 8000]; // waits between looks; the last repeats
export const GRACE_MS = 3000; // after the bank answers, one more look for rows still on their way
const CALL_MS = 15_000; // no single Plaid call may hold things up longer than this
export const DEMO_TOKEN = "access-sandbox-demo-";

// Banks Plaid says send no pending charges, only posted ones. USAA: support.plaid.com, "Why are pending transactions
// missing for USAA?" ("USAA's API does not return pending transactions to Plaid"), read 2026-12-26.
const POSTED_ONLY = [/\busaa\b/i];
export const postedOnly = (name: string | null | undefined) => !!name && POSTED_ONLY.some((r) => r.test(name));

export type Plan =
  | { kind: "ask" }
  | { kind: "quiet" } // the made-up bank or a non-Plaid feed: nothing to ask, it just syncs
  | { kind: "off" } // the setting is off
  | { kind: "repair"; signin: boolean; text: string } // a broken link keeps its repair message
  | { kind: "recent"; minutes: number }
  | { kind: "blocked"; why: "keys" | "bank" | "credits" };

/** What Sync now does with one connection, before anything is asked. now: ms since epoch. keys: tag of the keys in use. */
export function planItem(item: RefreshItem, { now, on, keys }: { now: number; on: boolean; keys: string | null }): Plan {
  if ((item.provider ?? "plaid") !== "plaid" || !item.access_token || item.access_token.startsWith(DEMO_TOKEN)) return { kind: "quiet" };
  const status = (item.status ?? "ok").trim() || "ok";
  if (status !== "ok") {
    const issue = linkHealth([item], now)[0];
    return { kind: "repair", signin: SIGN_IN.has(status), text: issue?.text ?? `${nameOf(item)} stopped syncing.` };
  }
  if (!on) return { kind: "off" };
  const blockedAt = item.refresh_blocked_at ? Date.parse(item.refresh_blocked_at) : NaN;
  if (item.refresh_blocked && now - blockedAt < BLOCK_DAYS * 864e5 && (item.refresh_blocked_keys ?? null) === keys)
    return { kind: "blocked", why: item.refresh_blocked === "bank" ? "bank" : item.refresh_blocked === "credits" ? "credits" : "keys" };
  const asked = item.refresh_asked_at ? Date.parse(item.refresh_asked_at) : NaN;
  if (now - asked < ASK_WINDOW_MIN * 60_000 && now >= asked) return { kind: "recent", minutes: Math.floor((now - asked) / 60_000) };
  return { kind: "ask" };
}

export type Refusal = "bank" | "keys" | "credits" | "rate" | "signin" | "error";
/** What a failed /transactions/refresh means (plaid.com/docs/errors, read 2026-12-26). */
export function classify(code: string): Refusal {
  if (code === "PRODUCTS_NOT_SUPPORTED") return "bank"; // this bank, or this item (Capital One cards only)
  // The add-on isn't on these keys' plan, or not in this environment, or not on this link.
  if (code === "INVALID_PRODUCT" || code === "PRODUCT_NOT_ENABLED" || code === "SANDBOX_PRODUCT_NOT_ENABLED") return "keys";
  if (code === "CREDITS_EXHAUSTED") return "credits";
  if (code === "TRANSACTIONS_REFRESH_LIMIT" || code === "RATE_LIMIT" || code === "RATE_LIMIT_EXCEEDED" || code === "INSTITUTION_RATE_LIMIT") return "rate";
  if (SIGN_IN.has(code)) return "signin";
  return "error";
}

export type Stamp = { ok: string | null; failed: string | null } | null;
const later = (a: string | null | undefined, b: string | null | undefined) => !!a && (!b || Date.parse(a) > Date.parse(b));

/** Resolves to `fallback` if `p` takes longer than ms; a hung call never holds Sync now. */
export function within<T>(p: Promise<T>, ms: number, fallback: () => T, timer: (ms: number) => Promise<void>): Promise<T> {
  return Promise.race([p, timer(Math.max(0, ms)).then(fallback)]);
}

export type WaitDeps = {
  stamp: (item: RefreshItem) => Promise<Stamp>; // /item/get's status.transactions
  peek: (item: RefreshItem) => Promise<boolean>; // /transactions/sync from the saved cursor has something
  sleep: (ms: number) => Promise<void>;
  timer?: (ms: number) => Promise<void>; // for cutting off a slow call; sleep when not given
  now: () => number;
};
export type Answer = "answered" | "failed" | "new" | "timeout";

/** Looks, with growing gaps, until the bank answered (or failed to), rows show up, or the deadline. */
export async function waitForAnswer(item: RefreshItem, before: Stamp, deps: WaitDeps, deadline: number): Promise<Answer> {
  const timer = deps.timer ?? deps.sleep;
  const peek = () => within(deps.peek(item).catch(() => false), Math.min(CALL_MS, deadline - deps.now()), () => false, timer);
  for (let i = 0; deps.now() < deadline; i++) {
    await deps.sleep(Math.min(STEPS[Math.min(i, STEPS.length - 1)], deadline - deps.now()));
    const s = await within(deps.stamp(item).catch(() => null), Math.min(CALL_MS, Math.max(0, deadline - deps.now())), () => null, timer);
    if (s && later(s.failed, before?.failed)) return "failed";
    if (s && later(s.ok, before?.ok)) {
      if (await peek()) return "new";
      if (deps.now() + GRACE_MS < deadline) {
        await deps.sleep(GRACE_MS);
        if (await peek()) return "new";
      }
      return "answered";
    }
    if (deps.now() < deadline && (await peek())) return "new";
  }
  return "timeout";
}

export type SyncResult = { id: string; added: number; modified?: number; removed?: number; error?: string };
export type Patch = Partial<Pick<RefreshItem, "refresh_asked_at" | "refresh_blocked" | "refresh_blocked_at" | "refresh_blocked_keys">>;
export type RunDeps = WaitDeps & {
  refresh: (item: RefreshItem) => Promise<void>; // throws with a Plaid error code (code)
  sync: (item: RefreshItem) => Promise<SyncResult>; // one connection; records its own status, never throws
  syncRest: (skip: Set<string>) => Promise<SyncResult[]>; // the normal sync of every other connection
  save: (id: string, patch: Patch) => Promise<void>;
  later?: (item: RefreshItem) => void; // one more sync in a few minutes, for a bank that hasn't answered yet
  progress?: (phase: "asking" | "syncing") => void;
  log?: (...a: unknown[]) => void;
};

export type Bank = { id: string; name: string; outcome: Plan["kind"] | Answer | Refusal; added: number; text: string | null };
export type Report = { added: number; results: SyncResult[]; banks: Bank[]; lines: string[]; asked: number };

const nameOf = (i: { institution_name: string | null }) => i.institution_name?.trim() || "Your bank";
const n = (k: number) => `${k} new`;
const ago = (m: number) => (m < 1 ? "just now" : m === 1 ? "1 minute ago" : `${m} minutes ago`);
const PLAID_HAD = "got what Plaid already had";
const nothingNew = (name: string) => `nothing new yet.${postedOnly(name) ? ` ${name} sends charges once they post, not while pending.` : ""}`;
export const KEYS_LINE = "Your Plaid keys don't include on-demand refresh; Sync now gets what Plaid already has.";
export const CREDITS_LINE = "Plaid says your plan has no on-demand asks left right now; Sync now gets what Plaid already has.";

/** The words for one bank. null: nothing to say about asking (the count covers it). */
export function bankText(name: string, outcome: Bank["outcome"], added: number, { minutes = 0, repair = "", syncError = "" } = {}): string | null {
  const had = added ? `${PLAID_HAD} (${n(added)})` : PLAID_HAD;
  if (syncError && SIGN_IN.has(syncError)) return `${name} needs you to sign in again.`;
  if (syncError && outcome !== "repair") return `${name} didn't sync just now; Accounts says why.`;
  switch (outcome) {
    case "answered": case "new": return added ? `Asked ${name}; ${n(added)}.` : `Asked ${name}; ${nothingNew(name)}`;
    case "timeout": return `Asked ${name}; ${added ? `${n(added)} so far` : "no answer yet"}. Bagman looks again in a few minutes.`;
    case "failed": return `Asked ${name}, but it didn't answer Plaid; ${had}.`;
    case "recent": return `Asked ${name} ${ago(minutes)}; ${added ? `${n(added)}.` : nothingNew(name)}`;
    case "bank": return `${name} doesn't allow asking on demand; ${had}.`;
    case "rate": return `Asked ${name} too often; try again in ${Math.max(1, minutes)} minutes; ${had}.`;
    case "signin": return `${name} needs you to sign in again.`;
    case "repair": return repair || `${name} needs you to sign in again.`;
    case "error": return `Couldn't ask ${name} just now; ${had}.`;
    default: return null; // ask (never final), quiet, off, keys, credits: the summary says it
  }
}

/** Sync now with asking: every bank asked at once, one shared deadline, then the normal sync for the rest. */
export async function runRefresh(items: RefreshItem[], opts: { now: number; on: boolean; keys: string | null; waitMs?: number }, deps: RunDeps): Promise<Report> {
  const log = deps.log ?? (() => {});
  const deadline = opts.now + (opts.waitMs ?? WAIT_MS);
  const plans = new Map(items.map((i) => [i.id, planItem(i, opts)]));
  const asks = items.filter((i) => plans.get(i.id)!.kind === "ask");
  const outcome = new Map<string, Bank["outcome"]>();
  const synced = new Map<string, SyncResult>();
  const at = () => new Date(deps.now()).toISOString();
  const save = (id: string, p: Patch) => deps.save(id, p).catch((e) => log("[bagman] refresh: couldn't save", id, e));
  const timer = deps.timer ?? deps.sleep;

  if (asks.length) deps.progress?.("asking");
  await Promise.all(asks.map(async (item) => {
    try {
      const before = await within(deps.stamp(item).catch(() => null), CALL_MS, () => null, timer);
      const asked = await within(deps.refresh(item).then(() => null, (e) => e ?? {}), Math.max(0, deadline - deps.now()), () => ({ code: "TIMEOUT" }), timer);
      if (asked) {
        const code = String((asked as { code?: unknown }).code ?? "ERROR");
        const why = classify(code);
        log("[bagman] refresh refused:", item.id, code);
        outcome.set(item.id, why);
        if (why === "rate") await save(item.id, { refresh_asked_at: at() });
        if (why === "bank" || why === "keys" || why === "credits") await save(item.id, { refresh_blocked: why, refresh_blocked_at: at(), refresh_blocked_keys: opts.keys });
        return;
      }
      await save(item.id, { refresh_asked_at: at(), refresh_blocked: null, refresh_blocked_at: null, refresh_blocked_keys: null });
      const answer = await waitForAnswer(item, before, deps, deadline);
      outcome.set(item.id, answer);
      if (answer === "timeout") return deps.later?.(item);
      synced.set(item.id, await deps.sync(item));
    } catch (e) {
      log("[bagman] refresh:", item.id, e);
      outcome.set(item.id, "error");
    }
  }));

  // The normal sync, for every connection the asking didn't already sync: whatever went wrong above, this still runs.
  deps.progress?.("syncing");
  let rest: SyncResult[] = [];
  try {
    rest = await deps.syncRest(new Set(synced.keys()));
  } catch (e) {
    log("[bagman] sync:", e);
  }
  const results = [...synced.values(), ...rest.filter((r) => !synced.has(r.id))];
  const byId = new Map(results.map((r) => [r.id, r]));

  const banks: Bank[] = items.map((item) => {
    const plan = plans.get(item.id)!;
    const name = nameOf(item);
    const r = byId.get(item.id);
    const added = r?.added ?? 0;
    const o: Bank["outcome"] = outcome.get(item.id) ?? (plan.kind === "blocked" ? plan.why : plan.kind);
    const minutes = plan.kind === "recent" ? plan.minutes : o === "rate" ? ASK_WINDOW_MIN : 0;
    const repair = plan.kind === "repair" ? (plan.signin ? "" : plan.text) : "";
    return { id: item.id, name, outcome: o, added, text: bankText(name, o, added, { minutes, repair, syncError: r?.error }) };
  });
  const added = results.reduce((s, r) => s + (r.added ?? 0), 0);
  const lines = banks.map((b) => b.text).filter((t): t is string => !!t);
  if (banks.some((b) => b.outcome === "keys")) lines.push(KEYS_LINE);
  if (banks.some((b) => b.outcome === "credits")) lines.push(CREDITS_LINE);
  return { added, results, banks, lines, asked: asks.length };
}

/** "3 new" or "Up to date": the button's own word when it's done. */
export const headline = (r: Pick<Report, "added">) => (r.added ? n(r.added) : "Up to date");

// One Sync now at a time for a person: a second press, another tab or the tray's Sync while one runs joins it, so a
// bank is never asked twice at once. A finished one is kept a while so the button can read its result.
export type Job = { id: string; user: string; started: number; phase: "asking" | "syncing" | "done"; report: Report | null; promise: Promise<Report> };
export function jobs({ keepMs = 10 * 60_000, now = () => Date.now() } = {}) {
  const byUser = new Map<string, Job>();
  let seq = 0;
  return {
    running: (user: string) => { const j = byUser.get(user); return j && j.phase !== "done" ? j : null; },
    get: (user: string, id?: string | null) => { const j = byUser.get(user); return j && (!id || j.id === id) && (j.phase !== "done" || now() - j.started < keepMs) ? j : null; },
    start(user: string, run: (progress: (p: "asking" | "syncing") => void) => Promise<Report>): { job: Job; joined: boolean } {
      const cur = byUser.get(user);
      if (cur && cur.phase !== "done") return { job: cur, joined: true };
      const job: Job = { id: `${now().toString(36)}-${++seq}`, user, started: now(), phase: "asking", report: null, promise: null as unknown as Promise<Report> };
      job.promise = Promise.resolve().then(() => run((p) => { if (job.phase !== "done") job.phase = p; })).then((r) => {
        job.report = r;
        job.phase = "done";
        return r;
      }, (e) => {
        job.phase = "done";
        job.report = { added: 0, results: [], banks: [], lines: ["Sync didn't finish. Try again in a moment."], asked: 0 };
        throw e;
      });
      job.promise.catch(() => {});
      byUser.set(user, job);
      return { job, joined: false };
    },
  };
}
