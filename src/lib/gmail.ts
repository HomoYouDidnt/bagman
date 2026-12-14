// Reading the user's own Gmail, read-only, with their own Google sign-in. No server of ours is in between: Bagman talks
// to Google from this computer. Network calls take a fetch, so tests run against a fake Google.
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { htmlText, type Mail } from "./affirm.ts";

export const SCOPE = "https://www.googleapis.com/auth/gmail.readonly";
export const AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
export const TOKEN_URL = "https://oauth2.googleapis.com/token";
export const REVOKE_URL = "https://oauth2.googleapis.com/revoke";
export const API = "https://gmail.googleapis.com/gmail/v1/users/me";
// Affirm's senders for plans, payments, refunds and AutoPay. Promotions (e.affirm.com) aren't asked for.
export const AFFIRM_QUERY = "from:(affirm-cards@affirm.com OR affirm-billing@affirm.com OR affirm-confirmation@affirm.com OR noreply@affirm.com)";

type Fetch = typeof fetch;
export type Box = { client_id: string; client_secret: string; refresh_token?: string };

// --- Sealing: AES-256-GCM with the desktop app's own key. -----------------------------------------------------------
function keyBytes(key: string | undefined): Buffer {
  const k = Buffer.from(key ?? "", "base64url");
  if (k.length !== 32) throw new Error("No sealing key: the Gmail reader only works in the desktop app.");
  return k;
}
export function seal(box: Box, key: string | undefined): string {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", keyBytes(key), iv);
  const data = Buffer.concat([c.update(JSON.stringify(box), "utf8"), c.final()]);
  return ["v1", iv.toString("base64url"), c.getAuthTag().toString("base64url"), data.toString("base64url")].join(".");
}
export function unseal(sealed: string, key: string | undefined): Box {
  const [v, iv, tag, data] = sealed.split(".");
  if (v !== "v1" || !iv || !tag || !data) throw new Error("Sealed sign-in isn't readable.");
  const d = createDecipheriv("aes-256-gcm", keyBytes(key), Buffer.from(iv, "base64url"));
  d.setAuthTag(Buffer.from(tag, "base64url"));
  return JSON.parse(Buffer.concat([d.update(Buffer.from(data, "base64url")), d.final()]).toString("utf8")) as Box;
}

// --- Sign-in (OAuth for desktop apps, with PKCE and a loopback redirect). -------------------------------------------
export const validClientId = (s: string) => /^[0-9]{6,20}-[a-z0-9]{8,64}\.apps\.googleusercontent\.com$/.test(s.trim());
export const validClientSecret = (s: string) => /^[A-Za-z0-9_-]{10,80}$/.test(s.trim());

export function pkce() {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
}
export function authUrl(o: { clientId: string; redirect: string; state: string; challenge: string; hint?: string }) {
  const u = new URL(AUTH_URL);
  u.search = new URLSearchParams({
    client_id: o.clientId, redirect_uri: o.redirect, response_type: "code", scope: SCOPE, state: o.state,
    code_challenge: o.challenge, code_challenge_method: "S256", access_type: "offline", prompt: "consent",
    ...(o.hint ? { login_hint: o.hint } : {}),
  }).toString();
  return u.toString();
}

async function tokenCall(f: Fetch, body: Record<string, string>) {
  const r = await f(TOKEN_URL, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(body).toString() });
  const j = (await r.json().catch(() => ({}))) as { access_token?: string; refresh_token?: string; scope?: string; error?: string; error_description?: string };
  if (!r.ok || !j.access_token) {
    // invalid_grant: the sign-in was revoked or ran out. Never pass Google's text on as is; it can name the account.
    throw new GmailError(j.error === "invalid_grant" ? "signed_out" : "google_refused", j.error ?? `HTTP ${r.status}`);
  }
  return j;
}
export async function exchangeCode(f: Fetch, o: { box: Box; code: string; verifier: string; redirect: string }) {
  const j = await tokenCall(f, { grant_type: "authorization_code", code: o.code, code_verifier: o.verifier, redirect_uri: o.redirect, client_id: o.box.client_id, client_secret: o.box.client_secret });
  // Google lists the scopes it actually granted. Anything more than reading mail is refused: Bagman never asked for it.
  const granted = (j.scope ?? "").split(/\s+/).filter(Boolean);
  if (!granted.includes(SCOPE)) throw new GmailError("no_read_access", "gmail.readonly wasn't granted");
  if (granted.some((s) => /mail\.google\.com|gmail\.(modify|compose|send|insert|settings)/.test(s))) throw new GmailError("too_much_access", granted.join(" "));
  if (granted.some((s) => /gmail\.metadata/.test(s))) throw new GmailError("metadata_only", granted.join(" "));
  if (!j.refresh_token) throw new GmailError("no_refresh_token", "no refresh token");
  return { access: j.access_token!, refresh: j.refresh_token };
}
export async function accessToken(f: Fetch, box: Box) {
  if (!box.refresh_token) throw new GmailError("signed_out", "not connected");
  return (await tokenCall(f, { grant_type: "refresh_token", refresh_token: box.refresh_token, client_id: box.client_id, client_secret: box.client_secret })).access_token!;
}
export async function revoke(f: Fetch, token: string) {
  await f(REVOKE_URL, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ token }).toString() }).catch(() => null);
}

