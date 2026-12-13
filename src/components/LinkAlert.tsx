import Link from "next/link";
import type { LinkIssue } from "@/lib/link-health";

// A bank link that needs the user, on every page until it's fixed (link-health.ts decides what counts).
// The fix itself lives on Accounts, where each connection has its own Sign in again button.
export function LinkAlert({ issues }: { issues: LinkIssue[] }) {
  if (!issues.length) return null;
  return (
    <section role="status" className="card overflow-hidden mb-6 border border-bad/40">
      {issues.map((i) => (
        <div key={`${i.id}-${i.kind}`} className="flex flex-wrap items-center gap-3 px-5 py-3 border-b border-line last:border-0">
          <span className={`size-2 rounded-full shrink-0 ${i.kind === "expiring" || i.kind === "stale" ? "bg-[var(--warn,#d97706)]" : "bg-bad"}`} />
          <p className="flex-1 min-w-0 text-sm">{i.text}</p>
          <Link href="/accounts#connections" className="btn !py-1 text-sm">{i.fix ? "Sign in again" : "Open Accounts"}</Link>
        </div>
      ))}
    </section>
  );
}
