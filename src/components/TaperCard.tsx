"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { useMoney } from "@/components/Money";
import { FLOORS, LEVEL_LABEL, LEVELS, nextSetting, ONE_OFF, type Level, type TaperSetting, type TaperView } from "@/lib/taper";
import { createClient, updateMeta } from "@/utils/supabase/client";
import { act } from "@/lib/actions/client";
import type { FundView } from "@/lib/funds";
import { savedSoFar, toPutAside } from "@/lib/saved-so-far";
import { floorLine, heldLine, paceLine, savedLine } from "@/lib/taper-words";
import type { Tone } from "@/lib/tone";

export type TaperCat = { id: string; label: string; essential: boolean };

const SPEED: Record<Level, string> = { off: "No allowance, just the numbers.", gentle: "5% less each month.", steady: "10% less each month.", hard: "20% less each month." };

// The spending taper on Budgets: a monthly allowance for optional spending that comes down a little each month at the
// speed you pick, never below the floor. Repeat charges sit apart (cancel them; willpower doesn't lower them), and each
// category says whether it counts. A store can be marked either way with a rule, which wins over its category.
// funds: your named funds, so "saved so far" can go toward one. moved: what already went into funds from this month's.
export function TaperCard({ view, setting, cats, today, tone, funds = [], moved = 0 }: {
  view: TaperView; setting: TaperSetting | null; cats: TaperCat[]; today: string; tone: Tone; funds?: FundView[]; moved?: number;
}) {
  const { money0 } = useMoney();
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [showCats, setShowCats] = useState(false);
  const open = funds.filter((f) => !f.done);
  const [fundId, setFundId] = useState("");
  const fund = open.find((f) => f.id === fundId) ?? open[0] ?? null;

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

  const saved = savedSoFar({ baseline: view.baseline, spent: view.spent, today, start: view.start, firstDate: view.firstDate });
  const offer = toPutAside(saved, moved);
  async function putAside() {
    if (!fund || offer <= 0) return;
    setBusy(true);
    await act("fund.add_money", { fund: fund.id, amount: offer, month: today.slice(0, 7) }, { refresh: () => router.refresh() });
    setBusy(false);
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
          <p className="text-sm">{paceLine(view, tone, money0)}</p>
          {view.held && <p className="text-sm text-muted">{heldLine(tone)}</p>}
          {view.atFloor && <p className="text-sm text-muted">{floorLine(tone)}</p>}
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

      {saved.state !== "learning" && (
        <div className="space-y-3 border-t border-line pt-4" aria-label="Saved so far">
          <div className="grid grid-cols-2 gap-3">
            {saved.state === "over"
              ? <Stat label="Over your usual pace" value={money0(saved.over)} tone="text-bad" />
              : <Stat label="Saved so far this month" value={money0(saved.saved)} tone={saved.saved > 0 ? "text-good" : undefined} />}
            {/* Over or on pace there's nothing saved to project: "$0" a year read as a forecast. */}
            <Stat label="A year at this pace" value={saved.year != null ? money0(saved.year) : saved.state === "under" ? "Too early" : "None yet"} tone={saved.year == null ? "text-muted" : undefined} />
          </div>
          <p className="text-sm">{savedLine(saved, tone, money0)}</p>
          <p className="text-xs text-muted">
            Against your usual {money0(saved.baseline)} month of optional spending, day by day: {saved.days} of {saved.ofDays} days in, your usual pace is {money0(saved.pace)} and you&apos;ve spent {money0(Math.max(0, saved.spent))}.
            {saved.year == null && saved.state === "under" ? " A year shows after a week." : ""}
          </p>
          {moved > 0 && <p className="text-xs text-muted">You&apos;ve put {money0(moved)} of this month&apos;s savings toward your funds.</p>}
          {offer > 0 && (fund ? (
            <div className="space-y-2">
              <div className="flex flex-wrap items-center gap-2">
                <button type="button" className="btn" disabled={busy} onClick={putAside}>Put {money0(offer)} toward{open.length > 1 ? "" : ` ${fund.name}`}</button>
                {open.length > 1 && (
                  <select className="select w-auto max-w-full min-w-0" aria-label="Fund" disabled={busy} value={fund.id} onChange={(e) => setFundId(e.target.value)}>
                    {open.map((f) => <option key={f.id} value={f.id}>{f.name}</option>)}
                  </select>
                )}
              </div>
              <p className="text-xs text-muted">No real money moves. This only adds it to the fund in Bagman. To keep it apart for real, move it to savings in your bank.</p>
            </div>
          ) : (
            <p className="text-sm text-muted">
              {funds.length ? "Every fund is full." : "Put it toward something:"} <Link href="/funds" className="underline underline-offset-2 hover:text-ink">{funds.length ? "Add another fund" : "make a fund"}</Link>{funds.length ? "." : ", like Car repair."}
            </p>
          ))}
        </div>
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
