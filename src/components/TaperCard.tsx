"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { useMoney } from "@/components/Money";
import { FLOORS, LEVEL_LABEL, LEVELS, nextSetting, ONE_OFF, type Level, type TaperSetting, type TaperView } from "@/lib/taper";
import { createClient, updateMeta } from "@/utils/supabase/client";

export type TaperCat = { id: string; label: string; essential: boolean };

const SPEED: Record<Level, string> = { off: "No allowance, just the numbers.", gentle: "5% less each month.", steady: "10% less each month.", hard: "20% less each month." };

// The spending taper on Budgets: a monthly allowance for optional spending that comes down a little each month at the
// speed you pick, never below the floor. Repeat charges sit apart (cancel them; willpower doesn't lower them), and each
// category says whether it counts. A store can be marked either way with a rule, which wins over its category.
export function TaperCard({ view, setting, cats, today }: { view: TaperView; setting: TaperSetting | null; cats: TaperCat[]; today: string }) {
  const { money0 } = useMoney();
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [showCats, setShowCats] = useState(false);

  async function save(change: Partial<TaperSetting>) {
    setBusy(true);
    setErr("");
    const sb = createClient();
    const { data } = await sb.auth.getUser();
    const cur = (data.user?.user_metadata?.taper ?? setting) as TaperSetting | null;
    const { error } = await updateMeta(sb, { data: { taper: nextSetting(cur, change, today) } });
    setBusy(false);
    if (error) return setErr("Couldn't save that. Try again.");
    router.refresh();
  }

  const on = view.allowance != null;
  return (
    <section className="card p-6 space-y-5" aria-label="Spending taper">
      <div className="space-y-1">
        <div className="card-title">Spending taper</div>
        <p className="text-sm text-muted">
          A monthly allowance for optional spending that comes down a little each month. Affirm buys count on the day you buy.
          Tag a one-off, like a car repair, <span className="text-ink">{ONE_OFF}</span> to leave it out.
        </p>
      </div>

      <div role="radiogroup" aria-label="Speed" className="grid grid-cols-4 gap-2">
        {LEVELS.map((l) => (
          <button key={l} type="button" role="radio" aria-checked={view.level === l} disabled={busy} onClick={() => view.level !== l && save({ level: l })}
            className={`rounded-xl border px-2 py-2 text-sm ${view.level === l ? "border-ink font-medium" : "border-line text-muted hover:text-ink"}`}>{LEVEL_LABEL[l]}</button>
        ))}
      </div>
      <p className="text-xs text-muted -mt-3">{SPEED[view.level]}{view.level !== "off" && " Changing the speed starts again from today."}</p>

      {view.baseline == null ? (
        <p className="text-sm text-muted">Bagman needs 4 weeks of spending to learn your usual month first.</p>
      ) : on ? (
        <div className="space-y-3">
          <div className="grid grid-cols-3 gap-3">
            <Stat label="Allowance" value={money0(view.allowance)} />
            <Stat label="Spent" value={money0(view.spent)} tone={view.pace === "over" ? "text-bad" : undefined} />
            <Stat label={view.left! < 0 ? "Over by" : "Left"} value={money0(Math.abs(view.left!))} tone={view.left! < 0 ? "text-bad" : "text-good"} />
          </div>
          <p className="text-sm">
            {view.pace === "over" ? "Over this month's allowance."
              : <>About <span className="font-medium tabular">{money0(view.perWeek)}</span> a week keeps you inside it for the {view.daysLeft} days left{view.pace === "ahead" ? ", a little ahead of pace so far" : ""}.</>}
          </p>
          {view.held && <p className="text-sm text-muted">Last month went well over, so this month keeps last month&apos;s allowance instead of cutting again.</p>}
          {view.atFloor && <p className="text-sm text-muted">At the floor: the allowance stops coming down here.</p>}
          {(view.thisMonth.affirm > 0 || view.thisMonth.cashAdvance > 0) && (
            <p className="text-sm text-muted">
              Counted this month: {[view.thisMonth.affirm > 0 && `${money0(view.thisMonth.affirm)} in Affirm buys`, view.thisMonth.cashAdvance > 0 && `${money0(view.thisMonth.cashAdvance)} in cash advances`].filter(Boolean).join(" and ")}.
            </p>
          )}
        </div>
      ) : (
        <p className="text-sm">
          Your usual month of optional spending is about <span className="font-medium tabular">{money0(view.baseline)}</span>. Pick a speed to start an allowance from it.
        </p>
      )}

      {view.level !== "off" && (
        <label className="flex items-center justify-between gap-3 text-sm">
          <span className="text-muted">Never below</span>
          <select className="select w-auto" disabled={busy} value={view.floorShare} onChange={(e) => save({ floor: Number(e.target.value) })}>
            {FLOORS.map((f) => <option key={f} value={f}>{Math.round(f * 100)}% of your usual month{view.baseline != null ? ` (${money0(view.baseline * f)})` : ""}</option>)}
          </select>
        </label>
      )}

      {view.fixed.items.length > 0 && (
        <div className="space-y-2 border-t border-line pt-4">
          <div className="flex items-baseline justify-between gap-3">
            <span className="text-sm font-medium">Repeat charges, {money0(view.fixed.total)} a month</span>
            <Link href="/recurring" className="text-sm text-muted underline underline-offset-2 hover:text-ink">Review</Link>
          </div>
          <p className="text-xs text-muted">Kept out of the allowance. Cancelling one lowers your spending more than any speed.</p>
          <ul className="text-sm space-y-1">
            {view.fixed.items.slice(0, 5).map((i) => <li key={i.name} className="flex justify-between gap-3"><span className="truncate">{i.name}</span><span className="tabular text-muted">{money0(i.monthly)}</span></li>)}
          </ul>
        </div>
      )}

      <div className="border-t border-line pt-4 space-y-3">
        <button type="button" className="text-sm text-muted underline underline-offset-2 hover:text-ink" onClick={() => setShowCats(!showCats)} aria-expanded={showCats}>
          {showCats ? "Hide" : "Choose"} which categories are essential
        </button>
        {showCats && (
          <>
            <p className="text-xs text-muted">Essential spending is left out of the allowance. To mark one store, like a power bill filed under Entertainment, add a rule on Transactions.</p>
            <ul className="space-y-1.5">
              {cats.map((c) => (
                <li key={c.id} className="flex items-center justify-between gap-3 text-sm">
                  <span className="truncate">{c.label}</span>
                  <button type="button" disabled={busy} aria-pressed={c.essential} onClick={() => save({ essential: { [c.id]: !c.essential } })}
                    className={`rounded-full border px-3 py-0.5 text-xs ${c.essential ? "border-ink font-medium" : "border-line text-muted"}`}>{c.essential ? "Essential" : "Optional"}</button>
                </li>
              ))}
            </ul>
          </>
        )}
      </div>
      {err && <p className="text-sm text-bad">{err}</p>}
    </section>
  );
}

function Stat({ label, value, tone }: { label: string; value: string; tone?: string }) {
  return (
    <div className="rounded-2xl bg-canvas p-3">
      <div className="text-xs text-muted">{label}</div>
      <div className={`text-lg font-semibold tabular ${tone ?? ""}`}>{value}</div>
    </div>
  );
}
