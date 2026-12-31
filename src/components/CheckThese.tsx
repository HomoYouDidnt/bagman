"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { toast } from "@/components/Toast";
import { useMoney } from "@/components/Money";
import { hiddenLine, isEmpty, WHY, type Charge, type CheckLists, type CopyPair } from "@/lib/check-these";
import type { HandoverSide, HandoverSuggestion } from "@/lib/handover";
import { createClient } from "@/utils/supabase/client";

// Things Bagman isn't sure about, on the Accounts page (check-these.ts says what goes in). Every answer runs as you:
//   Same account       hand_over(new, old): the new account takes over, the old one's history moves onto it (Undo)
//   Different accounts decline_handover(new, old): never asked again
//   Same charge        answer_copy(pair, true): the copy is hidden (Undo shows it again)
//   Both are real      answer_copy(pair, false): both count, never asked again
//   Not a copy         answer_copy(pair, false) on a charge Bagman hid itself: it counts again (Undo hides it again)
// Migrations 0058 and 0059 check that every pair is yours.

type Err = { message?: string; code?: string } | null;
// The database's own refusals are written for people ("Those accounts aren't yours."); anything else gets plain words.
const said = (e: Err) => (e?.message && (e.code === "P0001" || e.code === "42501") ? e.message : "Couldn't save that. Try again.");

const acctLabel = (s: HandoverSide) => `${s.name}${s.last4 ? ` ··${s.last4}` : ""}`;
const acctFrom = (s: HandoverSide) => s.institution ?? (s.manual ? "Added by you" : "Bank");