export type GmailCode = "signed_out" | "google_refused" | "no_read_access" | "too_much_access" | "metadata_only" | "no_refresh_token" | "api_off" | "busy" | "api";
export class GmailError extends Error {
  code: GmailCode;
  constructor(code: GmailCode, detail: string) {
    super(`${code}: ${detail}`);
    this.code = code;
  }
}

// --- Reading mail. ----------------------------------------------------------------------------------------------------
/**
 * Google allows each user 6,000 quota units a minute (Gmail API quotas, May 2026). A full mail read costs 60, a search
 * page 5, the profile 1, so Bagman spends at most ~5,000 a minute: about 80 mail reads. A rate-limit answer is retried
 * after a growing pause long enough to reach the next minute (Google's Retry-After when it sends one).
 * Tests swap in a sleep that doesn't wait.
 */
export const gmailPace = { unitsPerMinute: 5000, backoffMs: 5000, maxBackoffMs: 60000, tries: 6, sleep: (ms: number) => new Promise<void>((r) => setTimeout(r, ms)) };
const COST = { profile: 1, search: 5, read: 60 } as const;
let nextSlot = 0;
async function slot(units: number) {
  const now = Date.now();
  const at = Math.max(now, nextSlot);
  nextSlot = at + (units * 60000) / gmailPace.unitsPerMinute;
  if (at > now) await gmailPace.sleep(at - now);
}
const isRateLimit = (e: GmailError) => e.code === "busy" && /rateLimit|userRateLimit|RATE_LIMIT|RESOURCE_EXHAUSTED|HTTP 429/.test(e.message);

async function api<T>(f: Fetch, token: string, path: string): Promise<T> {
  const what = path.startsWith("/messages/") ? "read" : path.startsWith("/messages") ? "search" : "profile";
  for (let attempt = 1; ; attempt++) {
    await slot(COST[what]);
    const r = await f(`${API}${path}`, { headers: { authorization: `Bearer ${token}` } });
    if (r.status === 401) throw new GmailError("signed_out", "HTTP 401");
    if (r.ok) return (await r.json()) as T;
    const e = apiError(r.status, await r.json().catch(() => null), what);
    if (!isRateLimit(e) || attempt >= gmailPace.tries) throw e;
    const after = Number(r.headers.get("retry-after"));
    const pause = Number.isFinite(after) && after > 0 ? after * 1000 : gmailPace.backoffMs * 2 ** (attempt - 1) + Math.floor(Math.random() * 250);
    await gmailPace.sleep(Math.min(pause, gmailPace.maxBackoffMs));
    nextSlot = Math.max(nextSlot, Date.now()); // the pause counts as spent time, not banked credit
  }
}

type GoogleError = { error?: { message?: string; status?: string; errors?: { reason?: string }[]; details?: { reason?: string; metadata?: Record<string, string> }[] } } | null;
/**
 * Names a failed Gmail call from Google's own error codes. The detail keeps only the HTTP status and Google's reason
 * words (never its message text, which can name the project), so the log says what went wrong without anything private.
 */
export function apiError(status: number, body: GoogleError, what?: string): GmailError {
  const e = body?.error;
  const reasons = [...(e?.errors ?? []).map((x) => x.reason), ...(e?.details ?? []).map((x) => x.reason), e?.status].filter((x): x is string => !!x);
  // Which quota ran out, when Google says: names like "gmail.googleapis.com/default", never anything of the user's.
  const quota = (e?.details ?? []).map((x) => x.metadata?.quota_limit ?? x.metadata?.quota_metric).filter((x): x is string => !!x && /^[\w./-]{1,80}$/.test(x));
  const detail = `HTTP ${status}${reasons.length ? ` ${[...new Set(reasons)].join(",")}` : ""}${quota.length ? ` quota ${[...new Set(quota)].join(",")}` : ""}${what ? ` on ${what}` : ""}`;
  const msg = e?.message ?? "";
  // A token that also carries gmail.metadata can't search or read bodies, even beside gmail.readonly.
  if (/metadata scope/i.test(msg)) return new GmailError("metadata_only", detail);
  if (reasons.some((x) => /accessNotConfigured|SERVICE_DISABLED/.test(x)) || /has not been used|is disabled/i.test(msg)) return new GmailError("api_off", detail);
  if (status === 429 || reasons.some((x) => /rateLimit|RESOURCE_EXHAUSTED|backendError/.test(x)) || status >= 500) return new GmailError("busy", detail);
  return new GmailError("api", detail);
}
export const profile = (f: Fetch, token: string) => api<{ emailAddress: string }>(f, token, "/profile");

