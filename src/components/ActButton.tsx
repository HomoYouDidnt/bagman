"use client";

import { useRouter } from "next/navigation";
import { useState, type ReactNode } from "react";
import { act } from "@/lib/actions/client";

// A button that runs one of Bagman's actions (lib/actions/catalog.ts): logged, with Undo on the toast.
export function ActButton({ action, args, className = "btn", children, onDone }: { action: string; args: Record<string, unknown>; className?: string; children: ReactNode; onDone?: () => void }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  return (
    <button className={className} disabled={busy} onClick={async () => {
      setBusy(true);
      const r = await act(action, args, { refresh: router.refresh });
      setBusy(false);
      if (r.ok) onDone?.();
    }}>
      {children}
    </button>
  );
}
