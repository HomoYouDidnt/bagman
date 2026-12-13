"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { useMoney } from "@/components/Money";
import { createClient } from "@/utils/supabase/client";

// The rate and payment for one debt, which bank feeds don't give. Saves when you leave the box.
// loan: also what it started at, and for a hand-added loan what's still owed, so the page can show what's paid off.
export function DebtFields({ id, apr, payment, guess, loan }: { id: string; apr: number | null; payment: number | null; guess: number; loan?: { original: number | null; manual: boolean; owed: number } }) {
  const router = useRouter();
  const { symbol } = useMoney();
  const [a, setA] = useState(apr?.toString() ?? "");
  const [p, setP] = useState(payment?.toString() ?? "");
  const [o, setO] = useState(loan?.original?.toString() ?? "");
  const [w, setW] = useState(loan ? String(Math.round(loan.owed * 100) / 100) : "");
  const [err, setErr] = useState("");
  async function save(field: "apr" | "debt_payment" | "original_amount", raw: string, max: number) {
    const n = raw.trim() === "" ? null : Number(raw);
    if (n !== null && !(n >= 0 && n <= max)) return setErr(field === "apr" ? "A rate is between 0 and 100." : "That amount doesn't look right.");
    setErr("");
    const { error } = await createClient().from("accounts").update({ [field]: n }).eq("id", id);
    if (error) return setErr("Couldn't save that. Try again.");
    router.refresh();
  }
  async function saveOwed(raw: string) {
    if (!loan || raw.trim() === "" || Number(raw) === Math.round(loan.owed * 100) / 100) return;
    const n = Number(raw);
    if (!(n >= 0 && n <= 1e9)) return setErr("That amount doesn't look right.");
    setErr("");
    const { error } = await createClient().rpc("set_manual_owed", { account: id, owed: n });
    if (error) return setErr("Couldn't save that. Try again.");
    router.refresh();
  }
  const box = "flex items-center border border-line rounded-xl px-3 h-10 bg-surface focus-within:border-ink";
  const money = (label: string, value: string, set: (v: string) => void, onBlur: () => void, placeholder: string) => (
    <label className="space-y-1 text-xs text-muted block">{label}
      <span className={box}>
        <span className="text-sm text-muted mr-1">{symbol}</span>
        <input inputMode="decimal" value={value} onChange={(e) => set(e.target.value.replace(/[^\d.]/g, ""))} onBlur={onBlur} placeholder={placeholder} aria-label={label} className="w-full text-sm text-ink tabular outline-none bg-transparent" />
      </span>
    </label>
  );
  return (
    <div className="space-y-2">
      <div className={`grid grid-cols-2 gap-3 ${loan ? "sm:grid-cols-4 max-w-2xl" : "max-w-md"}`}>
        <label className="space-y-1 text-xs text-muted block">Interest rate (APR)
          <span className={box}>
            <input inputMode="decimal" value={a} onChange={(e) => setA(e.target.value.replace(/[^\d.]/g, ""))} onBlur={() => save("apr", a, 100)} placeholder="24.99" aria-label="Interest rate" className="w-full text-sm text-ink tabular outline-none bg-transparent" />
            <span className="text-sm text-muted">%</span>
          </span>
        </label>
        {money("Monthly payment", p, setP, () => save("debt_payment", p, 1e7), guess >= 1 ? String(Math.round(guess)) : "0")}
        {loan && money("Original amount", o, setO, () => save("original_amount", o, 1e9), "Total borrowed")}
        {loan?.manual && money("Still owed", w, setW, () => saveOwed(w), "0")}
      </div>
      {err && <p className="text-sm text-bad">{err}</p>}
    </div>
  );
}
