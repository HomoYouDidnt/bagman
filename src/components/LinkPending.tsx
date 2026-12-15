"use client";

import { useLinkStatus } from "next/link";

// The cue that a page is on its way, put inside a <Link>. Bagman has no loading.tsx on purpose (lib/no-loading-file.test.ts):
// with one, Next aliases a change of search params (Show 50 more, a filter, a calendar month) onto a prefetched page and the
// move never finishes. So a thin bar along the top stands in for the grey placeholder page.
export function LinkPending() {
  const { pending } = useLinkStatus();
  return pending ? <span aria-hidden className="fixed inset-x-0 top-0 z-50 h-0.5 bg-brand animate-pulse pointer-events-none" /> : null;
}
