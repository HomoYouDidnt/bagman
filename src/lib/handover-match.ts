// One real account brought in two ways (statement files, then SimpleFIN; SimpleFIN, then Plaid) must count once. This
// finds which accounts in a new link are an account the person already has another way. The move itself is the
// database's (migration 0058, src/lib/handover.ts).
// Pure: `node src/lib/handover-match.test.ts` runs it.
import { sameAccount } from "./links.ts";

/** One account as the matcher sees it. institution: the bank's name (null for a hand-added or imported account). */
export type Side = {
  id: string; item_id: string | null; name: string; mask: string | null; type: string; subtype: string | null;
  manual: boolean; included: boolean; institution: string | null;
};
/** from: the account that stops counting. to: the new one that takes over. why: why it isn't automatic (suggestions). */
export type Pair = { from: string; to: string; why?: Why };
// other_bank: same last four and kind, banks' names share no word. kind_differs: an imported account with the same last
// four but another kind. no_last_four: a hand-added or imported account of the same kind, with no last four to go by.
// several: more than one sure match, so none is sure. sure: a sure match the server didn't make (handover.ts).
export type Why = "other_bank" | "kind_differs" | "no_last_four" | "several" | "sure";

// Last four from a name, for accounts the bank sends without a mask (SimpleFIN often does): "Everyday Checking ...1234",
// "Card (1234)", "x1234", "#1234", "ending in 1234". A bare trailing number counts only when it can't be a year, so
// "Holiday savings 2026" has none.
export function maskFromName(name: string | null | undefined) {
  const s = (name ?? "").trim().replace(/[)\]\s]+$/, "");
  const marked = s.match(/(?:\.{2,}|…|[x×*•·#(-]|\bending(?: in)?|\bacct\.?|\baccount)\s*(\d{4})$/i);
  if (marked) return marked[1];
  const bare = s.match(/(?:^|[^\d])(\d{4})$/);
  return bare && !/^(19|20)\d\d$/.test(bare[1]) ? bare[1] : null;
}

// Words that name no bank on their own: "Bank of America" and "Capital One Bank" share "bank" and nothing else.
const COMMON = new Set(["bank", "banks", "the", "and", "credit", "union", "financial", "federal", "savings", "national", "trust", "company",
  "card", "cards", "services", "group", "corp", "inc", "com", "online", "banking", "mobile", "first", "community", "state", "bancorp", "usa", "n.a"]);
const words = (s: string | null) => new Set((s ?? "").toLowerCase().split(/[^a-z0-9.]+/).map((w) => w.replace(/\.+$/, "")).filter((w) => w.length >= 3 && !COMMON.has(w)));
/** Two bank names that share a word of 3+ letters (not "bank" or the like). */
export function sameInstitution(a: string | null, b: string | null) {
  const wa = words(a);
  return [...words(b)].some((w) => wa.has(w));
}

const maskOf = (a: Side) => a.mask || maskFromName(a.name);
const sameKind = (a: Side, b: Side) => a.type === b.type && (!a.subtype || !b.subtype || a.subtype === b.subtype);

/**
 * fresh: the new link's accounts. existing: every other account of the same person. decided: "from>to" pairs the
 * person already undid or said no to, and accounts that already took one over (as "*>to"). Returns the handovers to
 * make now and the ones to ask about.
 *
 * Automatic only when sure: the same last four and kind, and the banks' names share a word (or the old one is a
 * hand-added or imported account, which has no bank name). Each new account takes over from at most one, and each
 * old one hands over to at most one, so two candidates make both a question.
 */
export function matchHandovers(fresh: Side[], existing: Side[], decided: Set<string> = new Set()) {
  const auto: Pair[] = [], suggest: Pair[] = [];
  for (const n of fresh) {
    if (n.manual || !n.included || decided.has(`*>${n.id}`)) continue;
    const mn = maskOf(n);
    for (const e of existing) {
      if (e.id === n.id || !e.included || (!e.manual && e.item_id === n.item_id) || decided.has(`${e.id}>${n.id}`)) continue;
      const me = maskOf(e);
      if (mn && me && sameAccount({ ...n, mask: mn }, { ...e, mask: me })) {
        if (e.manual && !e.institution) auto.push({ from: e.id, to: n.id });
        else if (sameInstitution(n.institution, e.institution)) auto.push({ from: e.id, to: n.id });
        else suggest.push({ from: e.id, to: n.id, why: "other_bank" });
      } else if (mn && me && mn === me && e.manual) {
        // An imported file makes a checking account whatever it holds: a card's statement can match a card by its last four.
        suggest.push({ from: e.id, to: n.id, why: "kind_differs" });
      } else if (e.manual && !me && sameKind(n, e)) {
        suggest.push({ from: e.id, to: n.id, why: "no_last_four" });
      }
    }
  }
  const count = (k: "from" | "to") => auto.reduce((m, p) => m.set(p[k], (m.get(p[k]) ?? 0) + 1), new Map<string, number>());
  const [byFrom, byTo] = [count("from"), count("to")];
  const sure = auto.filter((p) => byFrom.get(p.from) === 1 && byTo.get(p.to) === 1);
  const unsure = auto.filter((p) => !sure.includes(p)).map((p) => ({ ...p, why: "several" as const }));
  // A new account that takes over now has nothing left to ask about.
  const taken = new Set(sure.map((p) => p.to));
  return { auto: sure, suggest: [...unsure, ...suggest].filter((p) => !taken.has(p.to) && !sure.some((s) => s.from === p.from)) };
}
