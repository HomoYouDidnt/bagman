"use client";

import { Download, FileText, Mail, Paperclip, Plus, Search, Trash2, X } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { Modal } from "@/components/Modal";
import { useMoney } from "@/components/Money";
import { toast } from "@/components/Toast";

export type ChargeView = { id: string; date: string; amount: number; name: string; account: string | null };
type FileRef = { file: string; name: string; mime: string; size: number };
export type ReceiptView = {
  id: string; source: "email" | "upload"; merchant: string | null; amount: number | null; charged: number | null; receipt_date: string | null; order_ref: string | null;
  files: FileRef[]; matched: "none" | "auto" | "hand"; tax: boolean; note: string | null; created_at: string; charge: ChargeView | null; options: ChargeView[];
};
type Finder = { connected: boolean; on: boolean; lastRead: string | null; error: string | null; result: { looked: number; found: number; matched: number; more: boolean; amazon?: { charges: number; open: number; affirm: number } } | null };

async function post(body: Record<string, unknown>) {
  const r = await fetch("/api/receipts", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error ?? "Something went wrong.");
  return j;
}

export function Receipts({ receipts, today, picked, finder }: { receipts: ReceiptView[]; today: string; picked: ChargeView | null; finder: Finder | null }) {
  const router = useRouter();
  const { money, dayLabel } = useMoney();
  const [adding, setAdding] = useState(!!picked);
  const [viewing, setViewing] = useState<FileRef | null>(null);
  const [q, setQ] = useState("");
  const year = today.slice(0, 4);
  const [exp, setExp] = useState({ from: `${year}-01-01`, to: today, tax: false });
  const open = receipts.filter((r) => !r.charge);
  const shown = receipts.filter((r) => !q || `${r.merchant ?? ""} ${r.note ?? ""} ${r.charge?.name ?? ""} ${r.amount ?? ""}`.toLowerCase().includes(q.toLowerCase()));
  const chargeLine = (c: ChargeView) => `${dayLabel(c.date)} · ${c.name} · ${money(c.amount)}${c.account ? ` · ${c.account}` : ""}`;

  async function act(body: Record<string, unknown>, done?: string) {
    try {
      await post(body);
      if (done) toast(done);
      router.refresh();
    } catch (e) {
      toast((e as Error).message);
    }
  }

  return (
    <div className="max-w-3xl space-y-6">
      <div className="flex flex-wrap items-center gap-3">
        <button onClick={() => setAdding(true)} className="btn-primary inline-flex items-center gap-1.5"><Plus size={16} /> Add a receipt</button>
        <div className="relative flex-1 min-w-48">
          <Search size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-muted" />
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search receipts" aria-label="Search receipts" className="select !pl-9" />
        </div>
      </div>

      {finder && <FinderCard finder={finder} onChange={() => router.refresh()} />}

      {!!open.length && (
        <div className="space-y-3">
          <div className="section-label px-1">Needs a charge ({open.length})</div>
          <section className="card overflow-hidden">
            {open.slice(0, 30).map((r) => (
              <div key={r.id} className="px-6 py-4 border-b border-line last:border-0 space-y-2">
                <div className="flex items-center justify-between gap-3 text-sm">
                  <span className="truncate font-medium">{r.merchant ?? "Receipt"}</span>
                  <span className="tabular shrink-0">{r.amount != null ? money(r.amount) : "No amount"}{r.receipt_date ? ` · ${dayLabel(r.receipt_date)}` : ""}</span>
                </div>
                {r.options.length ? (
                  <div className="flex flex-col gap-1.5">
                    <span className="text-xs text-muted">{r.amount != null && r.options.every((o) => Math.abs(o.amount - r.amount!) < 0.005) ? "Which charge is it?" : "No charge with this amount. Is it one of these?"}</span>
                    {r.options.map((o) => (
                      <button key={o.id} onClick={() => act({ action: "match", id: r.id, txn: o.id }, `Matched to ${o.name}`)} className="text-left text-sm rounded-xl border border-line px-3 py-2 hover:bg-[var(--hover)]">{chargeLine(o)}</button>
                    ))}
                  </div>
                ) : <p className="text-xs text-muted">{r.receipt_date ? "No charge near this day yet. Bagman checks again after each bank sync." : "Add the day to find its charge."}</p>}
              </div>
            ))}
          </section>
        </div>
      )}

      <div className="space-y-3">
        <div className="section-label px-1">All receipts ({receipts.length})</div>
        <section className="card overflow-hidden">
          {shown.length ? shown.map((r) => <Row key={r.id} r={r} chargeLine={chargeLine} onView={setViewing} act={act} />)
            : <p className="px-6 py-4 text-sm text-muted">{receipts.length ? "No receipt matches that search." : "Add a photo or a PDF of a receipt, or let Bagman find them in your Gmail. Each one gets matched to the charge it paid for, and you can export them all for taxes."}</p>}
        </section>
      </div>

      <section className="card p-6 space-y-3">
        <div className="card-title">Export for taxes</div>
        <p className="text-sm text-muted">One .zip with a spreadsheet (day, store, amount, category, the charge it paid for) and every receipt&apos;s file, named by day and store.</p>
        <div className="grid grid-cols-2 gap-3">
          <label className="space-y-1.5"><span className="text-sm font-medium">From</span><input type="date" value={exp.from} onChange={(e) => setExp({ ...exp, from: e.target.value })} className="select" /></label>
          <label className="space-y-1.5"><span className="text-sm font-medium">To</span><input type="date" value={exp.to} onChange={(e) => setExp({ ...exp, to: e.target.value })} className="select" /></label>
        </div>
        <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={exp.tax} onChange={(e) => setExp({ ...exp, tax: e.target.checked })} /> Only receipts marked for taxes</label>
        <a href={`/api/receipts/export?${new URLSearchParams({ from: exp.from, to: exp.to, ...(exp.tax ? { tax: "1" } : {}) })}`} download className="btn inline-flex items-center gap-1.5"><Download size={15} /> Export</a>
      </section>

      {adding && <AddReceipt picked={picked} today={today} chargeLine={chargeLine} onClose={() => setAdding(false)} onDone={(matched) => { setAdding(false); toast(matched ? "Receipt saved and matched to its charge" : "Receipt saved"); router.refresh(); }} />}
      {viewing && <Viewer f={viewing} onClose={() => setViewing(null)} />}
    </div>
  );
}

