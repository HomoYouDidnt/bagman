"use client";

import { Eye, EyeOff } from "lucide-react";
import { useRouter } from "next/navigation";

// Hide amounts: every money figure shows as "$•••", for a call or a shared screen. Kept in a cookie on this computer
// (hide_amounts, read by lib/data.ts), so it lasts until it's switched off. Downloads like the CSV keep real numbers.
export function HideAmounts({ hidden, label = false }: { hidden: boolean; label?: boolean }) {
  const router = useRouter();
  const flip = () => {
    document.cookie = `hide_amounts=${hidden ? "0" : "1"}; path=/; max-age=31536000; samesite=lax`;
    router.refresh();
  };
  const Icon = hidden ? EyeOff : Eye;
  const text = hidden ? "Show amounts" : "Hide amounts";
  return label ? (
    <button type="button" onClick={flip} className="btn inline-flex items-center gap-2"><Icon size={16} />{text}</button>
  ) : (
    <button type="button" onClick={flip} aria-label={text} title={text} aria-pressed={hidden} className="text-muted hover:text-ink"><Icon size={18} strokeWidth={1.6} /></button>
  );
}
