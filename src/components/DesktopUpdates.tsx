"use client";

import { RefreshCw } from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";

// Updates live in the desktop app (desktop/lib/updater.cjs). These pieces only show inside it, where the window's
// preload hands Bagman's own pages a small bridge; in a browser they render nothing.
export type UpdateStatus = {
  version: string;
  can: boolean;
  auto: boolean;
  checking: boolean;
  ready: string | null;
  lastCheck: string | null;
  error: string | null;
  result?: UpdateResult | null;
};

export type UpdateResult = { ok: boolean; version: string; from: string | null; reason?: string; at: string };

// What happened at the last restart for an update, for a week afterwards; a failure says why in plain words.
export function resultText(r: UpdateResult | null | undefined, current: string, now = Date.now()): string | null {
  if (!r) return null;
  const at = Date.parse(r.at);
  if (!Number.isFinite(at) || now - at > 7 * 86400000) return null;
  if (r.ok) return `Updated to ${r.version} ${whenText(r.at, now)}.`;
  return `The update to ${r.version} didn't install, so you're still on ${current}: ${r.reason ?? "no reason was logged"}. Your data is fine, and Check for updates tries again.`;
}

type Bridge = {
  status: () => Promise<UpdateStatus | null>;
  check: () => Promise<UpdateStatus | null>;
  restart: () => Promise<UpdateStatus | null>;
  onChange?: (fn: (s: UpdateStatus) => void) => () => void;
};

const bridge = (): Bridge | null => (typeof window === "undefined" ? null : ((window as unknown as { bagmanDesktop?: { updates?: Bridge } }).bagmanDesktop?.updates ?? null));

function useUpdates(pollMs = 0) {
  const [s, setS] = useState<UpdateStatus | null>(null);
  const refresh = useCallback(async () => {
    const b = bridge();
    if (b) setS(await b.status().catch(() => null));
  }, []);
  useEffect(() => {
    const b = bridge();
    if (!b) return;
    refresh();
    const off = b.onChange?.((n) => setS(n));
    const t = pollMs ? setInterval(refresh, pollMs) : undefined;
    return () => {
      off?.();
      if (t) clearInterval(t);
    };
  }, [pollMs, refresh]);
  return { s, setS, refresh };
}

export function whenText(iso: string | null, now = Date.now()): string {
  const t = Date.parse(iso ?? "");
  if (!Number.isFinite(t)) return "not yet";
  const min = Math.round((now - t) / 60e3);
  if (min < 1) return "just now";
  if (min < 60) return `${min} minute${min === 1 ? "" : "s"} ago`;
  const h = Math.round(min / 60);
  if (h < 24) return `${h} hour${h === 1 ? "" : "s"} ago`;
  const d = Math.round(h / 24);
  return `${d} day${d === 1 ? "" : "s"} ago`;
}

// The Improve Bagman page's card: which version this is, and a button to check now.
export function UpdatesCard() {
  const { s, setS } = useUpdates();
  const [busy, setBusy] = useState(false);
  if (!s) return null;
  const run = async (fn: () => Promise<UpdateStatus | null>) => {
    setBusy(true);
    try {
      const n = await fn();
      if (n) setS(n);
    } finally {
      setBusy(false);
    }
  };
  const working = busy || s.checking;
  const last = resultText(s.result, s.version);
  let line: string;
  if (!s.can) line = "This copy of Bagman isn't set up to update itself.";
  else if (s.ready) line = `Version ${s.ready} is downloaded and checked. Restart to switch to it. Your data is backed up first and stays as it is.`;
  else if (working) line = "Checking GitHub, and downloading if there's something new. A new version is about 200 MB.";
  else if (s.error) line = s.error;
  else line = `You're up to date. Last checked ${whenText(s.lastCheck)}.${s.auto ? " Bagman also checks on its own twice a day." : ""}`;
  return (
    <section className="card p-6 space-y-4">
      <div className="space-y-1">
        <div className="flex items-center justify-between gap-3">
          <h3 className="font-semibold">Updates</h3>
          <span className="text-sm text-muted">Version {s.version}</span>
        </div>
        <p className={`text-sm ${s.error && !working && !s.ready ? "text-bad" : "text-muted"}`} role="status">{line}</p>
        {last && <p className={`text-sm ${s.result?.ok ? "text-muted" : "text-bad"}`}>{last}</p>}
      </div>
      {s.can && (
        <div className="flex flex-wrap gap-2">
          {s.ready ? (
            <button className="btn btn-primary" disabled={busy} onClick={() => run(bridge()!.restart)}>Restart to update to {s.ready}</button>
          ) : (
            <button className="btn inline-flex items-center gap-1.5" disabled={working} onClick={() => run(bridge()!.check)}>
              <RefreshCw size={14} className={working ? "animate-spin" : ""} /> {working ? "Checking" : "Check for updates"}
            </button>
          )}
        </div>
      )}
    </section>
  );
}

// On every page once a new version is downloaded, because a notification is easy to miss.
export function UpdateBanner() {
  const { s } = useUpdates(10 * 60e3);
  const [busy, setBusy] = useState(false);
  if (!s?.ready) return null;
  return (
    <section role="status" className="card mb-6 flex flex-wrap items-center gap-3 px-5 py-3">
      <span className="size-2 rounded-full shrink-0 bg-good" />
      <p className="flex-1 min-w-0 text-sm">Bagman {s.ready} is ready. It takes about a minute, and your data stays as it is.</p>
      <Link href="/settings?group=improve" className="text-sm text-muted hover:text-ink">What&apos;s this?</Link>
      <button className="btn !py-1 text-sm" disabled={busy} onClick={async () => { setBusy(true); await bridge()?.restart().catch(() => null); setBusy(false); }}>
        {busy ? "Restarting" : "Restart to update"}
      </button>
    </section>
  );
}
