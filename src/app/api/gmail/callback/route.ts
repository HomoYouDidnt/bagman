import { loadLink, saveSignIn, syncAffirm } from "@/lib/affirm-sync";
import { todayIn } from "@/lib/format";
import { exchangeCode, GmailError, profile } from "@/lib/gmail";
import { takePending } from "@/lib/gmail-pending";

// Where Google sends the outside browser after the user says yes. Opened in that browser, not in Bagman's window, so
// it has no Bagman sign-in: the one-time state from Connect says whose reader this is.
const page = (title: string, line: string, status = 200) =>
  new Response(`<!doctype html><meta charset="utf-8"><title>${title}</title><body style="font:16px system-ui;max-width:32rem;margin:4rem auto;padding:0 1rem"><h1 style="font-size:20px">${title}</h1><p>${line}</p></body>`,
    { status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer" } });

export async function GET(request: Request) {
  const url = new URL(request.url);
  const pending = takePending(url.searchParams.get("state"));
  if (!pending) return page("Sign-in expired", "Go back to Bagman and press Connect again.", 400);
  if (url.searchParams.get("error")) return page("Gmail wasn't connected", "Google says the sign-in was cancelled. You can close this tab.", 400);
  const code = url.searchParams.get("code");
  const link = await loadLink(pending.userId);
  if (!code || !link) return page("Gmail wasn't connected", "Go back to Bagman and press Connect again.", 400);
  try {
    const t = await exchangeCode(fetch, { box: link.box, code, verifier: pending.verifier, redirect: pending.redirect });
    const { emailAddress } = await profile(fetch, t.access);
    await saveSignIn(pending.userId, { ...link.box, refresh_token: t.refresh }, emailAddress);
  } catch (e) {
    const code = e instanceof GmailError ? e.code : "api";
    console.error("[bagman] gmail sign-in:", e instanceof GmailError && code !== "too_much_access" && code !== "metadata_only" ? e.message : code);
    const why = code === "too_much_access" ? "Google gave more than read-only access, so Bagman didn't keep it. Connect again and allow only reading mail."
      : code === "metadata_only" ? "Google also gave metadata-only access, which stops Bagman searching mail. Remove Bagman from your Google account's third-party connections, then connect again."
      : code === "no_read_access" ? "Reading mail wasn't allowed, so there's nothing for Bagman to read. Connect again and tick the Gmail box."
      : "Google turned the sign-in down. Check the client ID and secret in Bagman, then connect again.";
    return page("Gmail wasn't connected", why, 400);
  }
  // First read in the background; Settings shows it when it's done.
  void syncAffirm(pending.userId, todayIn(null)).catch(() => {});
  return page("Gmail connected", "Bagman is reading your Affirm emails now. You can close this tab and go back to Bagman.");
}
