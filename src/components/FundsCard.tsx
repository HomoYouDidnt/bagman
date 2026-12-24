"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { useMoney } from "@/components/Money";
import { act } from "@/lib/actions/client";
import type { FundView } from "@/lib/funds";
import type { FundAccount } from "@/lib/funds-load";

const amountOf = (s: string) => (s.trim() === "" ? null : Number(s));
const clean = (s: string) => s.replace(/[^0-9.]/g, "");

// Named funds on their own page. Every change goes through act() (lib/actions), so it shows in Activity with Undo and
// Ask Bagman can make the same changes at your request. No real money moves.
export function FundsCard({ funds, accounts, off = [], missing }: { funds: FundView[]; accounts: FundAccount[]; off?: { id: string; name: string }[]; missing: boolean }) {
  const { money0 } = useMoney();
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [adding, setAdding] = useState(funds.length === 0);
  const [form, setForm] = useState({ name: "", target: "", saved: "", account: "" });
  const refresh = () => router.refresh();
  // Each call names its action as written, so actions.test.ts can check it against the catalog.
  const run = async (call: () => ReturnType<typeof act>) => {
    setBusy(true);
    const r = await call();
    setBusy(false);
    return r.ok;
  };
  const acctName = (id: string | null | undefined) => accounts.find((a) => a.id === id)?.name ?? off.find((a) => a.id === id)?.name ?? "an account";
  const target = amountOf(form.target), start = amountOf(form.saved);
  const formOk = form.name.trim() && target != null && target > 0 && (start == null || start >= 0);

  if (missing) return <section className="card p-6 text-sm text-muted">Funds come with Bagman&apos;s latest update. Restart Bagman to finish it.</section>;

  return (
    <section className="card p-6 space-y-5" aria-label="Funds">
      <div className="space-y-1">
        {/* The button sits beside the title, not the paragraph, so the text keeps the card's width on a phone. */}
        <div className="flex items-center justify-between gap-4">
          <div className="card-title">Funds</div>
          {!adding && <button type="button" className="btn shrink-0" onClick={() => setAdding(true)}>Add a fund</button>}
        </div>
        <p className="text-sm text-muted">
          Money you&apos;re putting aside for something, like a car repair or a health emergency. No real money moves here: a fund is a number you keep,
          and it can also count the balance of a savings account. &quot;Saved so far&quot; on <Link href="/budgets" className="underline underline-offset-2 hover:text-ink">Budgets</Link> can go toward one.
        </p>
      </div>

      {adding && (
        <form className="space-y-3 rounded-2xl bg-canvas p-4" onSubmit={async (e) => {
          e.preventDefault();
          if (!formOk) return;
          const ok = await run(() => act("fund.add", { name: form.name.trim(), target, ...(start ? { saved: start } : {}), ...(form.account ? { account: form.account } : {}) }, { refresh }));
          if (ok) { setForm({ name: "", target: "", saved: "", account: "" }); setAdding(false); }
        }}>
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="space-y-1 text-sm sm:col-span-2"><span className="text-muted">Name</span>
              <input className="input w-full" placeholder="Car repair, Health emergency, House repair" maxLength={80} value={form.name} disabled={busy} onChange={(e) => setForm({ ...form, name: e.target.value })} />
            </label>
            <label className="space-y-1 text-sm"><span className="text-muted">Target</span>
              <input className="input w-full tabular" inputMode="decimal" placeholder="1000" value={form.target} disabled={busy} onChange={(e) => setForm({ ...form, target: clean(e.target.value) })} />
            </label>
            <label className="space-y-1 text-sm"><span className="text-muted">Already put aside (optional)</span>
              <input className="input w-full tabular" inputMode="decimal" placeholder="0" value={form.saved} disabled={busy} onChange={(e) => setForm({ ...form, saved: clean(e.target.value) })} />
            </label>
            {accounts.length > 0 && (
              <label className="space-y-1 text-sm sm:col-span-2"><span className="text-muted">Count a savings account&apos;s balance (optional)</span>
                <AccountPick accounts={accounts} value={form.account} disabled={busy} onChange={(v) => setForm({ ...form, account: v })} />
              </label>
            )}
          </div>
          <div className="flex gap-2">
            <button className="btn-primary !py-2" disabled={busy || !formOk}>Add fund</button>
            {funds.length > 0 && <button type="button" className="btn" disabled={busy} onClick={() => setAdding(false)}>Cancel</button>}
          </div>
        </form>
      )}

      {funds.length > 0 && (
        <ul className="space-y-4">
          {funds.map((f) => <FundRow key={`${f.id}|${f.saved}|${f.target}|${f.name}|${f.account_id ?? ""}`} f={f} busy={busy} accounts={accounts} acctName={acctName} run={run} refresh={refresh} money0={money0} />)}
        </ul>
      )}
      {funds.some((f) => f.account_id) && (
        <p className="text-xs text-muted">Funds that count the same account share its balance in order: the first takes what it still needs, then the next, so no dollar counts twice.</p>
      )}
    </section>
  );
}

