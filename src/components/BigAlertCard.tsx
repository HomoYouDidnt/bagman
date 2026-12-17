"use client";

import { useEffect, useState } from "react";
import { normalSetting, SUGGESTED_AMOUNT, type BigSetting } from "@/lib/big-alert";
import { createClient, updateMeta } from "@/utils/supabase/client";

type Cat = { id: string; label: string };
// Your own day, not UTC: turning it on at 9 PM counts charges from today, not tomorrow.
const localDay = () => new Date().toLocaleDateString("en-CA");

// The big-purchase alert: your own red-flag amount, and what never counts. Shown on Budgets and in Settings > Alerts.
// Reads and saves user_metadata.bigAlert itself, so both places show the same thing. The desktop app checks after each
// bank sync and sends a notification with what's left this month after the charge.
export function BigAlertCard() {
  const [s, setS] = useState<BigSetting | null>(null);
  const [cats, setCats] = useState<Cat[]>([]);
  const [amount, setAmount] = useState("");
  const [store, setStore] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [saved, setSaved] = useState(false);
  const [showCats, setShowCats] = useState(false);

  useEffect(() => {
    const sb = createClient();
    (async () => {
      const [{ data }, c] = await Promise.all([sb.auth.getUser(), sb.from("categories").select("id, label").eq("kind", "spend").order("label")]);
      const cur = normalSetting(data.user?.user_metadata?.bigAlert as BigSetting | undefined, localDay(), data.user?.user_metadata?.bigAlert as BigSetting | undefined);
      setS(cur);
      setAmount(String(cur.amount ?? SUGGESTED_AMOUNT));
      setCats((c.data ?? []) as Cat[]);
    })();
  }, []);

  async function save(change: Partial<BigSetting>) {
    if (!s) return;
    setBusy(true);
    setErr("");
    setSaved(false);
    const sb = createClient();
    const { data } = await sb.auth.getUser();
    const prev = (data.user?.user_metadata?.bigAlert ?? null) as BigSetting | null;
    const next = normalSetting({ ...s, ...change }, localDay(), prev);
    const { error } = await updateMeta(sb, { data: { bigAlert: next } });
    setBusy(false);
    if (error) return setErr("Couldn't save that. Try again.");
    setS(next);
    setSaved(true);
  }

  if (!s) return <section className="card p-6" aria-label="Big-purchase alert"><div className="card-title">Big-purchase alert</div></section>;
  const n = Number(amount);
  const amountOk = amount.trim() === "" || n > 0;
  const skipCats = new Set(s.skipCats ?? []);

  return (
    <section className="card p-6 space-y-5" aria-label="Big-purchase alert">
      <div className="flex items-start justify-between gap-4">
        <div className="space-y-1">
          <div className="card-title">Big-purchase alert</div>
          <p className="text-sm text-muted">
            When the bank sync brings in a charge over your amount, Bagman sends a notification with what&apos;s left this month after it.
            Repeat charges, loan, card and Affirm payments, and transfers never count.
          </p>
        </div>
        <button type="button" role="switch" aria-checked={s.on} aria-label="Big-purchase alert" disabled={busy || (!s.on && !(n > 0) && !s.usual)}
          onClick={() => save({ on: !s.on, amount: n > 0 ? n : null })}
          className={`shrink-0 rounded-full border px-3 py-1 text-sm ${s.on ? "border-ink font-medium" : "border-line text-muted hover:text-ink"}`}>{s.on ? "On" : "Off"}</button>
      </div>

      <label className="flex items-center justify-between gap-3 text-sm">
        <span>Flag any charge of</span>
        <span className="flex items-center gap-2">
          <span className="text-muted">$</span>
          <input className="input w-28 tabular" inputMode="decimal" aria-label="Red-flag amount" value={amount} disabled={busy}
            onChange={(e) => setAmount(e.target.value.replace(/[^0-9.]/g, ""))}
            onBlur={() => amountOk && (n > 0 ? n : null) !== s.amount && save({ amount: n > 0 ? n : null })} />
          <span className="text-muted">or more</span>
        </span>
      </label>
      {!amountOk && <p className="text-sm text-bad -mt-3">Type an amount above $0, or leave it empty.</p>}

      <label className="flex items-start gap-3 text-sm">
        <input type="checkbox" className="mt-0.5" checked={!!s.usual} disabled={busy} onChange={(e) => save({ usual: e.target.checked })} />
        <span>Also flag a charge well over what you usually spend at that store <span className="text-muted">(twice your usual there and at least $25 more)</span></span>
      </label>

      <div className="border-t border-line pt-4 space-y-2">
        <div className="text-sm font-medium">Never flag these stores</div>
        <div className="flex flex-wrap gap-2">
          {(s.skipStores ?? []).map((w) => (
            <button key={w} type="button" disabled={busy} onClick={() => save({ skipStores: (s.skipStores ?? []).filter((x) => x !== w) })}
              className="rounded-full border border-line px-3 py-0.5 text-xs hover:text-bad" aria-label={`Flag ${w} again`}>{w} ✕</button>
          ))}
          {!(s.skipStores ?? []).length && <span className="text-xs text-muted">None yet. A store whose name holds the words you add is never flagged.</span>}
        </div>
        <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); if (store.trim()) { save({ skipStores: [...(s.skipStores ?? []), store] }); setStore(""); } }}>
          <input className="input flex-1" placeholder="Costco, landlord, …" aria-label="Store to never flag" value={store} disabled={busy} onChange={(e) => setStore(e.target.value)} />
          <button className="btn" disabled={busy || !store.trim()}>Add</button>
        </form>
      </div>

      <div className="border-t border-line pt-4 space-y-3">
        <button type="button" className="text-sm text-muted underline underline-offset-2 hover:text-ink" onClick={() => setShowCats(!showCats)} aria-expanded={showCats}>
          {showCats ? "Hide" : "Choose"} categories to never flag{skipCats.size ? ` (${skipCats.size} now)` : ""}
        </button>
        {showCats && (
          <ul className="space-y-1.5">
            {cats.map((c) => (
              <li key={c.id} className="flex items-center justify-between gap-3 text-sm">
                <span className="truncate">{c.label}</span>
                <button type="button" disabled={busy} aria-pressed={skipCats.has(c.id)}
                  onClick={() => save({ skipCats: skipCats.has(c.id) ? [...skipCats].filter((x) => x !== c.id) : [...skipCats, c.id] })}
                  className={`rounded-full border px-3 py-0.5 text-xs ${skipCats.has(c.id) ? "border-ink font-medium" : "border-line text-muted"}`}>{skipCats.has(c.id) ? "Never flag" : "Can flag"}</button>
              </li>
            ))}
          </ul>
        )}
      </div>
      {err ? <p className="text-sm text-bad">{err}</p> : saved && <p className="text-xs text-muted" role="status">Saved.</p>}
    </section>
  );
}
