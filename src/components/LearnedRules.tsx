"use client";

import { useEffect, useState } from "react";
import { RuleOffer } from "@/components/RuleOffer";
import { plural } from "@/lib/format";

type Offer = { match: string; direction: "in" | "out" | null; category: string; times: number; others: number };
const KEY = "bagman.learned.notnow";

// Rules Bagman learned from the user's own corrections (learnRules in lib/rules.ts). Each waits for Apply; "Not now"
// hides that one on this computer. Nothing saves on its own.
export function LearnedRules({ offers }: { offers: Offer[] }) {
  const [hidden, setHidden] = useState<string[] | null>(null);
  useEffect(() => {
    try { setHidden(JSON.parse(localStorage.getItem(KEY) ?? "[]")); } catch { setHidden([]); }
  }, []);
  if (!hidden) return null;
  const id = (o: Offer) => `${o.match.toLowerCase()}|${o.direction ?? ""}|${o.category}`;
  const shown = offers.filter((o) => !hidden.includes(id(o)));
  if (!shown.length) return null;
  const notNow = (o: Offer) => {
    const next = [...hidden, id(o)].slice(-200);
    localStorage.setItem(KEY, JSON.stringify(next));
    setHidden(next);
  };
  return (
    <div className="card p-4 space-y-3">
      <div className="text-sm font-medium">Want Bagman to file these for you?</div>
      {shown.map((o) => (
        <div key={id(o)} className="space-y-2">
          <div className="flex items-start justify-between gap-3 text-sm">
            <p className="text-muted">
              You moved {o.match} to {o.category} {plural(o.times, "time")}.{o.others ? ` ${plural(o.others, "other charge")} from it ${o.others === 1 ? "is" : "are"} still filed elsewhere.` : ""}
            </p>
            <button type="button" onClick={() => notNow(o)} className="text-xs text-muted hover:text-ink whitespace-nowrap">Not now</button>
          </div>
          <RuleOffer proposed={[{ match: o.match, direction: o.direction, category: o.category }]} />
        </div>
      ))}
    </div>
  );
}