function Row({ r, chargeLine, onView, act }: { r: ReceiptView; chargeLine: (c: ChargeView) => string; onView: (f: FileRef) => void; act: (b: Record<string, unknown>, done?: string) => Promise<void> }) {
  const { money, dayLabel } = useMoney();
  const [edit, setEdit] = useState(false);
  const [f, setF] = useState({ merchant: r.merchant ?? "", amount: r.amount != null ? r.amount.toFixed(2) : "", date: r.receipt_date ?? "", note: r.note ?? "" });
  const name = r.merchant ?? "Receipt";
  return (
    <div id={r.id} className="px-6 py-4 border-b border-line last:border-0 space-y-2 text-sm">
      <div className="flex items-start gap-3">
        <span className="mt-0.5 text-muted shrink-0">{r.source === "email" ? <Mail size={16} aria-label="Found in your email" /> : <Paperclip size={16} aria-label="Added by you" />}</span>
        <div className="flex-1 min-w-0">
          <div className="flex items-center justify-between gap-3">
            <span className="truncate font-medium">{name}</span>
            <span className="tabular shrink-0 font-medium">{r.amount != null ? money(r.amount) : ""}</span>
          </div>
          <div className="text-xs text-muted">
            {r.receipt_date ? dayLabel(r.receipt_date) : "No date"}{r.charged != null ? ` · ${money(r.charged)} on the card` : ""}{r.order_ref ? ` · Order ${r.order_ref}` : ""}
          </div>
          <div className="text-xs mt-1">
            {r.charge ? <span>Paid by <Link href={`/transactions?q=${encodeURIComponent(r.charge.name)}&from=${r.charge.date}&to=${r.charge.date}`} className="underline underline-offset-2">{chargeLine(r.charge)}</Link>{r.matched === "auto" ? " (matched by Bagman)" : ""}</span>
              : <span className="text-muted">No charge yet</span>}
          </div>
          {r.note && !edit && <div className="text-xs text-muted mt-1">{r.note}</div>}
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 pl-7 text-xs">
        {r.files.map((x) => (
          <button key={x.file} onClick={() => onView(x)} className="inline-flex items-center gap-1 underline underline-offset-2 hover:opacity-70"><FileText size={13} /> {x.mime === "text/html" ? "Email" : x.name}</button>
        ))}
        <label className="inline-flex items-center gap-1.5"><input type="checkbox" checked={r.tax} onChange={(e) => act({ action: "edit", id: r.id, tax: e.target.checked }, e.target.checked ? `${name} marked for taxes` : `${name} unmarked`)} /> For taxes</label>
        <button onClick={() => setEdit(!edit)} className="underline underline-offset-2 text-muted hover:text-ink">{edit ? "Close" : "Edit"}</button>
        {r.charge && <button onClick={() => act({ action: "match", id: r.id, txn: null }, "Unmatched. Bagman won't match it again by itself.")} className="underline underline-offset-2 text-muted hover:text-ink">Wrong charge</button>}
        {r.source === "email" && <button onClick={() => act({ action: "edit", id: r.id, hidden: true }, `${name} hidden`)} className="underline underline-offset-2 text-muted hover:text-ink">Not a receipt</button>}
        <button onClick={() => confirm(`Delete this receipt from ${name} and its files?`) && act({ action: "delete", id: r.id }, "Receipt deleted")} aria-label={`Delete receipt from ${name}`} className="text-muted hover:text-bad"><Trash2 size={14} /></button>
      </div>
      {edit && (
        <form
          className="pl-7 grid grid-cols-2 gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            const amount = f.amount.trim() ? Number(f.amount.replace(/[$,\s]/g, "")) : null;
            act({ action: "edit", id: r.id, merchant: f.merchant, amount, date: f.date || null, note: f.note }, "Receipt saved").then(() => setEdit(false));
          }}
        >
          <input value={f.merchant} onChange={(e) => setF({ ...f, merchant: e.target.value })} placeholder="Store" maxLength={120} aria-label="Store" className="select" />
          <input value={f.amount} onChange={(e) => setF({ ...f, amount: e.target.value })} placeholder="Amount" inputMode="decimal" aria-label="Amount" className="select" />
          <input type="date" value={f.date} onChange={(e) => setF({ ...f, date: e.target.value })} aria-label="Day" className="select" />
          <input value={f.note} onChange={(e) => setF({ ...f, note: e.target.value })} placeholder="Note (what it was for)" maxLength={500} aria-label="Note" className="select" />
          <button className="btn col-span-2 justify-self-start">Save</button>
        </form>
      )}
    </div>
  );
}

