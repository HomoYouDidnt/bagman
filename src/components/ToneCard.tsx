"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { TONE_LABEL, TONE_WHAT, TONES, toneOf, type Tone } from "@/lib/tone";
import { createClient, updateMeta } from "@/utils/supabase/client";

// How Bagman words its nudges: the big-purchase alert, the spending taper, "saved so far" and the weekly check-in.
// The numbers are the same in every tone. Shown in Settings > Alerts and on Budgets; saves user_metadata.tone itself,
// so both show the same thing.
export function ToneCard() {
  const router = useRouter();
  const [tone, setTone] = useState<Tone | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  useEffect(() => {
    createClient().auth.getUser().then(({ data }) => setTone(toneOf(data.user?.user_metadata?.tone)));
  }, []);

  async function save(t: Tone) {
    setBusy(true);
    setErr("");
    const { error } = await updateMeta(createClient(), { data: { tone: t } });
    setBusy(false);
    if (error) return setErr("Couldn't save that. Try again.");
    setTone(t);
    router.refresh();
  }

  return (
    <section className="card p-6 space-y-4" aria-label="Nudge tone">
      <div className="space-y-1">
        <div className="card-title">How nudges are worded</div>
        <p className="text-sm text-muted">For the big-purchase alert, the spending taper and weekly check-ins. Same numbers in every tone, only the words change.</p>
      </div>
      <div role="radiogroup" aria-label="Tone" className="grid grid-cols-3 gap-2">
        {TONES.map((t) => (
          <button key={t} type="button" role="radio" aria-checked={tone === t} disabled={busy || tone == null} onClick={() => tone !== t && save(t)}
            className={`rounded-xl border px-2 py-2 text-sm ${tone === t ? "border-ink font-medium" : "border-line text-muted hover:text-ink"}`}>{TONE_LABEL[t]}</button>
        ))}
      </div>
      {tone && <p className="text-xs text-muted -mt-2">{TONE_WHAT[tone]}</p>}
      {err && <p className="text-sm text-bad">{err}</p>}
    </section>
  );
}
