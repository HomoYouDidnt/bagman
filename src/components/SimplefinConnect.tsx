"use client";

import { Check } from "lucide-react";
import { useState } from "react";

export type SimplefinResult = { accounts: number; banks: string[]; added: number; notices: string[]; waited: boolean; handover?: { done: unknown[]; suggest: unknown[] } | null };

const BRIDGE = "https://beta-bridge.simplefin.org/";
const a = (href: string, label: string) => <a href={href} target="_blank" rel="noreferrer" className="underline underline-offset-4">{label}</a>;

// SimpleFIN in three small parts: an account at SimpleFIN (the person signs up, agrees to its terms and pays there),
// a setup token for Bagman, then the paste. Connect is the test: what came in, or plain words for what's wrong.
// guide: the setup assistant's walk-through; without it (Add accounts, Settings) just the paste box with a short note.
export function SimplefinConnect({ guide = false, onDone, onBack }: { guide?: boolean; onDone?: (r: SimplefinResult) => void; onBack?: () => void }) {
  const [part, setPart] = useState(guide ? 0 : 2);
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [done, setDone] = useState<SimplefinResult | null>(null);
  async function connect(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setErr("");
    const res = await fetch("/api/bank/simplefin", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token }) }).catch(() => null);
    const body = await res?.json().catch(() => null);
    setBusy(false);
    if (!res?.ok || !body?.ok) return setErr(body?.error ?? "Bagman couldn't reach SimpleFIN. Check the internet connection and try again with the same token.");
    setToken("");
    setDone(body as SimplefinResult);
  }
  const parts = [
    { title: "Make a SimpleFIN account and add your bank", body: <><span className="block mb-2">SimpleFIN connects your banks to apps like this one, so you don&apos;t need a developer account. These steps happen at SimpleFIN, not in Bagman:</span>
      <ol className="list-decimal pl-5 space-y-1"><li>At {a(BRIDGE, "SimpleFIN Bridge")}, choose Get Started and open the sign-in link it emails you.</li>
        <li>Accept its terms and subscribe: $1.50 a month or $15 a year plus tax. It asks for this before you can add a bank.</li>
        <li>Under Financial Institutions, choose New Connection and log in to your bank there (up to 25 banks). Your bank password goes to SimpleFIN, never to Bagman.</li></ol>
      <span className="block mt-2 text-muted">You can cancel at SimpleFIN any time; what Bagman already brought in stays.</span></> },
    { title: "Make a setup token for Bagman", body: <>In SimpleFIN, open My Account. Under Apps choose New Connection, name it Bagman, and choose Create Setup Token. Copy the long code it shows. It works once, so paste it here next.</> },
  ];
  if (done) {
    const none = done.accounts === 0;
    return (
      <div className="space-y-3" role="status">
        <p className="flex items-start gap-2 text-sm">
          <Check size={16} className="text-brand shrink-0 mt-0.5" />
          <span>{done.waited ? "SimpleFIN is connected. It was asked a lot today, so Bagman brings in your accounts on a later sync." : none
            ? "SimpleFIN is connected, but it has no banks to share yet. Add your bank in SimpleFIN (New Connection), then press Sync now."
            : `Connected: ${done.accounts} ${done.accounts === 1 ? "account" : "accounts"}${done.banks.length ? ` from ${done.banks.join(", ")}` : ""}. SimpleFIN updates about once a day; this first sync brought up to the last 90 days. If a bank you add at SimpleFIN later doesn't show up after a sync, make a new setup token and paste it under Accounts, Add accounts.`}</span>
        </p>
        {done.notices.length > 0 && (
          <div className="rounded-xl border border-line p-3 text-sm space-y-1">
            <p className="font-medium">SimpleFIN says</p>
            {done.notices.map((n) => <p key={n} className="text-muted">{n}</p>)}
          </div>
        )}
        {!!done.handover?.done.length && <p className="text-sm text-muted">{done.handover.done.length === 1 ? "One account you already had" : `${done.handover.done.length} accounts you already had`} now come from SimpleFIN, with their earlier history kept, so nothing counts twice.</p>}
        {!!done.handover?.suggest.length && <p className="text-sm text-muted">{done.handover.suggest.length === 1 ? "One account looks like" : `${done.handover.suggest.length} accounts look like`} one you already have. Check them on the Accounts page.</p>}
        {onDone && <button onClick={() => onDone(done)} className="btn-primary">Continue</button>}
      </div>
    );
  }
  if (part < 2)
    return (
      <div className="space-y-4">
        <div className="text-xs text-muted tabular">Part {part + 1} of 3</div>
        <h2 className="text-lg font-semibold">{parts[part].title}</h2>
        <div className="text-sm">{parts[part].body}</div>
        <div className="flex flex-wrap items-center justify-between gap-3">
          {onBack || part ? <button type="button" onClick={part ? () => setPart(part - 1) : onBack} className="text-sm text-muted underline underline-offset-4 hover:text-ink">Back</button> : <span />}
          <button onClick={() => setPart(part + 1)} className="btn-primary">{part === 0 ? "I've added my bank" : "I copied the token"}</button>
        </div>
      </div>
    );
  return (
    <form onSubmit={connect} className="space-y-3">
      {guide ? <div className="text-xs text-muted tabular">Part 3 of 3</div> : null}
      {guide ? <h2 className="text-lg font-semibold">Paste your setup token</h2> : <div className="card-title">Connect SimpleFIN</div>}
      <p className="text-sm text-muted">{guide ? "Bagman uses the token once to connect, then brings in your accounts. The connection is saved encrypted on this computer." : <>Paste a setup token from {a(BRIDGE, "SimpleFIN")} (My Account, Apps, New Connection). $1.50 a month or $15 a year plus tax, paid to SimpleFIN.</>}</p>
      <label className="block space-y-1">
        <span className="text-sm font-medium">Setup token</span>
        <textarea value={token} onChange={(e) => setToken(e.target.value)} rows={3} autoComplete="off" spellCheck={false} className="input w-full font-mono text-xs break-all" placeholder="aHR0cHM6Ly9..." aria-label="SimpleFIN setup token" />
      </label>
      {err && <p className="text-sm text-bad" role="alert">{err}</p>}
      <div className="flex flex-wrap items-center justify-between gap-3">
        {guide ? <button type="button" onClick={() => setPart(1)} className="text-sm text-muted underline underline-offset-4 hover:text-ink">Back</button> : <span />}
        <button disabled={busy || !token.trim()} className="btn-primary">{busy ? "Connecting to SimpleFIN..." : "Connect"}</button>
      </div>
    </form>
  );
}
