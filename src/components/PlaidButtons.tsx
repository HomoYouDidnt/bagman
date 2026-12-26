"use client";

import { useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { usePlaidLink } from "react-plaid-link";
import { toast } from "@/components/Toast";
import { plural } from "@/lib/format";
import { linkCountText, REMOVE_WARNING } from "@/lib/link-guard";
import type { LinkCount } from "@/lib/link-count";

export type LinkKind = "bank" | "investments";
export type Linked = { institution: string | null; accounts: number; added: number; holdings: number; kind: LinkKind };

// "Linked First Platypus Bank: 7 accounts, 331 transactions". Investments count holdings instead.
export const linkedText = (r: Linked) =>
  `Linked ${r.institution ?? "your bank"}: ${plural(r.accounts, "account")}, ${r.kind === "investments" ? plural(r.holdings, "holding") : plural(r.added, "transaction")}`;

const FAILED = "Couldn't reach Bagman. Check your connection and try again.";

// itemId: Link's update mode, to sign back in to that connection; success then just re-syncs it.
// quiet: the caller shows `result` and `error` itself, so no toast.
export function useLinkBank(itemId?: string, { quiet = false } = {}) {
  const router = useRouter();
  const [token, setToken] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [kind, setKind] = useState<LinkKind>("bank");
  const [error, setError] = useState("");
  const [result, setResult] = useState<Linked | null>(null);

  // Every request ends here: the button resets, success shows the counts, a failure (even a dropped connection) shows why.
  const run = useCallback(
    async (req: () => Promise<Response>, k: LinkKind) => {
      setBusy(true);
      setError("");
      setResult(null);
      try {
        const res = await req();
        const body = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(body.error ?? "Linking failed. Try again in a moment.");
        if (!itemId) {
          const r: Linked = { institution: body.institution ?? null, accounts: body.accounts ?? 0, added: body.added ?? 0, holdings: body.holdings ?? 0, kind: k };
          setResult(r);
          if (!quiet) toast(linkedText(r), undefined, { label: "Open dashboard", run: () => router.push("/") });
        }
      } catch (e) {
        const msg = e instanceof TypeError ? FAILED : e instanceof Error ? e.message : FAILED; // fetch throws TypeError "Failed to fetch"
        setError(msg);
        if (!quiet) toast(msg);
      } finally {
        setBusy(false);
        setToken(null);
        router.refresh();
      }
    },
    [router, itemId, quiet],
  );
  // The bank and accounts picked go along, so the server can refuse a bank that's already linked before saving a copy.
  const onSuccess = useCallback(
    (public_token: string, meta: { institution?: { institution_id?: string } | null; accounts?: { mask?: string | null; type?: string | null; subtype?: string | null }[] }) =>
      run(() => (itemId ? fetch("/api/plaid/sync", { method: "POST" }) : fetch("/api/plaid/exchange", { method: "POST", body: JSON.stringify({
        public_token, institution_id: meta?.institution?.institution_id ?? null, accounts: (meta?.accounts ?? []).map((a) => ({ mask: a.mask ?? null, type: a.type ?? null, subtype: a.subtype ?? null })),
      }) })), kind),
    [run, itemId, kind],
  );
  const { open, ready } = usePlaidLink({ token, onSuccess, onExit: () => setToken(null) });

  useEffect(() => {
    if (token && ready) open();
  }, [token, ready, open]);

  async function start(sandbox = false, k: LinkKind = "bank") {
    setError("");
    setKind(k);
    const payload = JSON.stringify({ kind: k, itemId });
    if (sandbox) return run(() => fetch("/api/plaid/sandbox", { method: "POST", body: payload }), k);
    try {
      const res = await fetch("/api/plaid/link-token", { method: "POST", body: payload });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) return setError(body.error ?? "Could not start Plaid");
      setToken(body.link_token);
    } catch {
      setError(FAILED);
      if (!quiet) toast(FAILED);
    }
  }
  return { start, busy, kind, error, result };
}

export function LinkBankButton({ label = "Add account", primary = false, sandbox = false, kind = "bank" }: { label?: string; primary?: boolean; sandbox?: boolean; kind?: LinkKind }) {
  const { start, busy, error } = useLinkBank();
  return (
    <span className="inline-flex flex-col items-center gap-1">
      <button onClick={() => start(sandbox, kind)} disabled={busy} className={primary ? "btn-primary" : "btn"}>
        {busy ? (kind === "investments" ? "Importing holdings..." : "Importing transactions...") : label}
      </button>
      {error && <span className="text-xs text-bad">{error}</span>}
    </span>
  );
}

