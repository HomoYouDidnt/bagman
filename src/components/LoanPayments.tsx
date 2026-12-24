"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { createClient } from "@/utils/supabase/client";

// off: the switched-off account it came out of (it doesn't count; an older Bagman linked it).
type Pay = { id: string; label: string; counted: boolean; off?: string | null };
type Pick = { id: string; label: string };

// Bank payments that pay down a hand-added loan (an Affirm plan paid from checking). Bagman links a payment when the
// amount matches and the text is in its name; the usual day breaks ties between plans with the same amount.
export function LoanPayments({ id, match, amount, day, payment, paid, picks, cal = "yes" }: {
  cal?: "new" | "yes" | "no"; id: string; match: string | null; amount: number | null; day: number | null; payment: number | null; paid: Pay[]; picks: Pick[];
}) {
  const router = useRouter();
  const [m, setM] = useState(match ?? "");
  const [a, setA] = useState(amount?.toString() ?? "");
  const [d, setD] = useState(day?.toString() ?? "");
  const [pick, setPick] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const [onCal, setOnCal] = useState(cal !== "no");
  const db = () => createClient();
  async function rematch() {
    await db().rpc("match_loan_payments");
    router.refresh();
  }
  async function save(field: "pay_match" | "pay_amount" | "pay_day", raw: string) {
    const v = raw.trim();
    let n: string | number | null = v === "" ? null : v;
    if (field === "pay_amount" && n !== null && !(Number(n) > 0 && Number(n) <= 1e7)) return setErr("That amount doesn't look right.");
    if (field === "pay_day" && n !== null && !(Number.isInteger(Number(n)) && Number(n) >= 1 && Number(n) <= 31)) return setErr("A day is 1 to 31.");
    if (field !== "pay_match" && n !== null) n = Number(n);
    setErr("");
    const { error } = await db().from("accounts").update({ [field]: n }).eq("id", id);
    if (error) return setErr("Couldn't save that. Try again.");
    await rematch();
  }
  async function link(txn: string, account: string | null) {
    setBusy(true);
    const { error } = await db().rpc("link_loan_payment", { txn, account });
    setBusy(false);
    if (error) return setErr("Couldn't change that. Try again.");
    setErr("");
    setPick("");
    router.refresh();
  }
  const box = "flex items-center border border-line rounded-xl px-3 h-10 bg-surface focus-within:border-ink";
  const input = "w-full text-sm text-ink tabular outline-none bg-transparent";
  return (
    <details className="text-sm" open={paid.length > 0 || undefined}>
      <summary className="cursor-pointer text-muted select-none">
        Payments from your bank{paid.length ? ` (${paid.length})` : m ? "" : ": off"}
      </summary>
      <div className="mt-3 space-y-3">
        <div className="grid grid-cols-3 gap-3 max-w-md">
          <label className="space-y-1 text-xs text-muted block">Name has
            <span className={box}><input value={m} onChange={(e) => setM(e.target.value)} onBlur={() => m !== (match ?? "") && save("pay_match", m)} placeholder="affirm" aria-label="Bank payment name has" className={input} /></span>
          </label>
          <label className="space-y-1 text-xs text-muted block">Amount
            <span className={box}><input inputMode="decimal" value={a} onChange={(e) => setA(e.target.value.replace(/[^\d.]/g, ""))} onBlur={() => a !== (amount?.toString() ?? "") && save("pay_amount", a)} placeholder={payment ? String(payment) : "0"} aria-label="Bank payment amount" className={input} /></span>
          </label>
          <label className="space-y-1 text-xs text-muted block">Usual day
            <span className={box}><input inputMode="numeric" value={d} onChange={(e) => setD(e.target.value.replace(/\D/g, ""))} onBlur={() => d !== (day?.toString() ?? "") && save("pay_day", d)} placeholder="Any" aria-label="Usual day of the month" className={input} /></span>
          </label>
        </div>
        <p className="text-xs text-muted">A bank payment with this amount and name lowers what&apos;s owed here. Blank amount uses the monthly payment. Clear the name to stop matching. Only payments after you last typed Still owed count.</p>
        {paid.length > 0 && (
          <ul className="divide-y divide-line border border-line rounded-xl max-w-md">
            {paid.map((p) => (
              <li key={p.id} className="flex items-center justify-between gap-3 px-3 py-2">
                <span className="min-w-0">
                  <span className={`tabular ${p.counted ? "" : "text-muted line-through"}`}>{p.label}</span>
                  {p.off && <span className="block text-xs text-muted">Paid from {p.off}, which is switched off, so it doesn&apos;t count here. Unlink it, or switch the account on to count it.</span>}
                </span>
                <button type="button" disabled={busy} onClick={() => link(p.id, null)} className="text-xs text-muted hover:text-ink shrink-0">{p.off ? "Unlink" : "Not this loan"}</button>
              </li>
            ))}
          </ul>
        )}
        {picks.length > 0 && (
          <div className="flex gap-2 max-w-md">
            <select value={pick} onChange={(e) => setPick(e.target.value)} aria-label="Link a bank payment" className="flex-1 min-w-0 border border-line rounded-xl px-3 h-10 bg-surface text-sm">
              <option value="">Link a bank payment by hand…</option>
              {picks.map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}
            </select>
            <button type="button" className="btn" disabled={!pick || busy} onClick={() => link(pick, id)}>Link</button>
          </div>
        )}
        {cal !== "new" && (
          <label className="flex items-center gap-2 text-xs text-muted">
            <input type="checkbox" checked={onCal} onChange={async (e) => {
              const next = e.target.checked;
              setOnCal(next);
              const { data, error } = await db().from("accounts").update({ cal_review: next ? "yes" : "no" }).eq("id", id).select("id");
              if (error || !data?.length) return setOnCal(!next), setErr("Couldn't save that. Try again.");
              router.refresh();
            }} />
            Show its payments on the calendar
          </label>
        )}
        {err && <p className="text-sm text-bad">{err}</p>}
      </div>
    </details>
  );
}