function AddReceipt({ picked, today, chargeLine, onClose, onDone }: { picked: ChargeView | null; today: string; chargeLine: (c: ChargeView) => string; onClose: () => void; onDone: (matched: boolean) => void }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  async function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setBusy(true);
    setErr("");
    const form = new FormData(e.currentTarget);
    if (picked) form.set("txn", picked.id);
    const r = await fetch("/api/receipts/upload", { method: "POST", body: form }).catch(() => null);
    const j = r ? await r.json().catch(() => ({})) : {};
    setBusy(false);
    if (!r?.ok) return setErr(j.error ?? "Couldn't save that receipt.");
    onDone(!!j.matched);
  }
  return (
    <Modal label="Add a receipt" onClose={onClose}>
      <form onSubmit={submit} className="space-y-4">
        <div className="flex items-center justify-between">
          <div className="card-title">Add a receipt</div>
          <button type="button" aria-label="Close" onClick={onClose} className="p-2 -mr-2 rounded-full hover:bg-[var(--hover)]"><X size={18} /></button>
        </div>
        {picked && <p className="text-sm rounded-xl bg-canvas px-3 py-2">For {chargeLine(picked)}</p>}
        <label className="block space-y-1.5">
          <span className="text-sm font-medium">Photo or PDF</span>
          <input data-autofocus name="file" type="file" multiple required accept="image/jpeg,image/png,image/webp,image/heic,.heic,application/pdf" className="block w-full text-sm" />
          <span className="block text-xs text-muted">Up to 5 files, 10 MB each. They stay on this computer.</span>
        </label>
        <div className="grid grid-cols-2 gap-3">
          <label className="space-y-1.5"><span className="text-sm font-medium">Store</span><input name="merchant" defaultValue={picked?.name ?? ""} maxLength={120} className="select" /></label>
          <label className="space-y-1.5"><span className="text-sm font-medium">Amount</span><input name="amount" inputMode="decimal" defaultValue={picked ? picked.amount.toFixed(2) : ""} placeholder="0.00" className="select" /></label>
          <label className="space-y-1.5"><span className="text-sm font-medium">Day</span><input name="date" type="date" defaultValue={picked?.date ?? today} className="select" /></label>
          <label className="space-y-1.5"><span className="text-sm font-medium">Note</span><input name="note" maxLength={500} placeholder="What it was for" className="select" /></label>
        </div>
        <label className="flex items-center gap-2 text-sm"><input name="tax" type="checkbox" /> For taxes</label>
        {!picked && <p className="text-xs text-muted">With the amount and the day, Bagman finds the charge it paid for.</p>}
        {err && <p className="text-bad text-sm">{err}</p>}
        <button disabled={busy} className="btn-primary w-full">{busy ? "Saving…" : "Save receipt"}</button>
      </form>
    </Modal>
  );
}

