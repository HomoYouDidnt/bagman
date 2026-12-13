"use client";

import { Plus, X } from "lucide-react";
import { useState } from "react";
import { Dropdown } from "@/components/Dropdown";
import { Modal } from "@/components/Modal";
import { useMoney } from "@/components/Money";
import { categoryOptions } from "@/components/RuleForm";
import type { Category, Txn } from "@/lib/data";
import { checkParts } from "@/lib/splits";
import { createClient } from "@/utils/supabase/client";

type Part = { amount: string; category_id: string | null; note: string };

// Split one charge across categories (migration 0042): an Amazon or Costco order that was groceries, household and a
// gift. What the parts don't cover stays in the charge's own category. Nothing saves until Save.
export function SplitDialog({ t, cats, ownCategory, onClose, onDone }: { t: Txn; cats: Category[]; ownCategory: string; onClose: () => void; onDone: (msg: string) => void }) {
  const { money, signed } = useMoney();
  const start: Part[] = t.splits?.length
    ? t.splits.map((s) => ({ amount: String(s.amount), category_id: s.category_id, note: s.note ?? "" }))
    : [{ amount: "", category_id: null, note: "" }];
  const [parts, setParts] = useState<Part[]>(start);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const filled = parts.filter((p) => p.amount.trim() || p.category_id);
  const check = checkParts(t.amount, filled);
  const own = cats.find((c) => c.id === ownCategory)?.label ?? "Uncategorized";
  const set = (i: number, patch: Partial<Part>) => setParts(parts.map((p, j) => (j === i ? { ...p, ...patch } : p)));

  async function save() {
    if (filled.length && !check.ok) return setError(check.error);
    setBusy(true);
    setError(null);
    const db = createClient();
    const old = t.splits ?? [];
    // Replace the parts: the database checks they're this user's and never add up to more than the charge.
    const del = await db.from("transaction_splits").delete().eq("transaction_id", t.id);
    if (del.error) return (setBusy(false), setError("Couldn't save the split. Try again."));
    if (filled.length) {
      const { error: e } = await db.from("transaction_splits").insert(filled.map((p) => ({ transaction_id: t.id, amount: Number(p.amount), category_id: p.category_id, note: p.note.trim() || null })));
      if (e) {
        if (old.length) await db.from("transaction_splits").insert(old.map((s) => ({ transaction_id: t.id, amount: s.amount, category_id: s.category_id, note: s.note })));
        setBusy(false);
        return setError(/more than the charge/.test(e.message) ? "The parts add up to more than the charge." : "Couldn't save the split. Try again.");
      }
    }
    onDone(filled.length ? `Split into ${filled.length + (check.ok && check.rest > 0 ? 1 : 0)} parts` : "Split removed");
  }

  return (
    <Modal label="Split this charge" onClose={onClose} className="space-y-4 w-[min(32rem,92vw)]">
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="font-medium">Split this charge</div>
          <div className="text-xs text-muted truncate">{t.custom_name || t.merchant_name || t.name} · {signed(t.amount, t.currency)}</div>
        </div>
        <button type="button" aria-label="Close" onClick={onClose} className="p-2.5 -mr-2 rounded-full hover:bg-[var(--hover)]"><X size={18} /></button>
      </div>
      <ul className="space-y-2">
        {parts.map((p, i) => (
          <li key={i} className="flex items-center gap-2">
            <input
              inputMode="decimal"
              aria-label={`Amount for part ${i + 1}`}
              placeholder="0.00"
              value={p.amount}
              onChange={(e) => set(i, { amount: e.target.value.replace(/[^\d.]/g, "") })}
              className="select !w-24 tabular"
            />
            <div className="flex-1 min-w-0">
              <Dropdown label={`Category for part ${i + 1}`} value={p.category_id ?? ""} options={categoryOptions(cats)} onChange={(v) => set(i, { category_id: v || null })} placeholder="Pick a category" searchable />
            </div>
            <button type="button" aria-label={`Remove part ${i + 1}`} onClick={() => setParts(parts.filter((_, j) => j !== i))} className="p-2 rounded-lg text-muted hover:bg-[var(--hover)] hover:text-ink"><X size={16} /></button>
          </li>
        ))}
      </ul>
      <button type="button" onClick={() => setParts([...parts, { amount: "", category_id: null, note: "" }])} className="text-sm inline-flex items-center gap-1.5 text-muted hover:text-ink">
        <Plus size={15} /> Add a part
      </button>
      <p className={`text-sm ${check.ok ? "text-muted" : "text-bad"}`}>
        {check.ok ? `${money(check.rest, t.currency)} stays in ${own}.` : filled.length ? check.error : ""}
      </p>
      {error && <p className="text-sm text-bad">{error}</p>}
      <div className="flex gap-2 justify-end">
        {!!t.splits?.length && <button type="button" onClick={() => { setParts([]); }} className="btn !py-2 mr-auto">Clear parts</button>}
        <button type="button" onClick={onClose} className="btn !py-2">Cancel</button>
        <button type="button" onClick={save} disabled={busy || (!!filled.length && !check.ok)} className="btn-primary !py-2">{busy ? "Saving..." : "Save"}</button>
      </div>
    </Modal>
  );
}