/** Message ids matching a search, newest first, at most `max`. */
export async function listIds(f: Fetch, token: string, q: string, max = 2000): Promise<string[]> {
  const ids: string[] = [];
  let page: string | undefined;
  do {
    const p = new URLSearchParams({ q, maxResults: "500", ...(page ? { pageToken: page } : {}) });
    const j = await api<{ messages?: { id: string }[]; nextPageToken?: string }>(f, token, `/messages?${p}`);
    for (const m of j.messages ?? []) ids.push(m.id);
    page = j.nextPageToken;
  } while (page && ids.length < max);
  return ids.slice(0, max);
}

type Part = { mimeType?: string; filename?: string; body?: { data?: string; attachmentId?: string; size?: number }; parts?: Part[]; headers?: { name: string; value: string }[] };
const b64 = (s: string | undefined) => (s ? Buffer.from(s, "base64url").toString("utf8") : "");
function find(p: Part, type: string): string | null {
  if (p.mimeType === type && p.body?.data) return b64(p.body.data);
  for (const c of p.parts ?? []) { const t = find(c, type); if (t != null) return t; }
  return null;
}

/** One Gmail message as a Mail: headers, Gmail's own topmost sign check, plain text (or text out of the HTML). */
export function toMail(m: { id: string; payload?: Part }): Mail {
  const headers = m.payload?.headers ?? [];
  const h = (name: string) => headers.find((x) => x.name.toLowerCase() === name.toLowerCase())?.value ?? "";
  const plain = m.payload ? find(m.payload, "text/plain") : null;
  const html = plain ? null : m.payload ? find(m.payload, "text/html") : null;
  return { id: m.id, subject: h("Subject"), from: h("From"), date: h("Date"), auth: h("Authentication-Results"), text: plain ?? (html ? htmlText(html) : "") };
}
export async function getMail(f: Fetch, token: string, id: string): Promise<Mail> {
  if (!/^[A-Za-z0-9]{6,40}$/.test(id)) throw new GmailError("api", "odd message id");
  return toMail(await api<{ id: string; payload?: Part }>(f, token, `/messages/${id}?format=full`));
}

/**
 * Reads each message, four at a time, and hands it on in order. The pacing above keeps a long first read (three years
 * of Affirm mail) under Google's per-minute limit however many messages there are.
 */
export async function readEach(f: Fetch, token: string, ids: string[], each: (m: Mail) => void | Promise<void>, wide = 4) {
  for (let i = 0; i < ids.length; i += wide) {
    const mails = await Promise.all(ids.slice(i, i + wide).map((id) => getMail(f, token, id)));
    for (const m of mails) await each(m);
  }
}

export type Attachment = { id: string; name: string; size: number };
export type FullMail = Mail & { html: string | null; pdfs: Attachment[] };
function pdfParts(p: Part, out: Attachment[] = []): Attachment[] {
  const pdf = p.mimeType === "application/pdf" || (p.mimeType === "application/octet-stream" && /\.pdf$/i.test(p.filename ?? ""));
  if (pdf && p.body?.attachmentId && /^[A-Za-z0-9_-]{10,1000}$/.test(p.body.attachmentId)) out.push({ id: p.body.attachmentId, name: p.filename || "receipt.pdf", size: p.body.size ?? 0 });
  for (const c of p.parts ?? []) pdfParts(c, out);
  return out;
}
/** A receipt email: what getMail gives, plus its HTML as sent and any PDFs attached (not fetched yet). */
export async function getFullMail(f: Fetch, token: string, id: string): Promise<FullMail> {
  if (!/^[A-Za-z0-9]{6,40}$/.test(id)) throw new GmailError("api", "odd message id");
  const m = await api<{ id: string; payload?: Part }>(f, token, `/messages/${id}?format=full`);
  return { ...toMail(m), html: m.payload ? find(m.payload, "text/html") : null, pdfs: m.payload ? pdfParts(m.payload) : [] };
}
/** One attached file's bytes. */
export async function getAttachment(f: Fetch, token: string, messageId: string, attachmentId: string): Promise<Buffer> {
  if (!/^[A-Za-z0-9]{6,40}$/.test(messageId) || !/^[A-Za-z0-9_-]{10,1000}$/.test(attachmentId)) throw new GmailError("api", "odd attachment id");
  const j = await api<{ data?: string }>(f, token, `/messages/${messageId}/attachments/${attachmentId}`);
  return Buffer.from(j.data ?? "", "base64url");
}
