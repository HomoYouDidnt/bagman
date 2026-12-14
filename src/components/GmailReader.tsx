"use client";

import { useCallback, useEffect, useState } from "react";
import { useMoney } from "@/components/Money";

// Settings > Banks: "Affirm from Gmail". Read-only access to the user's own Gmail, through a Google sign-in they own.
// The sign-in opens in the outside browser (a plain link: Bagman's window sends it there), since Google won't sign in
// inside an app window. Bagman then checks every few minutes until Google has sent the browser back.
type Status = {
  available: boolean; hasClient?: boolean; clientId?: string | null; connected?: boolean; email?: string | null;
  lastSync?: string | null; lastError?: string | null; lastResult?: Record<string, number> | null;
  plans?: { loan_id: string; merchant: string | null; status: string; remaining: number | null; next_due: string | null; next_amount: number | null }[];
};

const when = (iso: string | null | undefined) => (iso ? new Date(iso).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : "never");

export function GmailReader() {
  const { money } = useMoney();
  const [s, setS] = useState<Status | null>(null);
  const [edit, setEdit] = useState(false);
  const [id, setId] = useState("");
  const [secret, setSecret] = useState("");
  const [url, setUrl] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState("");

  const load = useCallback(async () => {
    const r = await fetch("/api/gmail", { cache: "no-store" }).catch(() => null);
    if (r?.ok) setS(await r.json());
  }, []);
  useEffect(() => { void load(); }, [load]);
  // Waiting on Google, or the first read running: look again every few seconds.
  useEffect(() => {
    const reading = s?.connected && !s.lastSync;
    if (!url && !reading) return;
    const t = setInterval(load, 3000);
    return () => clearInterval(t);
  }, [url, s?.connected, s?.lastSync, load]);
  useEffect(() => { if (s?.connected) setUrl(null); }, [s?.connected]);

  async function post(body: Record<string, string>) {
    setBusy(true); setMsg("");
    const r = await fetch("/api/gmail", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).catch(() => null);
    const j = r ? await r.json().catch(() => ({})) : { error: "Bagman didn't answer." };
    setBusy(false);
    if (!r?.ok) setMsg(j.error ?? "That didn't work. Try again.");
    return r?.ok ? j : null;
  }

  if (!s) return <div className="h-16 animate-pulse" aria-busy="true" />;
  if (!s.available) return <p className="text-sm text-muted">Works in the Bagman desktop app.</p>;

  const plans = (s.plans ?? []).filter((p) => p.status === "open");
  return (
    <div className="space-y-4">
      {(!s.hasClient || edit) && (
        <div className="space-y-3 max-w-lg">
          <p className="text-sm">
            Paste the client ID and secret from your own Google Cloud project (a <b>Desktop app</b> client, with the Gmail API turned on).
            Bagman asks Google for read-only mail access and reads only Affirm&apos;s signed emails.
          </p>
          <input className="select font-mono !text-[13px]" autoComplete="off" spellCheck={false} placeholder="Client ID (…apps.googleusercontent.com)" value={id} onChange={(e) => setId(e.target.value)} />
          <input className="select font-mono !text-[13px]" type="password" autoComplete="off" spellCheck={false} placeholder="Client secret" value={secret} onChange={(e) => setSecret(e.target.value)} />
          <div className="flex items-center gap-3">
            <button className="btn-primary" disabled={busy || !id || !secret} onClick={async () => { if (await post({ action: "client", client_id: id, client_secret: secret })) { setEdit(false); setId(""); setSecret(""); await load(); } }}>Save</button>
            {edit && <button className="btn" onClick={() => setEdit(false)}>Cancel</button>}
          </div>
        </div>
      )}

      {s.hasClient && !edit && (!s.connected || !!s.lastError?.includes("Connect again")) && (
        <div className="space-y-2">
          {url ? (
            <p className="text-sm">
              <a href={url} target="_blank" rel="noopener noreferrer" className="btn-primary inline-block">Open Google sign-in</a>
              <span className="text-muted ml-3">It opens in your browser. Pick your Gmail and allow reading mail; this page updates by itself.</span>
            </p>
          ) : (
            <button className="btn-primary" disabled={busy} onClick={async () => { const j = await post({ action: "connect" }); if (j?.url) setUrl(j.url); }}>Connect Gmail</button>
          )}
          <button className="text-sm text-muted hover:text-ink block" onClick={() => setEdit(true)}>Change client ID</button>
        </div>
      )}

      {s.connected && (
        <div className="space-y-3">
          <p className="text-sm">
            Reading <b>{s.email}</b> (read-only). Last read {when(s.lastSync)}
            {s.lastResult ? `: ${s.lastResult.plans_open ?? 0} open plans, ${s.lastResult.plans_paid ?? 0} paid off` : s.lastSync ? "" : " (first read running)"}.
          </p>
          {s.lastError && <p className="text-sm text-bad">{s.lastError}</p>}
          {plans.length > 0 && (
            <ul className="text-sm divide-y divide-[var(--line)]">
              {plans.map((p) => (
                <li key={p.loan_id} className="py-1.5 flex justify-between gap-3">
                  <span className="truncate">{p.merchant ?? "Affirm plan"}</span>
                  <span className="text-muted shrink-0">
                    {money(p.remaining)} left{p.next_due ? ` · ${money(p.next_amount)} on ${new Date(p.next_due + "T12:00:00").toLocaleDateString(undefined, { month: "short", day: "numeric" })}` : ""}
                  </span>
                </li>
              ))}
            </ul>
          )}
          <div className="flex items-center gap-3">
            <button className="btn" disabled={busy} onClick={async () => { if (await post({ action: "sync" })) await load(); }}>{busy ? "Reading… (Google allows about 80 emails a minute)" : "Read now"}</button>
            <button className="text-sm text-muted hover:text-ink" disabled={busy} onClick={async () => { if (await post({ action: "disconnect" })) await load(); }}>Disconnect</button>
          </div>
        </div>
      )}
      {msg && <p className="text-sm text-bad">{msg}</p>}
    </div>
  );
}
