"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { undo } from "@/lib/actions/client";

export function UndoButton({ id }: { id: string }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  return <button className="btn text-xs" disabled={busy} onClick={async () => (setBusy(true), await undo(id, router.refresh), setBusy(false))}>Undo</button>;
}
