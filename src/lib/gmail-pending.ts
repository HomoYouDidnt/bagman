import { randomBytes } from "node:crypto";

// Sign-ins started from Settings and waiting for Google to send the browser back. Kept in this server's memory only,
// ten minutes, used once. The state is the only thing that ties Google's answer to the user, since the outside browser
// has no Bagman sign-in.
type Pending = { userId: string; verifier: string; redirect: string; expires: number };
const store = ((globalThis as { __bagmanGmailPending?: Map<string, Pending> }).__bagmanGmailPending ??= new Map());

export function putPending(p: Omit<Pending, "expires">, now = Date.now()): string {
  for (const [k, v] of store) if (v.expires < now) store.delete(k);
  // One sign-in at a time per user: a new Connect replaces the old one.
  for (const [k, v] of store) if (v.userId === p.userId) store.delete(k);
  const state = randomBytes(32).toString("base64url");
  store.set(state, { ...p, expires: now + 10 * 60 * 1000 });
  return state;
}

export function takePending(state: string | null, now = Date.now()): Pending | null {
  if (!state) return null;
  const p = store.get(state);
  store.delete(state);
  return p && p.expires >= now ? p : null;
}
