import "server-only";
import { loadLink, readerOn } from "@/lib/affirm-sync";
import { accessToken } from "@/lib/gmail";
import { aiProviders } from "@/lib/llm/config";
import { choiceOf } from "@/lib/llm/models";
import { aiProblem, gmailProblem, refusal, type SigninProblem } from "@/lib/signin-health";

// For the desktop's background check: is each sign-in Bagman leans on still good, right now? The AI probe runs the
// CLI's own status check; Gmail asks Google for a fresh access token (nothing is read). A check that can't run
// (offline, Google busy) says nothing: only a definite refusal is a problem. Never sends a token or an address back.
export async function loadSignins(userId: string, meta: Record<string, unknown> | null | undefined, now = Date.now()): Promise<SigninProblem[]> {
  const out: SigninProblem[] = [];
  const ai = await aiProviders(true).then((ps) => aiProblem(choiceOf(meta)?.provider ?? null, ps)).catch(() => null);
  if (ai) out.push(ai);
  if (readerOn()) {
    const link = await loadLink(userId).catch(() => null);
    if (link?.box.refresh_token) {
      const code = await accessToken(fetch, link.box).then(() => null, refusal);
      const g = gmailProblem(code, link.row.connected_at, now);
      if (g) out.push(g);
    }
  }
  return out;
}
