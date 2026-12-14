"use client";

import { Check, X } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import type { SetupStep } from "@/lib/setup-steps";
import { createClient, updateMeta } from "@/utils/supabase/client";

// Home: "Finish setting up", the steps left after the setup assistant. Hide keeps it off for good (profile.setupCard);
// Settings' "Setup guide" still opens the assistant.
export function SetupCard({ steps, left }: { steps: SetupStep[]; left: string }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  async function hide() {
    setBusy(true);
    const supabase = createClient();
    const { data } = await supabase.auth.getUser();
    await updateMeta(supabase, { data: { profile: { ...(data.user?.user_metadata?.profile ?? {}), setupCard: "hidden" } } });
    router.refresh();
  }
  return (
    <section className="card p-5 space-y-3">
      <div className="flex items-center justify-between gap-3">
        <span className="font-medium">Finish setting up <span className="text-muted font-normal">· {left}</span></span>
        <button onClick={hide} disabled={busy} aria-label="Hide setup steps" className="text-muted hover:text-ink"><X size={16} /></button>
      </div>
      <ul className="space-y-2">
        {steps.map((s) => (
          <li key={s.key} className="flex items-center gap-2.5 text-sm">
            <span className={`size-5 rounded-full grid place-items-center shrink-0 ${s.done ? "bg-brand text-white" : "border border-line"}`}>{s.done && <Check size={12} />}</span>
            {s.done ? <span className="text-muted line-through">{s.label}</span> : <Link href={s.href} className="underline underline-offset-4 hover:text-ink">{s.label}</Link>}
          </li>
        ))}
      </ul>
    </section>
  );
}
