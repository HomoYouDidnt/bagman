"use client";

import { useRouter } from "next/navigation";
import { SIMPLE_COOKIE } from "@/lib/simple-mode";

// Shows or hides Optimize, Bonuses and Cards in the menus. Saved on this computer only, like the theme.
export function SimpleSwitch({ simple }: { simple: boolean }) {
  const router = useRouter();
  function set(on: boolean) {
    document.cookie = `${SIMPLE_COOKIE}=${on ? 1 : 0}; path=/; max-age=31536000; samesite=lax`;
    router.refresh();
  }
  return (
    <label className="flex items-start gap-3 cursor-pointer">
      <input type="checkbox" className="mt-1" checked={!simple} onChange={(e) => set(!e.target.checked)} />
      <span>
        <span className="block font-medium">Show card offers and Optimize</span>
        <span className="block text-sm text-muted">Adds Optimize, Bonuses and Cards: credit card sign-up offers and ways to move money for more interest. Off keeps the menus simple.</span>
      </span>
    </label>
  );
}
