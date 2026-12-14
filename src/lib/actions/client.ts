"use client";
// The one way the app's buttons and Ask Bagman's Apply change things: POST /api/act, then a toast with Undo.
import { toast } from "@/components/Toast";

export type ActResult = { ok: true; summary: string; log: string | null; undoable: boolean } | { ok: false; error: string };

export async function act(action: string, args: Record<string, unknown>, opts: { by?: "you" | "ai"; confirm?: string; refresh?: () => void; quiet?: boolean } = {}): Promise<ActResult> {
  const r = await fetch("/api/act", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action, args, by: opts.by ?? "you", confirm: opts.confirm }) })
    .then(async (x) => ({ status: x.status, j: (await x.json().catch(() => ({}))) as Record<string, unknown> }))
    .catch(() => ({ status: 0, j: { error: "Couldn't reach Bagman. Try again." } as Record<string, unknown> }));
  if (r.status !== 200 || !r.j.ok) {
    const error = String(r.j.error ?? "Couldn't save that. Try again.");
    if (!opts.quiet) toast(error);
    return { ok: false, error };
  }
  const res = r.j as unknown as ActResult & { ok: true };
  opts.refresh?.();
  if (!opts.quiet) toast(res.summary, res.undoable && res.log ? () => void undo(res.log!, opts.refresh) : undefined);
  return res;
}

export async function undo(id: string, refresh?: () => void) {
  const r = await fetch("/api/act/undo", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id }) }).catch(() => null);
  const j = ((await r?.json().catch(() => ({}))) ?? {}) as { ok?: boolean; error?: string; summary?: string };
  toast(j.ok ? "Put back." : j.error ?? "Couldn't undo that.");
  if (j.ok) refresh?.();
  return !!j.ok;
}