/** New Zealand: links the server's Akahu personal app (every bank on that Akahu login). */
export function useAkahu() {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function start() {
    setBusy(true);
    setError("");
    const res = await fetch("/api/bank/akahu", { method: "POST" });
    if (!res.ok) setError((await res.json().catch(() => ({}))).error ?? "Linking failed");
    setBusy(false);
    router.refresh();
  }
  return { start, busy, error };
}

export function AkahuButton({ primary = false }: { primary?: boolean }) {
  const { start, busy, error } = useAkahu();
  return (
    <span className="inline-flex flex-col items-center gap-1">
      <button className={primary ? "btn-primary" : "btn"} disabled={busy} onClick={start}>
        {busy ? "Importing transactions..." : "+ Add NZ banks (Akahu)"}
      </button>
      {error && <span className="text-xs text-bad">{error}</span>}
    </span>
  );
}

/** Reconnect and Remove, with a confirm step, for one bank connection. Reconnect is Plaid's sign-in-again, which keeps
 *  the same link; on Plaid's free plan Remove uses a link up for good, so its confirm says so when real banks are on. */
export function ConnectionActions({ itemId, broken, name, live = false }: { itemId: string; broken: boolean; name: string; live?: boolean }) {
  const router = useRouter();
  const { start, busy, error } = useLinkBank(itemId);
  const [confirm, setConfirm] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [removeError, setRemoveError] = useState("");
  async function remove() {
    setRemoving(true);
    setRemoveError("");
    const res = await fetch("/api/plaid/remove", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ itemId }) });
    setRemoving(false);
    if (!res.ok) return setRemoveError((await res.json().catch(() => ({}))).error ?? "Couldn't remove it");
    setConfirm(false);
    router.refresh();
  }
  const reconnect = (primary: boolean) => (
    <button className={primary ? "btn-primary" : "btn"} onClick={() => { setConfirm(false); start(); }} disabled={busy || removing}>{busy ? "Reconnecting..." : "Reconnect"}</button>
  );
  return (
    <span className="flex flex-col items-end gap-1 max-w-md">
      {confirm ? (
        <>
          <span className="text-xs text-muted text-right">Remove {name} and its transactions?{live ? ` ${REMOVE_WARNING}` : ""}</span>
          <span className="flex items-center gap-2">
            {live && reconnect(true)}
            <button className="btn text-bad" onClick={remove} disabled={removing}>{removing ? "Removing..." : "Remove anyway"}</button>
            <button className="btn" onClick={() => setConfirm(false)} disabled={removing}>Cancel</button>
          </span>
        </>
      ) : (
        <span className="flex items-center gap-2">
          {(broken || live) && reconnect(broken)}
          <button className="btn" onClick={() => setConfirm(true)}>Remove</button>
        </span>
      )}
      {(error || removeError) && <span className="text-xs text-bad">{error || removeError}</span>}
    </span>
  );
}

/** "3 of 10 free bank links used", and which banks were linked before, so the same bank isn't linked twice. Real banks only. */
export function LinkCountNote({ count, className = "" }: { count: LinkCount | null; className?: string }) {
  if (!count?.live) return null;
  return (
    <p className={`text-xs text-muted ${className}`}>
      <span className={count.used >= 8 ? "text-bad" : "text-ink"}>{linkCountText(count.used)}.</span>{" "}
      {count.before.length
        ? `Linked before: ${count.before.join(", ")}. Linking one of these again uses another free link, so use Reconnect on Accounts if it stopped working.`
        : "Link each bank once. If one stops working, press Reconnect instead of removing it."}
    </p>
  );
}

/** The same count for client pages, from /api/plaid/links. */
export function useLinkCount() {
  const [count, setCount] = useState<LinkCount | null>(null);
  useEffect(() => {
    fetch("/api/plaid/links").then((r) => (r.ok ? r.json() : null)).then(setCount).catch(() => {});
  }, []);
  return count;
}