function Viewer({ f, onClose }: { f: FileRef; onClose: () => void }) {
  const src = `/api/receipts/file/${f.file}`;
  const kind = f.file.split(".").pop();
  return (
    <Modal label={f.name} onClose={onClose} className="space-y-3 md:!max-w-4xl md:!w-[90vw]">
      <div className="flex items-center justify-between gap-3">
        <div className="font-medium truncate">{f.mime === "text/html" ? "Receipt email" : f.name}</div>
        <div className="flex items-center gap-2">
          <a href={`${src}?download=1`} download className="btn !py-1 inline-flex items-center gap-1.5"><Download size={14} /> Save</a>
          <button type="button" aria-label="Close" onClick={onClose} className="p-2 -mr-2 rounded-full hover:bg-[var(--hover)]"><X size={18} /></button>
        </div>
      </div>
      {kind === "html" ? <iframe src={src} sandbox="" title="Receipt email" className="w-full h-[70vh] rounded-xl border border-line bg-white" />
        : kind === "pdf" ? <iframe src={src} title={f.name} className="w-full h-[70vh] rounded-xl border border-line bg-white" />
        : kind === "heic" ? <p className="text-sm text-muted">This photo is in Apple&apos;s HEIC format, which can&apos;t show here. Save it to open it.</p>
        // eslint-disable-next-line @next/next/no-img-element
        : <img src={src} alt={f.name} className="max-h-[70vh] mx-auto rounded-xl" />}
    </Modal>
  );
}

function FinderCard({ finder, onChange }: { finder: Finder; onChange: () => void }) {
  const [busy, setBusy] = useState(false);
  if (!finder.connected)
    return <p className="text-sm text-muted px-1">To find receipts in your email, connect Gmail in <Link href="/settings" className="underline underline-offset-2">Settings</Link> first (the same read-only sign-in as the Affirm reader).</p>;
  async function run(body: Record<string, unknown>, done?: (j: Record<string, unknown>) => string) {
    setBusy(true);
    try {
      const j = await post(body);
      if (done) toast(done(j));
    } catch (e) {
      toast((e as Error).message);
    }
    setBusy(false);
    onChange();
  }
  const r = finder.result;
  return (
    <section className="card p-6 space-y-3">
      <div className="flex items-center justify-between gap-3">
        <div className="card-title">Receipts from Gmail</div>
        <label className="inline-flex items-center gap-2 text-sm">
          <input type="checkbox" checked={finder.on} disabled={busy} onChange={(e) => run({ action: "finder", on: e.target.checked })} /> {finder.on ? "On" : "Off"}
        </label>
      </div>
      <p className="text-sm text-muted">
        Bagman looks at store emails (Gmail&apos;s Purchases tab, and subjects like receipt, invoice or order confirmation) and keeps the store, total, day and a copy of the email on this computer. Amazon orders get split into the charges Amazon really made: one for each box, and one for each order in a box, each saying which order it was. It never sends mail anywhere.
        {finder.on ? " It looks again every few hours." : ""}
      </p>
      {finder.on && (
        <div className="flex flex-wrap items-center gap-3">
          <button disabled={busy} onClick={() => run({ action: "find" }, (j) => `Found ${j.found ?? 0} receipts so far, ${j.matched ?? 0} matched just now`)} className="btn">
            {busy ? "Looking… (about 80 emails a minute)" : "Look now"}
          </button>
          {r && <span className="text-xs text-muted">{r.looked} emails looked at, {r.found} receipts{r.amazon ? `, ${r.amazon.charges} Amazon charge${r.amazon.charges === 1 ? "" : "s"} tied to their order${r.amazon.open ? `, ${r.amazon.open} Amazon box${r.amazon.open === 1 ? "" : "es"} no charge fits yet` : ""}${r.amazon.affirm ? `, ${r.amazon.affirm} paid with Affirm` : ""}` : ""}{r.more ? ", more to read next time" : ""}</span>}
        </div>
      )}
      {finder.error && <p className="text-bad text-sm">{finder.error}</p>}
    </section>
  );
}
