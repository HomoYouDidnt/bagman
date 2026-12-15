// Runs Bagman's own recurring finder over a user's transactions (every account: Plaid, feeds, imported statements,
// hand-added) and saves what it finds next to Plaid's streams. Plaid's own stream wins for the same merchant.
// Also moves a stream's next date forward once it has passed, so bills don't drop off "Coming up".
import { allRows } from "@/lib/data";
import { cleanName, findRecurring, isStale, nextAfter, type Found } from "@/lib/recurring-find";
import { FREQS } from "@/lib/freq";
import { createAdminClient } from "@/utils/supabase/admin";

const OURS = "bagman:";
const known = (f: string): f is Found["frequency"] => (FREQS as readonly string[]).includes(f);

type Txn = { name: string; merchant_name: string | null; amount: number; date: string; account_id: string; category: { key: string; id: string } | null; account: { type: string | null } | null };
type Stream = { id: string; plaid_stream_id: string; merchant_name: string; is_income: boolean; frequency: string; last_date: string | null; next_date: string | null; status: string | null };

// today: the user's own date (todayIn), never UTC's: in the evening UTC is already tomorrow, and a bill due today
// would be rolled past and vanish from Coming up.
export async function saveFoundRecurring(userId: string, today: string) {
  const db = createAdminClient();
  const since = new Date(Date.parse(today) - 400 * 864e5).toISOString().slice(0, 10);
  const [txns, { data: streams }, { data: cats }] = await Promise.all([
    allRows<Txn>((f, t) => db.from("transactions").select("name, merchant_name, amount, date, account_id, category:categories(key, id), account:accounts(type)")
      .eq("user_id", userId).eq("tracked", true).eq("ignored", false).gte("date", since).order("id").range(f, t)),
    // every account: the copies already saved, to update them
    db.from("recurring").select("id, plaid_stream_id, merchant_name, is_income, frequency, last_date, next_date, status").eq("user_id", userId),
    db.from("categories").select("id, key").is("user_id", null),
  ]);
  // A loan's own rows (its payment split) and payments landing on a card aren't bills or income: the paying account has them.
  const own = txns.filter((t) => t.account?.type !== "loan" && !(t.account?.type === "credit" && t.amount < 0));
  const all = (streams ?? []) as Stream[];
  const bank = all.filter((s) => !s.plaid_stream_id.startsWith(OURS));
  const ours = new Map(all.filter((s) => s.plaid_stream_id.startsWith(OURS)).map((s) => [s.plaid_stream_id, s]));
  const keyOf = (income: boolean, name: string) => `${income ? "in" : "out"}:${cleanName(name)}`;
  const covered = new Set(bank.filter((s) => s.status !== "TOMBSTONED" && !isStale(s.last_date, s.frequency, today)).map((s) => keyOf(s.is_income, s.merchant_name)));

  // A bank stream that stopped (an old copy left behind when the amount drifted) is retired, not rolled forward.
  // Each sync writes the bank's status back, so this runs after every sync; a stream that starts again isn't stale.
  const stopped = bank.filter((s) => s.status !== "TOMBSTONED" && isStale(s.last_date, s.frequency, today));
  if (stopped.length) await db.from("recurring").update({ status: "TOMBSTONED" }).in("id", stopped.map((s) => s.id));
  // Plaid's predicted date can be in the past until the next charge posts: roll it forward on its own rhythm.
  for (const s of bank) {
    if (s.next_date && s.next_date < today && known(s.frequency) && s.status !== "TOMBSTONED" && !stopped.includes(s))
      await db.from("recurring").update({ next_date: nextAfter(s.next_date, s.frequency, today, s.last_date) }).eq("id", s.id);
  }

  const lastAccount = new Map<string, string>();
  for (const t of [...own].sort((a, b) => a.date.localeCompare(b.date))) lastAccount.set(keyOf(t.amount < 0, t.merchant_name || t.name), t.account_id);
  const catId = new Map((cats ?? []).map((c) => [c.key as string, c.id as string]));
  const found = findRecurring(own.map((t) => ({ name: t.merchant_name || t.name, date: t.date, amount: Number(t.amount), category: t.category?.key ?? null })), today)
    .filter((f) => !covered.has(f.key));

  const seen = new Set<string>();
  for (const f of found) {
    const id = `${OURS}${userId}:${f.key}`;
    seen.add(id);
    // The category is the one most of its charges are filed under, so it follows your edits to those charges.
    const fields = { merchant_name: f.merchant, frequency: f.frequency, average_amount: f.average, last_amount: f.last_amount, last_date: f.last_date,
      next_date: f.next_date, is_income: f.is_income, status: f.status, account_id: lastAccount.get(f.key) ?? null, category_id: f.category ? catId.get(f.category) ?? null : null };
    // Existing: a stream you hid (active) or reviewed on the calendar stays as you left it.
    if (ours.has(id)) await db.from("recurring").update(fields).eq("id", ours.get(id)!.id);
    else await db.from("recurring").insert({ user_id: userId, plaid_stream_id: id, ...fields });
  }
  // Found before, not now (the charges stopped, or were deleted): ended, not deleted, so your choices on it stay.
  const gone = [...ours.keys()].filter((id) => !seen.has(id));
  if (gone.length) await db.from("recurring").update({ status: "TOMBSTONED" }).in("plaid_stream_id", gone);
  return { found: found.length };
}
