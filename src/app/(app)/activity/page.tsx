import { getUser } from "@/lib/data";
import { dateLabel } from "@/lib/format";
import { UndoButton } from "@/components/UndoButton";

// Every change made through Bagman's actions, newest first: who asked for it (you, or Ask Bagman on your Apply), what it
// did, and Undo where it can be put back. Kept on this computer with the rest of your data.
type Row = { id: string; at: string; action: string; by: "you" | "ai"; summary: string; undo: unknown[] | null; undone_at: string | null };

export default async function Activity() {
  const { supabase, user } = await getUser();
  const { data, error } = await supabase.from("action_log").select("id, at, action, by, summary, undo, undone_at").eq("user_id", user!.id).order("at", { ascending: false }).limit(200);
  const rows = (data ?? []) as Row[];
  return (
    <div className="max-w-2xl space-y-4">
      <p className="text-sm text-muted px-1">Every change made in Bagman&apos;s calendar, subscriptions, debts and accounts, by you or by Ask Bagman after you pressed Apply. Undo puts one back.</p>
      <section className="card overflow-hidden">
        {error ? <p className="px-6 py-5 text-sm text-muted">Activity isn&apos;t set up yet. Restart Bagman to finish its update.</p>
          : rows.length ? rows.map((r) => (
            <div key={r.id} className={`flex items-center gap-4 px-6 py-3 border-b border-line last:border-0 ${r.undone_at ? "opacity-50" : ""}`}>
              <div className="flex-1 min-w-0">
                <div className={`text-sm ${r.undone_at ? "line-through" : ""}`}>{r.summary}</div>
                <div className="text-xs text-muted">
                  {dateLabel(r.at.slice(0, 10), { month: "short", day: "numeric" })} {new Date(r.at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}
                  {" · "}{r.by === "ai" ? "Ask Bagman, on your Apply" : "You"}{r.undone_at ? " · undone" : ""}
                </div>
              </div>
              {!r.undone_at && !!r.undo?.length && <UndoButton id={r.id} />}
            </div>
          )) : <p className="px-6 py-5 text-sm text-muted">No changes yet.</p>}
      </section>
    </div>
  );
}
