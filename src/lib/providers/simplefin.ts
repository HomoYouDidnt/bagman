// SimpleFIN Bridge: the person pays SimpleFIN ($1.50 a month or $15 a year, to them), links their banks there, and pastes
// one setup token into Bagman. No Plaid developer account and no keys on this computer. Pure mapping plus fetch, no "@/"
// imports, so simplefin.test.ts runs with plain node.
// From the protocol (https://www.simplefin.org/protocol.html, v2) and the Bridge's developer page
// (https://beta-bridge.simplefin.org/info/developers), read 2026-12-31:
//   - The setup token is a claim URL in Base64. A POST to it (no body) returns the access URL, https://user:pass@host/simplefin,
//     once: a second claim is 403. So the access URL is kept the moment it arrives, sealed, and never logged.
//   - GET <access>/accounts?version=2&start-date=&end-date=&pending=1 with Basic auth. 403: access revoked or wrong;
//     402: payment required. Amounts and balances are numeric strings, positive = money in. Dates are Unix seconds.
//   - The Bridge expects 24 requests a day or fewer (past that, warnings, then the token is turned off) and at most 90
//     days per request. Banks update about once a day there. Bagman asks at most once an hour and 20 times a day, a
//     window of 89 days at most, overlapping the last one by 5 days as the Bridge advises.
// Tested against a stand-in of the protocol, not a real bank (simplefin.test.ts).
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import type { FeedAccount, FeedTxn } from "./feeds.ts";

type Fetch = typeof fetch;
// https only, except this computer itself (the test stand-in): a sign-in sent in the clear anywhere else is refused.
const ACCESS = new RegExp(String.raw`^(?:https:\/\/|http:\/\/)[^/\s:@]+:[^/\s@]+@\S+$`, "i");
const safeHost = (u: string) => { try { const x = new URL(u); return x.protocol === "https:" || (x.protocol === "http:" && (x.hostname === "127.0.0.1" || x.hostname === "localhost")); } catch { return false; } };
export type SfinError = Error & { code: string; status?: number };
const fail = (code: string, message: string, status?: number): SfinError => Object.assign(new Error(message), { code, status });

export const WINDOW_DAYS = 89; // the Bridge serves 90 days a request; one day short, so a slow clock never asks for 91
export const OVERLAP_DAYS = 5;
export const MIN_GAP_MS = 60 * 60 * 1000;
export const PER_DAY = 20; // the Bridge's line is 24; 4 to spare for a person's own presses on a slow day

// ---- The token ----
/** A pasted setup token to its claim URL, or an access URL pasted by someone who already claimed one elsewhere.
 *  Plain words for each wrong paste: these are the messages the person reads. */