function FundRow({ f, busy, accounts, acctName, run, refresh, money0 }: {
  f: FundView; busy: boolean; accounts: FundAccount[]; acctName: (id: string | null | undefined) => string;
  run: (call: () => ReturnType<typeof act>) => Promise<boolean>; refresh: () => void; money0: (n: number | null | undefined) => string;
}) {
  const [mode, setMode] = useState<"" | "add" | "take" | "edit">("");
  const [amount, setAmount] = useState("");
  const [edit, setEdit] = useState({ name: f.name, target: String(f.target), saved: String(f.saved), account: f.account_id ?? "" });
  const n = amountOf(amount);
  const t = amountOf(edit.target), sv = amountOf(edit.saved);
  const editOk = edit.name.trim() && t != null && t > 0 && sv != null && sv >= 0;

  async function saveEdit() {
    if (!editOk) return;
    const args: Record<string, unknown> = { fund: f.id };
    if (edit.name.trim() !== f.name) args.name = edit.name.trim();
    if (t !== f.target) args.target = t;
    if (sv !== f.saved) args.saved = sv;
    if ((edit.account || null) !== (f.account_id ?? null)) args.account = edit.account || null;
    if (Object.keys(args).length === 1) return setMode("");
    if (await run(() => act("fund.edit", args, { refresh }))) setMode("");
  }

  return (
    <li className="space-y-2">
      <div className="flex items-baseline justify-between gap-3">
        <span className="font-medium truncate min-w-0" title={f.name}>{f.name}{f.done && <span className="ml-2 text-xs text-good">Full</span>}</span>
        <span className="tabular text-sm shrink-0 whitespace-nowrap"><span className="font-medium">{money0(f.total)}</span> <span className="text-muted">of {money0(f.target)}</span></span>
      </div>
      <div className="h-2 rounded-full bg-canvas overflow-hidden" role="progressbar" aria-label={`${f.name} progress`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(f.share * 100)}>
        <div className="h-full rounded-full transition-[width] duration-300" style={{ width: `${f.share * 100}%`, background: f.done ? "var(--good)" : "var(--ink)" }} />
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted">
        <span>
          {/* "+ $0 from Savings" read as a mistake: say why the account adds nothing (switched off, a fund before it took the balance, or it's empty). */}
          {money0(f.saved)} put aside{f.account_id ? (f.accountOff ? `. ${acctName(f.account_id)} is switched off, so its balance doesn't count. Switch it on in Accounts, or pick another account in Edit` : f.fromAccount > 0 ? ` + ${money0(f.fromAccount)} from ${acctName(f.account_id)}` : f.saved >= f.target ? "" : `, nothing left in ${acctName(f.account_id)} to count`) : ""}{f.left > 0 ? `, ${money0(f.left)} to go` : ""}
        </span>
        <span className="flex gap-3">
          <button type="button" className="underline underline-offset-2 hover:text-ink" disabled={busy} onClick={() => setMode(mode === "add" ? "" : "add")}>Add money</button>
          {f.saved > 0 && <button type="button" className="underline underline-offset-2 hover:text-ink" disabled={busy} onClick={() => setMode(mode === "take" ? "" : "take")}>Take out</button>}
          <button type="button" className="underline underline-offset-2 hover:text-ink" disabled={busy} onClick={() => setMode(mode === "edit" ? "" : "edit")}>Edit</button>
        </span>
      </div>

      {(mode === "add" || mode === "take") && (
        <form className="flex flex-wrap items-center gap-2 text-sm" onSubmit={async (e) => {
          e.preventDefault();
          if (n == null || !(n > 0)) return;
          if (await run(() => act("fund.add_money", { fund: f.id, amount: n, ...(mode === "take" ? { take: true } : {}) }, { refresh }))) { setAmount(""); setMode(""); }
        }}>
          <span className="text-muted">{mode === "add" ? "Put" : "Take out"} $</span>
          <input className="input w-28 tabular" inputMode="decimal" aria-label={mode === "add" ? "Amount to put aside" : "Amount to take out"} autoFocus value={amount} disabled={busy} onChange={(e) => setAmount(clean(e.target.value))} />
          <button className="btn" disabled={busy || n == null || !(n > 0) || (mode === "take" && n > f.saved)}>{mode === "add" ? "Add" : "Take out"}</button>
          <span className="w-full text-xs text-muted">Only the number in Bagman changes. Move the money in your bank yourself if you want it kept apart.</span>
        </form>
      )}

      {mode === "edit" && (
        <form className="space-y-3 rounded-2xl bg-canvas p-4 text-sm" onSubmit={(e) => { e.preventDefault(); saveEdit(); }}>
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="space-y-1 sm:col-span-2"><span className="text-muted">Name</span>
              <input className="input w-full" maxLength={80} value={edit.name} disabled={busy} onChange={(e) => setEdit({ ...edit, name: e.target.value })} />
            </label>
            <label className="space-y-1"><span className="text-muted">Target</span>
              <input className="input w-full tabular" inputMode="decimal" value={edit.target} disabled={busy} onChange={(e) => setEdit({ ...edit, target: clean(e.target.value) })} />
            </label>
            <label className="space-y-1"><span className="text-muted">Put aside</span>
              <input className="input w-full tabular" inputMode="decimal" value={edit.saved} disabled={busy} onChange={(e) => setEdit({ ...edit, saved: clean(e.target.value) })} />
            </label>
            {(accounts.length > 0 || f.accountOff) && (
              <label className="space-y-1 sm:col-span-2"><span className="text-muted">Count a savings account&apos;s balance</span>
                <AccountPick accounts={accounts} value={edit.account} off={f.accountOff && f.account_id ? { id: f.account_id, name: acctName(f.account_id) } : undefined} disabled={busy} onChange={(v) => setEdit({ ...edit, account: v })} />
              </label>
            )}
          </div>
          <div className="flex flex-wrap gap-2">
            <button className="btn-primary !py-2" disabled={busy || !editOk}>Save</button>
            <button type="button" className="btn" disabled={busy} onClick={() => setMode("")}>Cancel</button>
            <button type="button" className="btn text-bad ml-auto" disabled={busy} onClick={() => run(() => act("fund.remove", { fund: f.id }, { refresh }))}>Remove fund</button>
          </div>
        </form>
      )}
    </li>
  );
}

// off: the switched-off account this fund still points at, shown so the box reads right; it can't be picked again.
function AccountPick({ accounts, value, off, disabled, onChange }: { accounts: FundAccount[]; value: string; off?: { id: string; name: string }; disabled: boolean; onChange: (v: string) => void }) {
  const { money0 } = useMoney();
  return (
    <select className="select w-full" value={value} disabled={disabled} onChange={(e) => onChange(e.target.value)}>
      <option value="">No account, just what I mark</option>
      {off && <option value={off.id} disabled>{off.name} (switched off, counts $0)</option>}
      {accounts.map((a) => <option key={a.id} value={a.id}>{a.name}{a.balance != null ? ` (${money0(a.balance)})` : ""}</option>)}
    </select>
  );
}
