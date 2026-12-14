"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useMemo, useState } from "react";
import { Check } from "lucide-react";
import { proposals } from "@/lib/actions/catalog";
import { act, undo } from "@/lib/actions/client";

// Changes Ask Bagman offers in a ```do block. Each line says what it will do; nothing happens until the person presses
// Apply (or types the word for a delete). Each one done gets its own Undo, and all of them are in More > Activity.
// Anything that needs the person's own hands (a bank, keys, the AI's access, wiping data) is only a link to its screen.
type Line = { state: "idle" | "busy" | "done" | "undone" | "error"; note?: string; log?: string | null };

export function DoOffer({ todo }: { todo: unknown[] }) {
  const router = useRouter();
  const { run, open, dropped } = useMemo(() => proposals(todo), [todo]);
  const [lines, setLines] = useState<Line[]>(() => run.map(() => ({ state: "idle" })));
  const [word, setWord] = useState("");
  const typed = run.length === 1 && run[0].def.tier === "typed" ? run[0].def : null;
  const set = (i: number, l: Line) => setLines((xs) => xs.map((x, j) => (j === i ? l : x)));
  async function apply() {
    for (const [i, p] of run.entries()) {
      if (lines[i].state === "done") continue;
      set(i, { state: "busy" });
      const r = await act(p.def.id, p.args, { by: "ai", quiet: true, confirm: typed ? word.trim() : undefined });
      set(i, r.ok ? { state: "done", note: r.summary, log: r.undoable ? r.log : null } : { state: "error", note: r.error });
    }
    router.refresh();
  }
  if (!run.length && !open.length) return dropped ? <p className="text-xs text-muted">Bagman suggested a change it couldn&apos;t check, so it isn&apos;t shown.</p> : null;
  const busy = lines.some((l) => l.state === "busy");
  const pending = lines.some((l) => l.state === "idle" || l.state === "error");
  return (
    <div className="rounded-2xl border border-line p-3 space-y-2 text-sm">
      {!!run.length && (
        <ul className="space-y-1.5">
          {run.map((p, i) => (
            <li key={i} className="space-y-0.5">
              <div className="flex gap-2">
                {lines[i].state === "done" ? <Check size={14} className="text-good shrink-0 mt-1" /> : <span className="text-muted shrink-0">•</span>}
                <span className={lines[i].state === "undone" ? "line-through text-muted" : ""}>{p.def.describe(p.args)}</span>
              </div>
              {lines[i].state === "error" && <p className="text-bad text-xs pl-5">{lines[i].note}</p>}
              {lines[i].state === "done" && lines[i].log && (
                <button className="text-xs underline text-muted pl-5" onClick={async () => (await undo(lines[i].log!, router.refresh)) && set(i, { state: "undone" })}>Undo</button>
              )}
            </li>
          ))}
        </ul>
      )}
      {!!run.length && pending && (
        typed ? (
          <div className="flex flex-wrap items-center gap-2">
            <input value={word} onChange={(e) => setWord(e.target.value)} placeholder={`Type ${typed.word}`} aria-label={`Type ${typed.word} to confirm`} className="input !py-1 w-36" />
            <button onClick={apply} disabled={busy || word.trim() !== typed.word} className="btn !py-1 text-sm text-bad">{typed.title}</button>
          </div>
        ) : (
          <button onClick={apply} disabled={busy} className="btn !py-1 text-sm">{busy ? "Applying…" : run.length > 1 ? `Apply ${run.length} changes` : "Apply"}</button>
        )
      )}
      {!!open.length && (
        <div className="flex flex-wrap gap-2">
          {open.map((d) => <Link key={d.id} href={d.page ?? "/"} className="btn !py-1 text-sm">{d.title}</Link>)}
        </div>
      )}
      {dropped > 0 && <p className="text-xs text-muted">Left out {dropped === 1 ? "a change" : `${dropped} changes`} Bagman couldn&apos;t check.</p>}
    </div>
  );
}