export function CheckThese({ lists }: { lists: CheckLists }) {
  const router = useRouter();
  const { signed, dateLabel } = useMoney();
  const [busy, setBusy] = useState<string | null>(null);
  const [gone, setGone] = useState<Set<string>>(new Set());
  const [open, setOpen] = useState(false);
  const db = () => createClient();
  const key = (s: HandoverSuggestion) => `${s.from.id}>${s.to.id}`;
  const left: CheckLists = {
    handovers: lists.handovers.filter((s) => !gone.has(key(s))),
    review: lists.review.filter((p) => !gone.has(p.id)),
    hidden: lists.hidden.filter((p) => !gone.has(p.id)),
  };
  if (isEmpty(left)) return null;
  const asks = left.handovers.length + left.review.length;

  async function run(id: string, call: () => PromiseLike<{ data: unknown; error: Err }>, done: (data: unknown) => void) {
    setBusy(id);
    const { data, error } = await call();
    setBusy(null);
    if (error) return toast(said(error));
    setGone((g) => new Set([...g, id]));
    done(data);
    router.refresh();
  }
  const undoWith = (call: () => PromiseLike<{ error: Err }>) => async () => {
    const { error } = await call();
    toast(error ? said(error) : "Put back.");
    if (!error) router.refresh();
  };

  const same = (s: HandoverSuggestion) => run(key(s), () => db().rpc("hand_over", { new_acct: s.to.id, old_acct: s.from.id }), (h) =>
    toast(`${s.to.name} now carries the history. ${s.from.name} is switched off.`,
      typeof h === "string" ? undoWith(() => db().rpc("undo_handover", { handover: h })) : undefined));
  const different = (s: HandoverSuggestion) => run(key(s), () => db().rpc("decline_handover", { new_acct: s.to.id, old_acct: s.from.id }), () =>
    toast("Kept as two accounts."));
  const answer = (p: CopyPair, isSame: boolean) => run(p.id, () => db().rpc("answer_copy", { pair: p.id, same: isSame }), () => {
    if (p.how === "review" && isSame) toast("Hidden as a copy. It no longer counts.", undoWith(() => db().rpc("answer_copy", { pair: p.id, same: false })));
    else if (p.how === "review") toast("Both count.");
    else toast("It counts again.", undoWith(() => db().rpc("answer_copy", { pair: p.id, same: true })));
  });

  const line = (c: Charge) => (
    <div className="flex flex-wrap items-baseline gap-x-3 text-sm">
      <span className="text-muted tabular w-24 shrink-0">{dateLabel(c.date, { month: "short", day: "numeric", year: "numeric" })}</span>
      <span className={`tabular font-medium w-24 shrink-0 ${c.amount < 0 ? "text-good" : ""}`}>{signed(c.amount, c.currency)}</span>
      <span className="flex-1 min-w-0 truncate">{c.name}</span>
      <span className="text-xs text-muted">{c.way}{c.pending ? " · pending" : ""}</span>
    </div>
  );
  const acct = (label: string, s: HandoverSide) => (
    <div className="text-sm">
      <span className="text-muted">{label} </span>
      {acctLabel(s)} <span className="text-xs text-muted">{acctFrom(s)}</span>
    </div>
  );

  return (
    <section id="check" className="card overflow-hidden scroll-mt-6" aria-label="Check these">
      <div className="px-6 py-4 border-b border-line">
        <h3 className="font-medium">Check these</h3>
        {asks > 0 && <p className="text-sm text-muted">Bagman isn&apos;t sure about {asks === 1 ? "this one" : "these"}. Nothing changes until you answer.</p>}
      </div>

      {left.handovers.map((s) => (
        <div key={key(s)} className="flex flex-wrap items-center gap-3 px-6 py-4 border-b border-line last:border-0">
          <div className="flex-1 min-w-0 space-y-1">
            <div className="font-medium text-sm">Is this the same account?</div>
            {acct("New:", s.to)}
            {acct("You already had:", s.from)}
            <div className="text-xs text-muted">{WHY[s.why]} If it&apos;s the same, the new one takes over and the older one&apos;s history moves onto it, so nothing counts twice.</div>
          </div>
          <div className="flex gap-2">
            <button className="btn text-xs" disabled={!!busy} onClick={() => same(s)}>{busy === key(s) ? "Saving…" : "Same account"}</button>
            <button className="btn text-xs" disabled={!!busy} onClick={() => different(s)}>Different accounts</button>
          </div>
        </div>
      ))}

      {left.review.map((p) => (
        <div key={p.id} className="flex flex-wrap items-center gap-3 px-6 py-4 border-b border-line last:border-0">
          <div className="flex-1 min-w-0 space-y-1">
            <div className="font-medium text-sm">Is this one charge?</div>
            {line(p.of)}
            {line(p.copy)}
            <div className="text-xs text-muted">The amounts or dates differ a little. Both count until you answer.</div>
          </div>
          <div className="flex gap-2">
            <button className="btn text-xs" disabled={!!busy} onClick={() => answer(p, true)}>{busy === p.id ? "Saving…" : "Same charge"}</button>
            <button className="btn text-xs" disabled={!!busy} onClick={() => answer(p, false)}>Both are real</button>
          </div>
        </div>
      ))}

      {left.hidden.length > 0 && (
        <div className="px-6 py-4 space-y-3">
          <div className="flex flex-wrap items-center gap-3">
            <p className="flex-1 min-w-0 text-sm">{hiddenLine(left.hidden.length)} They don&apos;t count in your totals.</p>
            <button className="btn text-xs" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? "Hide" : "Show"}</button>
          </div>
          {open && (
            <ul className="divide-y divide-line border border-line rounded-xl">
              {left.hidden.map((p) => (
                <li key={p.id} className="flex flex-wrap items-center gap-3 px-3 py-2">
                  <div className="flex-1 min-w-0 space-y-1">
                    {line(p.copy)}
                    <div className="text-xs text-muted">
                      {p.how === "pending" ? "A pending copy of " : "A copy of "}
                      {p.of.name}, {signed(p.of.amount, p.of.currency)} on {dateLabel(p.of.date, { month: "short", day: "numeric" })} ({p.of.way}). Bagman keeps that one.
                    </div>
                  </div>
                  <button className="btn text-xs" disabled={!!busy} onClick={() => answer(p, false)}>{busy === p.id ? "Saving…" : "Not a copy"}</button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </section>
  );
}