export function readToken(raw: string): { claim: string } | { access: string } {
  const s = (raw ?? "").replace(/\s+/g, "");
  if (!s) throw fail("SFIN_EMPTY", "Paste the setup token from SimpleFIN first.");
  if (ACCESS.test(s) && safeHost(s)) return { access: s };
  if (/^https?:\/\//i.test(s)) throw fail("SFIN_URL", "That's a web address, not a setup token. In SimpleFIN, make a setup token (My Account, Apps, New Connection) and paste the long code it shows.");
  if (!/^[A-Za-z0-9+/=_-]+$/.test(s)) throw fail("SFIN_SHAPE", "That doesn't look like a SimpleFIN setup token. Copy the whole token from SimpleFIN and paste it here.");
  let url = "";
  try { url = Buffer.from(s.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8").trim(); } catch { /* falls through */ }
  if (!/^https?:\/\/[^\s]+\/claim\/[^\s]+$/i.test(url) || !safeHost(url)) throw fail("SFIN_SHAPE", "That doesn't look like a SimpleFIN setup token. Copy the whole token from SimpleFIN and paste it here.");
  return { claim: url };
}

/** Trades the setup token for the access URL. Works once: SimpleFIN answers 403 for a token already used. */
export async function claim(claimUrl: string, f: Fetch = fetch): Promise<string> {
  let res: Response;
  try {
    res = await f(claimUrl, { method: "POST", headers: { "content-length": "0" }, redirect: "follow", signal: AbortSignal.timeout(30000) });
  } catch {
    throw fail("SFIN_NET", "Bagman couldn't reach SimpleFIN. Check the internet connection and try again with the same token.");
  }
  const text = (await res.text()).trim();
  if (res.status === 403) throw fail("SFIN_USED", "SimpleFIN says this setup token was already used or doesn't exist. Each token works once: make a new one in SimpleFIN (My Account, Apps, New Connection) and paste that.", 403);
  if (!res.ok) throw fail("SFIN_CLAIM", `SimpleFIN couldn't take the token just now (it answered ${res.status}). Try again in a few minutes with the same token.`, res.status);
  if (!ACCESS.test(text) || !safeHost(text)) throw fail("SFIN_CLAIM", "SimpleFIN answered, but not with a connection Bagman can use. Make a new setup token and try again.");
  return text;
}

/** The access URL's two halves: where to ask, and the sign-in for it. Never logged. */
export function parseAccess(access: string) {
  const u = new URL(access);
  const auth = `Basic ${Buffer.from(`${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}`).toString("base64")}`;
  u.username = "";
  u.password = "";
  return { base: u.toString().replace(/\/+$/, ""), auth };
}
/** The same SimpleFIN sign-in gives the same id, so pasting a new token for the same SimpleFIN account updates the one
 *  connection instead of adding a second. A one-way hash: the id never holds the sign-in. */
export const connectionRef = (access: string) => {
  const u = new URL(access);
  return createHash("sha256").update(`${u.host}|${decodeURIComponent(u.username)}`).digest("hex").slice(0, 24);
};

// ---- Sealing: the access URL is a password. AES-256-GCM with the desktop app's own key, as the Gmail sign-in is. ----
const keyBytes = (key: string | undefined) => {
  const k = Buffer.from(key ?? "", "base64url");
  if (k.length !== 32) throw fail("SFIN_NOKEY", "SimpleFIN needs the desktop app, which keeps its sign-in locked on this computer.");
  return k;
};
export const sealedPrefix = "sfin1.";
export function sealAccess(access: string, key: string | undefined) {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", keyBytes(key), iv);
  const data = Buffer.concat([c.update(access, "utf8"), c.final()]);
  return sealedPrefix + [iv, c.getAuthTag(), data].map((b) => b.toString("base64url")).join(".");
}
export function openAccess(sealed: string, key: string | undefined) {
  const [iv, tag, data] = sealed.slice(sealedPrefix.length).split(".");
  if (!sealed.startsWith(sealedPrefix) || !iv || !tag || !data) throw fail("SFIN_SEAL", "This SimpleFIN connection can't be read. Paste a new setup token to connect it again.");
  try {
    const d = createDecipheriv("aes-256-gcm", keyBytes(key), Buffer.from(iv, "base64url"));
    d.setAuthTag(Buffer.from(tag, "base64url"));
    return Buffer.concat([d.update(Buffer.from(data, "base64url")), d.final()]).toString("utf8");
  } catch {
    throw fail("SFIN_SEAL", "This SimpleFIN connection can't be read on this computer. Paste a new setup token to connect it again.");
  }
}

// ---- Asking within the Bridge's limits ----
/** May Bagman ask SimpleFIN now? calls: when it asked before (ISO times). force: the person pressed Sync now. Even then,
 *  never more than PER_DAY in 24 hours: past 24 the Bridge turns the token off, and that costs the person a new one. */
export function mayAsk(calls: string[], now = Date.now(), force = false): { ok: true } | { ok: false; next: number; why: "hour" | "day" } {
  const recent = calls.map((c) => Date.parse(c)).filter((t) => Number.isFinite(t) && now - t < 864e5).sort((a, b) => a - b);
  if (recent.length >= PER_DAY) return { ok: false, next: recent[recent.length - PER_DAY] + 864e5, why: "day" };
  const last = recent[recent.length - 1];
  if (!force && last != null && now - last < MIN_GAP_MS) return { ok: false, next: last + MIN_GAP_MS, why: "hour" };
  return { ok: true };
}
/** The window to ask for: from the last good sync less the overlap (or 89 days back the first time), never more than
 *  89 days. Unix seconds, end exclusive, so it ends tomorrow to include today. */
export function window(lastSync: string | null, now = Date.now()) {
  const end = Math.floor(now / 1000) + 864e2;
  const longest = end - WINDOW_DAYS * 864e2;
  const from = lastSync ? Math.floor(Date.parse(lastSync) / 1000) - OVERLAP_DAYS * 864e2 : longest;
  return { start: Math.max(longest, Number.isFinite(from) ? from : longest), end };
}

type SfAccount = { id: string; name?: string; conn_id?: string; org?: { name?: string; domain?: string }; currency?: string; balance?: string | number; "available-balance"?: string | number; transactions?: SfTxn[] };
export type SfTxn = { id: string; posted?: number; amount?: string | number; description?: string; payee?: string; memo?: string; transacted_at?: number; pending?: boolean };
type SfError = { code?: string; msg?: string; conn_id?: string; account_id?: string };
export type SfAccountSet = { errlist?: SfError[]; errors?: string[]; connections?: { conn_id: string; name?: string; org_name?: string }[]; accounts?: SfAccount[] };

/** One request for every account's balance and rows in the window. 403 and 402 get plain words. */
export async function fetchAccounts(access: string, w: { start: number; end: number }, f: Fetch = fetch): Promise<SfAccountSet> {
  const { base, auth } = parseAccess(access);
  const q = new URLSearchParams({ version: "2", "start-date": String(w.start), "end-date": String(w.end), pending: "1" });
  let res: Response;
  try {
    res = await f(`${base}/accounts?${q}`, { headers: { Authorization: auth }, redirect: "follow", signal: AbortSignal.timeout(60000) });
  } catch {
    throw fail("SFIN_NET", "Bagman couldn't reach SimpleFIN. It tries again on the next sync.");
  }
  if (res.status === 403) throw fail("SFIN_403", "SimpleFIN turned this connection off (the app was removed there, or the token was disabled). Make a new setup token in SimpleFIN and paste it on Accounts, Add accounts.", 403);
  if (res.status === 402) throw fail("SFIN_402", "SimpleFIN says the subscription needs paying before it shares accounts. Once it's paid there, Bagman picks up on the next sync.", 402);
  if (!res.ok) throw fail("SFIN_HTTP", `SimpleFIN answered ${res.status}. Bagman tries again on the next sync.`, res.status);
  try { return JSON.parse(await res.text()) as SfAccountSet; } catch { throw fail("SFIN_BODY", "SimpleFIN sent something Bagman couldn't read. It tries again on the next sync."); }
}

// ---- Mapping to Bagman's rows ----
const num = (v: unknown) => (v == null || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));
const clean = (s: unknown, max = 200) => String(s ?? "").replace(/[\u0000-\u001f\u007f<>]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
// SimpleFIN says nothing about an account's kind: read it from the name, and a negative balance on an account that
// isn't named savings or checking is money owed (a card or a loan).
export function kindOf(name: string, balance: number | null): { type: string; subtype: string } {
  const n = name.toLowerCase();
  if (/\b(credit ?card|card|visa|mastercard|amex|american express|discover|rewards)\b/.test(n)) return { type: "credit", subtype: "credit card" };
  if (/\b(mortgage|heloc)\b/.test(n)) return { type: "loan", subtype: "mortgage" };
  if (/\b(auto|car|vehicle)\b.*\bloan\b|\bloan\b/.test(n)) return { type: "loan", subtype: /auto|car|vehicle/.test(n) ? "auto" : "loan" };
  if (/\b(brokerage|ira|401k|401\(k\)|roth|invest|stock)\b/.test(n)) return { type: "investment", subtype: "brokerage" };
  if (/\bsav(ing|ings)?\b|\bmoney market\b|\bcd\b/.test(n)) return { type: "depository", subtype: "savings" };
  if (/\bcheck(ing)?\b/.test(n)) return { type: "depository", subtype: "checking" };
  if (balance != null && balance < 0) return { type: "credit", subtype: "credit card" };
  return { type: "depository", subtype: "checking" };
}
/** The bank's name for an account: v2's connection, or v1's org. */
const bankOf = (set: SfAccountSet, a: SfAccount) => {
  const c = a.conn_id ? set.connections?.find((x) => x.conn_id === a.conn_id) : null;
  return clean(c?.org_name || c?.name || a.org?.name || a.org?.domain || "", 80) || null;
};
// A currency is a three-letter code, or a URL for a custom one: those are left blank rather than fetched.
const currencyOf = (c?: string) => (c && /^[A-Z]{3}$/.test(c) ? c : null);
const isoDay = (sec: number) => new Date(sec * 1000).toISOString().slice(0, 10);

export function sfAccount(set: SfAccountSet, a: SfAccount, maskFromName: (n: string) => string | null): FeedAccount {
  const full = clean(a.name, 80) || "Account";
  const mask = maskFromName(full);
  // The last four go in mask, so the name loses them: "Everyday Checking ...1234" shows as "Everyday Checking ··1234".
  const name = (mask ? full.replace(new RegExp(String.raw`\s*(?:\(|\.{2,}|…|[x×*•·#-]|\bending(?: in)?)?\s*${mask}\)?\s*$`, "i"), "").trim() : full) || full;
  const bal = num(a.balance), avail = num(a["available-balance"]);
  const { type, subtype } = kindOf(name, bal);
  const owedType = type === "credit" || type === "loan";
  return { plaid_account_id: `simplefin:${a.id}`, name, official_name: bankOf(set, a), mask, type, subtype,
    current_balance: bal == null ? null : owedType ? Math.abs(bal) : bal, available_balance: avail ?? (owedType ? null : bal), credit_limit: null, currency: currencyOf(a.currency) };
}
/** A SimpleFIN row in Bagman's sign (positive = money out). A pending one dates from when it was made; a posted one
 *  from when it posted. Ids are unique within an account only, so the account is part of Bagman's id. */
export function sfTxn(a: SfAccount, t: SfTxn): FeedTxn | null {
  const n = num(t.amount);
  const pending = !!t.pending || !t.posted;
  const when = pending ? t.transacted_at ?? t.posted : t.posted;
  if (n == null || !when || !t.id) return null;
  const payee = clean(t.payee, 120) || null;
  return { plaid_transaction_id: `simplefin:${a.id}:${t.id}`, account_ref: `simplefin:${a.id}`, date: isoDay(when), amount: -n,
    name: payee || clean(t.description, 200) || "Transaction", merchant_name: payee, logo_url: null, pending, plaid_category: null };
}
/** What SimpleFIN wants the person to see (a bank that needs signing in again there, a warning about too many asks).
 *  Shown, never acted on: the text comes from SimpleFIN, so it's cleaned and kept short. */
export function notices(set: SfAccountSet): string[] {
  const out = [...(set.errlist ?? []).map((e) => clean(e.msg ?? e.code, 240)), ...(set.errors ?? []).map((e) => clean(e, 240))].filter(Boolean);
  return [...new Set(out)].slice(0, 5);
}
export function mapSet(set: SfAccountSet, maskFromName: (n: string) => string | null) {
  const accounts = (set.accounts ?? []).filter((a) => a && a.id).map((a) => sfAccount(set, a, maskFromName));
  const txns = (set.accounts ?? []).filter((a) => a && a.id).flatMap((a) => (a.transactions ?? []).map((t) => sfTxn(a, t)).filter((t): t is FeedTxn => !!t));
  return { accounts, txns, notices: notices(set) };
}
