"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { act } from "@/lib/actions/client";

// Optimistic: the label flips at once, a refused change puts it back. Goes through Bagman's actions (recurring.show),
// the same one Ask Bagman offers, so it's logged and can be undone.
export function RecurringToggle({ id, active }: { id: string; active: boolean }) {
  const router = useRouter();
  const [on, setOn] = useState(active);
  return (
    <button
      className="btn text-xs"
      onClick={async () => {
        const next = !on;
        setOn(next);
        const r = await act("recurring.show", { stream: id, shown: next }, { refresh: router.refresh });
        if (!r.ok) setOn(!next);
      }}
    >
      {on ? "Hide" : "Show"}
    </button>
  );
}
