// Sign-ins Bagman leans on that can lapse without a word: the AI assistant's CLI login (Claude Code and the like) and
// the Gmail reader's Google sign-in. Pure, so `node src/lib/signin-health.test.ts` runs it; the loader is
// signin-health-load.ts. Each problem has a fixed key, so the desktop tells you once per drop (lib/tick.cjs).

export type SigninProblem = { key: "ai" | "gmail"; title: string; text: string; path: string };
type Provider = { id: string; label: string; ready: boolean; reason?: string; found?: string };

const NOT_HERE = "Not on this computer";

/**
 * The assistant can't answer: the provider you picked isn't ready. With no pick, only Claude Code counts, and only
 * when it's installed (someone who never set it up isn't told it's signed out). A provider with no local probe
 * (OpenRouter, a key) isn't in the list and is never flagged here.
 */
export function aiProblem(chosen: string | null | undefined, providers: Provider[]): SigninProblem | null {
  const claude = providers.find((p) => p.id === "claude");
  const id = chosen ?? (claude && claude.found !== NOT_HERE ? "claude" : null);
  const p = id ? providers.find((x) => x.id === id) : undefined;
  if (!p || p.ready) return null;
  const why = (p.reason ?? `${p.label} isn't ready`).replace(/\.$/, "");
  return { key: "ai", title: `Bagman's assistant can't reach ${p.label}`, text: `${why}.`, path: "/settings#ai" };
}

const DAY = 864e5;

/**
 * Google turned the Gmail reader's sign-in down (code from lib/gmail.ts accessToken). signed_out about a week after
 * connecting is Google's 7-day limit for a sign-in app still in Testing, so that case says how to stop it for good.
 * connectedAt: when you connected; now: when the refusal came.
 */
export function gmailProblem(code: string | null | undefined, connectedAt: string | null | undefined, now: number): SigninProblem | null {
  if (code === "google_refused") {
    return { key: "gmail", title: "Google turned Bagman's Gmail sign-in down", text: "Affirm plans and receipts stopped updating. Check the client ID and secret in Settings, Banks, then connect Gmail again.", path: "/settings#banks" };
  }
  if (code !== "signed_out") return null;
  const days = connectedAt ? (now - Date.parse(connectedAt)) / DAY : NaN;
  const week = days >= 6.5 && days < 14;
  return {
    key: "gmail",
    title: "Google signed Bagman out of Gmail",
    text: "Affirm plans and receipts stopped updating. Connect Gmail again in Settings, Banks." + (week
      ? ` It came ${Math.round(days)} days after you connected, which is what Google does while your sign-in app is in Testing. Publish the app on its Google Cloud consent screen so it stays signed in.`
      : ""),
    path: "/settings#banks",
  };
}

/**
 * What a failed token refresh (lib/gmail.ts GmailError: code, and "code: detail") says for sure. invalid_grant is
 * always signed out. Any other refusal counts only when Google named the client; a 5xx or a dropped connection is a
 * bad moment, not a problem to tell you about.
 */
export function refusal(e: unknown): "signed_out" | "google_refused" | null {
  const err = e as { code?: unknown; message?: unknown } | null;
  if (err?.code === "signed_out") return "signed_out";
  return err?.code === "google_refused" && /: (invalid_client|unauthorized_client)\b/.test(String(err.message ?? "")) ? "google_refused" : null;
}