type SyncJob = { id: string; phase: "asking" | "syncing" | "done"; done: boolean; report: { headline: string; lines: string[] } | null; error?: string };
const SYNC_CEILING_MS = 150_000; // the server stops waiting on banks at 60 s; past this the button lets go anyway
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Sync now: asks each bank for anything new (when that's on in Settings > Banks), waits for their answers, then syncs.
// It starts the run and reads its progress (api/plaid/refresh), so a slow bank or a dropped request never leaves the
// button stuck: it always ends with a word, and a line per bank that was asked.
export function SyncButton({ subtle = false }: { subtle?: boolean }) {
  const router = useRouter();
  const [busy, setBusy] = useState<"" | "asking" | "syncing">("");
  const [result, setResult] = useState("");
  const [lines, setLines] = useState<string[]>([]);
  useEffect(() => {
    if (!result) return;
    const t = setTimeout(() => setResult(""), 4000);
    return () => clearTimeout(t);
  }, [result]);
  async function sync() {
    setBusy("syncing");
    setLines([]);
    setResult("");
    const end = Date.now() + SYNC_CEILING_MS;
    try {
      const res = await fetch("/api/plaid/refresh", { method: "POST", signal: AbortSignal.timeout(20_000) });
      let job = (await res.json().catch(() => ({}))) as SyncJob;
      if (!res.ok) throw new Error(job.error ?? "Sync failed. Try again in a moment.");
      for (let misses = 0; !job.done; ) {
        setBusy(job.phase === "asking" ? "asking" : "syncing");
        if (Date.now() > end) {
          setResult("Still syncing");
          setLines(["Still working in the background. New charges show up here when it's done."]);
          return;
        }
        await wait(1500);
        try {
          const r = await fetch(`/api/plaid/refresh?id=${encodeURIComponent(job.id)}`, { cache: "no-store", signal: AbortSignal.timeout(10_000) });
          const next = (await r.json().catch(() => ({}))) as SyncJob;
          if (r.status === 404) throw new Error(next.error ?? "Sync failed. Try again in a moment.");
          if (!r.ok) throw new TypeError("status");
          job = next;
          misses = 0;
        } catch (e) {
          if (!(e instanceof TypeError) && !(e instanceof DOMException)) throw e;
          if (++misses >= 4) throw new TypeError("gone"); // Bagman stopped answering
        }
      }
      setResult(job.report?.headline ?? "Up to date");
      setLines(job.report?.lines ?? []);
    } catch (e) {
      setResult("Sync failed");
      setLines([e instanceof TypeError || e instanceof DOMException ? FAILED : e instanceof Error ? e.message : FAILED]);
    } finally {
      setBusy("");
      router.refresh();
    }
  }
  return (
    <span className={`relative inline-flex flex-col ${subtle ? "items-end" : "items-start"}`}>
      <button className={subtle ? "text-xs underline underline-offset-2 hover:opacity-70" : "btn"} disabled={!!busy} aria-live="polite" onClick={sync}>
        {busy === "asking" ? "Asking your banks for anything new…" : busy ? "Syncing..." : result || "Sync now"}
      </button>
      {!busy && lines.length > 0 && (
        <span role="status" className={`absolute ${subtle ? "right-0" : "left-0"} top-full mt-2 z-20 w-80 max-w-[calc(100vw-32px)] card p-3 text-xs text-left space-y-1 shadow-[var(--shadow-card)]`}>
          {lines.map((l) => <span key={l} className="block">{l}</span>)}
          <button type="button" className="text-muted hover:text-ink underline underline-offset-2" onClick={() => setLines([])}>Close</button>
        </span>
      )}
    </span>
  );
}

// Test mode: Plaid's window only takes its made-up banks. Says how to sign in there, and where real banks start.
export function TestModeNote() {
  return (
    <p className="text-sm text-muted max-w-md">
      Test mode: Plaid only shows made-up banks. Sign in with <code className="font-mono text-ink">user_good</code> and <code className="font-mono text-ink">pass_good</code>.{" "}
      <a href="/welcome?step=keys" className="text-ink underline underline-offset-2 hover:opacity-70">Use your real bank</a>
    </p>
  );
}

// Linked now: removes a second copy of a bank (the same accounts, linked again). /api/plaid/remove revokes it at Plaid.
export function RemoveCopy({ itemId, name, alsoRemoves }: { itemId: string; name: string; alsoRemoves?: string }) {
  const router = useRouter();
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  async function remove() {
    setBusy(true);
    setErr("");
    const res = await fetch("/api/plaid/remove", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ itemId }) }).catch(() => null);
    setBusy(false);
    if (!res?.ok) return setErr("Couldn't remove it. Try again.");
    router.refresh();
  }
  return confirm ? (
    <span className="flex flex-wrap items-center gap-2 text-sm">
      <span className="text-muted">Remove this copy of {name}? {alsoRemoves ? `The other one keeps the accounts that are in both. This also removes ${alsoRemoves}, which only this copy has, and ${alsoRemoves.includes(",") ? "their" : "its"} transactions.` : "The other one keeps all your transactions."}</span>
      <button className="btn text-bad" onClick={remove} disabled={busy}>{busy ? "Removing..." : "Remove copy"}</button>
      <button className="text-muted hover:text-ink" onClick={() => setConfirm(false)} disabled={busy}>Cancel</button>
      {err && <span className="text-bad">{err}</span>}
    </span>
  ) : (
    <button className="btn !py-1 text-sm" onClick={() => setConfirm(true)}>Remove this copy</button>
  );
}
