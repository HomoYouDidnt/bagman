// Plaid keys as people paste them, and what to say when they don't work. Bagman tries the secret against real banks
// (Production) and Plaid's pretend banks (Sandbox) itself, so nobody has to pick a mode from a dropdown.
// Pure: `node src/lib/plaid-keys.test.ts` runs it.

/** What Plaid answered for one environment: ok, its error code, or no answer at all (offline). */
export type Try = { ok: true } | { ok: false; code: string | null; offline?: boolean };
export type Want = "real" | "practice";
export type KeyVerdict = { ok: boolean; env: "production" | "sandbox" | null; message: string };

/** Spaces, line breaks and quotes from copying go; the rest is checked by shape before Plaid is asked. */
export function tidyKeys(clientId: string, secret: string) {
  const clean = (v: string) => v.replace(/[\s"'`]/g, "");
  const id = clean(clientId), sec = clean(secret);
  const problem =
    !id ? "Paste your client ID." :
    !sec ? "Paste your secret." :
    id === sec ? "The same key went in both boxes. The client ID and the secret are two different keys on Plaid's Keys page." :
    !/^[a-f0-9]{24}$/i.test(id) ? (/^[a-f0-9]{30}$/i.test(id) ? "That looks like a secret in the client ID box. The client ID is the shorter one, 24 letters and numbers." : "The client ID should be 24 letters and numbers. Copy it from the top of Plaid's Keys page.") :
    !/^[a-f0-9]{30}$/i.test(sec) ? "The secret should be 30 letters and numbers. Use the copy button next to it on Plaid's Keys page." :
    null;
  return { id: id.toLowerCase(), secret: sec.toLowerCase(), problem };
}

/** prod and sandbox: what Plaid said when asked with these keys in each environment. */
export function explainKeys(want: Want, prod: Try, sandbox: Try): KeyVerdict {
  if (prod.ok) return { ok: true, env: "production", message: "Plaid accepted your keys. Real banks are on." };
  if (sandbox.ok)
    return want === "real"
      ? { ok: false, env: "sandbox", message: "That's the Sandbox secret, which only reaches pretend banks. On Plaid's Keys page, copy the secret marked Production." }
      : { ok: true, env: "sandbox", message: "Plaid accepted your keys. You're on Plaid's pretend banks for now." };
  if (prod.offline && sandbox.offline) return { ok: false, env: null, message: "Bagman can't reach Plaid. Check your internet connection and try again." };
  if (prod.code === "UNAUTHORIZED_ENVIRONMENT" || prod.code === "INVALID_ENVIRONMENT")
    return { ok: false, env: null, message: "Plaid hasn't turned on real banks for this account yet. Go back one step and finish that, then try again." };
  return { ok: false, env: null, message: "The client ID and secret don't belong together. Copy both from the same Plaid Keys page, using the secret marked Production." };
}
