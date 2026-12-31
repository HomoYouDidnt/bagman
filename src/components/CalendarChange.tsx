"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useId, useState } from "react";
import { useMoney } from "@/components/Money";
import { act } from "@/lib/actions/client";
import { EVERY, FREQS } from "@/lib/freq";

// "Change" on one payment of the calendar: skip it, mark it paid, move it, hide it, or put it back; for a repeating
// charge also its amount and schedule, or "I cancelled it". All through Bagman's actions, so each is logged with Undo
// and Ask Bagman can offer the same ones. A sync never undoes them.
export type CalItem = { item: string; date: string; on: string; name: string; amount: number; once?: string; changed?: string; today: string };

const CHOICES = FREQS.map((v) => [v, EVERY[v][0].toUpperCase() + EVERY[v].slice(1)]);

export function CalendarChange({ e }: { e: CalItem }) {
  const router = useRouter();
  const id = useId();
  const { parseAmount } = useMoney();
  const [to, setTo] = useState(e.date);
  const [amt, setAmt] = useState("");
  const [freq, setFreq] = useState("");
  const [busy, setBusy] = useState(false);
  const close = () => (document.getElementById(id) as HTMLElement & { hidePopover?: () => void })?.hidePopover?.();
  const run = async (action: string, args: Record<string, unknown>) => {
    setBusy(true);
    const r = await act(action, args, { refresh: router.refresh });
    setBusy(false);
    if (r.ok) close();
  };
  const pay = { item: e.item.startsWith("once") ? e.name : e.item, date: e.on };
  const stream = e.item.startsWith("s:") ? e.item.slice(2) : null;
  return (
    <>
      <button className="text-xs text-muted underline underline-offset-2 shrink-0" popoverTarget={id}>Change</button>
      <div id={id} popover="auto" className="card m-auto w-[min(400px,calc(100vw-32px))] p-5 space-y-4 backdrop:bg-black/30 text-sm">
        <div className="card-title">{e.name}</div>
        {e.changed ? (
          <div className="flex items-center justify-between gap-3">
            <span className="text-muted">{e.changed}</span>
            <button className="btn text-xs" disabled={busy} onClick={() => run("payment.reset", { item: e.item, date: e.on })}>Put it back</button>
          </div>
        ) : (
          <div className="flex flex-wrap gap-2">
            {!e.once && <button className="btn text-xs" disabled={busy} onClick={() => run("payment.skip", pay)}>Skip this one</button>}
            {!e.once && <button className="btn text-xs" disabled={busy} onClick={() => run("payment.paid", pay)}>Mark paid</button>}
            <button className="btn text-xs" disabled={busy} onClick={() => run("payment.hide", { item: e.once ? e.name : e.item, date: e.date })}>{e.once ? "Remove" : "Hide"}</button>
          </div>
        )}
        <form className="flex flex-wrap items-center gap-2" onSubmit={(ev) => (ev.preventDefault(), run("payment.move", { item: e.once ? e.name : e.item, date: e.once ? e.date : e.on, to }))}>
          <span>Move to</span>
          <input type="date" value={to} onChange={(ev) => setTo(ev.target.value)} className="input !py-1 !w-auto" aria-label="Move to" />
          <button className="btn text-xs" disabled={busy || to === e.date}>Move</button>
        </form>
        {stream && (
          <div className="border-t border-line pt-3 space-y-2">
            <div className="section-label">Every payment</div>
            <form className="flex flex-wrap items-center gap-2" onSubmit={(ev) => {
              ev.preventDefault();
              const n = amt ? parseAmount(amt) : null;
              run("recurring.edit", { stream, ...(n ? { amount: n } : {}), ...(freq ? { frequency: freq } : {}) });
            }}>
              <input value={amt} onChange={(ev) => setAmt(ev.target.value)} placeholder={String(e.amount)} inputMode="decimal" className="input !py-1 w-24" aria-label="Amount" />
              <select value={freq} onChange={(ev) => setFreq(ev.target.value)} className="input !py-1 !w-auto" aria-label="How often">
                <option value="">Same schedule</option>
                {CHOICES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
              </select>
              <button className="btn text-xs" disabled={busy || (!amt && !freq)}>Save</button>
            </form>
            <div className="flex flex-wrap gap-2">
              <button className="btn text-xs" disabled={busy} onClick={() => run("recurring.cancel", { stream, on: e.date > e.today ? e.date : e.today })}>I cancelled it</button>
              <button className="btn text-xs" disabled={busy} onClick={() => run("recurring.reset", { stream })}>Use the bank&apos;s numbers</button>
            </div>
          </div>
        )}
        {e.item.startsWith("l:") && <p className="text-xs text-muted">Its amount and day are on the <Link href="/debt" className="underline">Debt page</Link>.</p>}
        <button className="btn text-xs" popoverTarget={id} popoverTargetAction="hide">Close</button>
      </div>
    </>
  );
}

// "Add a one-time item": a bill or money coming in once, on a day (a car registration, a tax refund).
export function AddOnce({ month }: { month: string }) {
  const router = useRouter();
  const { parseAmount, symbol } = useMoney();
  const [open, setOpen] = useState(false);
  const [f, setF] = useState({ name: "", amount: "", date: `${month}-15`, income: false });
  const [busy, setBusy] = useState(false);
  if (!open) return <button className="btn text-sm" onClick={() => setOpen(true)}>Add a one-time item</button>;
  return (
    <form className="card p-4 flex flex-wrap items-end gap-3 text-sm" onSubmit={async (ev) => {
      ev.preventDefault();
      const amount = parseAmount(f.amount);
      if (!f.name.trim() || !amount) return;
      setBusy(true);
      const r = await act("calendar.add_once", { name: f.name.trim(), amount, date: f.date, income: f.income }, { refresh: router.refresh });
      setBusy(false);
      if (r.ok) { setOpen(false); setF({ ...f, name: "", amount: "" }); }
    }}>
      <label className="space-y-1"><span className="block text-xs text-muted">What</span>
        <input className="input !py-1" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} placeholder="Car registration" maxLength={80} /></label>
      <label className="space-y-1"><span className="block text-xs text-muted">Amount ({symbol})</span>
        <input className="input !py-1 w-28" value={f.amount} onChange={(e) => setF({ ...f, amount: e.target.value })} inputMode="decimal" /></label>
      <label className="space-y-1"><span className="block text-xs text-muted">Day</span>
        <input type="date" className="input !py-1" value={f.date} onChange={(e) => setF({ ...f, date: e.target.value })} /></label>
      <label className="flex items-center gap-2 pb-1.5"><input type="checkbox" checked={f.income} onChange={(e) => setF({ ...f, income: e.target.checked })} />Money coming in</label>
      <button className="btn-primary" disabled={busy}>Add</button>
      <button type="button" className="btn" onClick={() => setOpen(false)}>Cancel</button>
    </form>
  );
}

// A repeat charge with no schedule anyone could read (not the bank, not you, not its own charges): how often and its
// next day, in one go, so it goes on the calendar and leaves everyday spending. The same action as Change, logged with Undo.
export function SetSchedule({ id: stream, name, today }: { id: string; name: string; today: string }) {
  const router = useRouter();
  const [freq, setFreq] = useState("MONTHLY");
  const [next, setNext] = useState(today);
  const [busy, setBusy] = useState(false);
  return (
    <form className="flex flex-wrap items-center gap-2" onSubmit={async (ev) => {
      ev.preventDefault();
      setBusy(true);
      await act("recurring.edit", { stream, frequency: freq, next }, { refresh: router.refresh });
      setBusy(false);
    }}>
      <span className="text-ink">{name}:</span>
      <select value={freq} onChange={(ev) => setFreq(ev.target.value)} className="input !py-1 !w-auto" aria-label={`How often ${name} comes out`}>
        {CHOICES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
      </select>
      <span>next on</span>
      <input type="date" value={next} min={today} onChange={(ev) => setNext(ev.target.value)} className="input !py-1 !w-auto" aria-label={`Next day ${name} comes out`} />
      <button className="btn text-xs" disabled={busy || !next}>Save</button>
    </form>
  );
}
