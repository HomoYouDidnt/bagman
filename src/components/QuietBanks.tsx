import { getUser, userTz } from "@/lib/data";
import { loadQuiet } from "@/lib/quiet-bank-load";

// Banks that went quiet (quiet-bank.ts): the connection says it's fine, but an account has shown nothing new for far
// longer than it usually does. The same words as the desktop's notification and tray. The fix is on the bank's own
// site, or Reconnect under Connections below. A read that fails shows nothing: this is a heads-up, never a blocker.
export async function QuietBanks() {
  const { supabase, user } = await getUser();
  if (!user) return null;
  const quiet = await loadQuiet(supabase, user.id, user.user_metadata, await userTz()).catch(() => []);
  if (!quiet.length) return null;
  return (
    <div className="space-y-3">
      <div id="quiet" className="section-label px-1 scroll-mt-6">Gone quiet</div>
      <section role="status" className="card overflow-hidden">
        {quiet.map((q) => (
          <div key={q.key} className="flex flex-wrap items-center gap-3 px-6 py-4 border-b border-line last:border-0">
            <span className="size-2 rounded-full shrink-0 bg-[var(--warn,#d97706)]" aria-hidden />
            <p className="flex-1 min-w-0 text-sm">{q.text}</p>
            <a href="#connections" className="btn !py-1 text-sm">Open Connections</a>
          </div>
        ))}
      </section>
    </div>
  );
}
