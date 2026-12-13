"use client";

import { Check, Plus, X } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { Modal } from "@/components/Modal";
import { useMoney } from "@/components/Money";
import { ordinal, type PlannedItem } from "@/lib/planned";
import { createClient } from "@/utils/supabase/client";

export type PlannedRow = { id: string; name: string; amount: number; income: boolean; day: number; note: string | null; active: boolean };
const SETUP = "Planned money needs Bagman's database update. Restart Bagman, then try again.";

// Saves new planned items. Returns an error message, or "" when saved.
async function addPlanned(items: PlannedItem[]) {
  const db = createClient();
  const { data: { user } } = await db.auth.getUser();
  if (!user) return "Couldn't save that. Try again in a moment.";
  const { error } = await db.from("planned").insert(items.map((p) => ({ user_id: user.id, name: p.name, amount: p.amount, income: p.income, day: p.day, note: p.note ?? null })));
  if (!error) return "";
  console.error("[bagman] planned:", error.code, error.message);
  return ["42P01", "PGRST205", "42501"].includes(error.code) ? SETUP : "Couldn't save that.";
}

const line = (p: { amount: number; income: boolean; day: number }, money: (n: number) => string) =>
  `${p.income ? "+" : ""}${money(p.amount)} on the ${ordinal(p.day)} of every month`;

// The chat's ```planned block: what it would add, saved only when the user presses Add.
export function PlannedOffer({ items }: { items: PlannedItem[] }) {
  const router = useRouter();
  const { money } = useMoney();
  const [state, setState] = useState<"idle" | "saving" | "saved">("idle");
  const [err, setErr] = useState("");
  async function add() {
    setState("saving");
    const e = await addPlanned(items);
    setErr(e);
    setState(e ? "idle" : "saved");
    if (!e) router.refresh();
  }
  return (
    <div className="rounded-2xl border border-line p-3 space-y-2 text-sm">
      <ul className="space-y-1">
        {items.map((p, i) => (
          <li key={i} className="flex justify-between gap-3">
            <span className="truncate">{p.name}</span>
            <span className={`tabular shrink-0 ${p.income ? "text-good" : ""}`}>{line(p, money)}</span>
          </li>
        ))}
      </ul>
      {err && <p className="text-bad text-xs">{err}</p>}
      <button onClick={add} disabled={state !== "idle"} className="btn !py-1 text-sm inline-flex items-center gap-1.5">
        {state === "saved" ? <><Check size={14} />Added to your calendar</> : state === "saving" ? "Adding…" : "Add to my calendar"}
      </button>
    </div>
  );
}

// The Calendar page's "Planned money": monthly money in or out the bank doesn't show as repeating. Add, pause, remove.
export function PlannedMoney({ rows, missing }: { rows: PlannedRow[]; missing?: boolean }) {
  const router = useRouter();
  const { money, parseAmount, symbol } = useMoney();
  const [open, setOpen] = useState(false);
  const empty = { name: "", amount: "", income: true, day: "" };
  const [f, setF] = useState(empty);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    const amount = Math.round(Math.abs(parseAmount(f.amount)) * 100) / 100;
    const day = Number(f.day);
    if (!f.name.trim()) return setErr("Add a name, like who it's from or what it's for.");
    if (!amount) return setErr("Add an amount.");
    if (!Number.isInteger(day) || day < 1 || day > 31) return setErr("Pick a day from 1 to 31.");
    setBusy(true);
    const e2 = await addPlanned([{ name: f.name.trim().slice(0, 80), amount, income: f.income, day }]);
    setBusy(false);
    if (e2) return setErr(e2);
    setErr("");
    setF(empty);
    setOpen(false);
    router.refresh();
  }
  async function change(id: string, patch: Partial<PlannedRow> | null) {
    const db = createClient().from("planned");
    const { error } = patch ? await db.update(patch).eq("id", id) : await db.delete().eq("id", id);
    if (error) setErr("Couldn't save that.");
    router.refresh();
  }

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between px-1">
        <div className="section-label">Planned money</div>
        {!missing && <button onClick={() => setOpen(true)} className="inline-flex items-center gap-1 text-sm underline underline-offset-2 hover:opacity-70"><Plus size={14} /> Add</button>}
      </div>
      <section className="card overflow-hidden">
        {missing ? <p className="px-6 py-4 text-sm text-muted">{SETUP}</p>
          : rows.length ? rows.map((p) => (
            <div key={p.id} className={`flex items-center justify-between gap-4 px-6 py-3 border-b border-line last:border-0 text-sm ${p.active ? "" : "opacity-50"}`}>
              <span className="truncate">{p.name}<span className="text-xs text-muted ml-2">{p.income ? "Money in" : "Money out"}{p.active ? "" : ", paused"}</span></span>
              <span className="flex items-center gap-3 shrink-0">
                <span className={`tabular ${p.income ? "text-good" : ""}`}>{line(p, money)}</span>
                <button onClick={() => change(p.id, { active: !p.active })} className="text-xs underline underline-offset-2 text-muted hover:text-ink">{p.active ? "Pause" : "Resume"}</button>
                <button onClick={() => confirm(`Remove ${p.name}?`) && change(p.id, null)} aria-label={`Remove ${p.name}`} className="p-1 rounded-full text-muted hover:text-ink hover:bg-[var(--hover)]"><X size={14} /></button>
              </span>
            </div>
          )) : <p className="px-6 py-4 text-sm text-muted">Money you know comes in or goes out each month that your bank doesn&apos;t show yet, like family chipping in on a bill. It goes on the calendar and counts in Left this month.</p>}
        {err && !open && <p className="px-6 pb-3 text-bad text-xs">{err}</p>}
      </section>
      {open && (
        <Modal label="Add planned money" onClose={() => setOpen(false)}>
          <form onSubmit={submit} className="space-y-4">
            <div className="flex items-center justify-between">
              <div className="card-title">Add planned money</div>
              <button type="button" aria-label="Close" onClick={() => setOpen(false)} className="p-2 -mr-2 rounded-full hover:bg-[var(--hover)]"><X size={18} /></button>
            </div>
            <div className="grid grid-cols-2 gap-1 p-1 bg-canvas rounded-full text-sm">
              {[true, false].map((income) => (
                <button key={String(income)} type="button" onClick={() => setF({ ...f, income })} className={`rounded-full py-1.5 ${f.income === income ? "bg-surface shadow-sm font-medium" : "text-muted"}`}>
                  {income ? "Money in" : "Money out"}
                </button>
              ))}
            </div>
            <label className="block space-y-1.5">
              <span className="text-sm font-medium">Name</span>
              <input data-autofocus value={f.name} maxLength={80} onChange={(e) => setF({ ...f, name: e.target.value })} placeholder="e.g. Roommate, internet share" className="select" />
            </label>
            <div className="grid grid-cols-2 gap-3">
              <label className="block space-y-1.5">
                <span className="text-sm font-medium">Amount ({symbol})</span>
                <input value={f.amount} inputMode="decimal" onChange={(e) => setF({ ...f, amount: e.target.value })} placeholder="250" className="select tabular" />
              </label>
              <label className="block space-y-1.5">
                <span className="text-sm font-medium">Day of the month</span>
                <input value={f.day} inputMode="numeric" onChange={(e) => setF({ ...f, day: e.target.value.replace(/\D/g, "").slice(0, 2) })} placeholder="26" className="select tabular" />
              </label>
            </div>
            {err && <p className="text-bad text-sm">{err}</p>}
            <button disabled={busy} className="btn w-full">{busy ? "Adding…" : "Add"}</button>
          </form>
        </Modal>
      )}
    </div>
  );
}
