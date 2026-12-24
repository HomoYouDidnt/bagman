import { billOnCards, CARDS, catOf, fitsCredit, ownedCards, type Card } from "@/lib/cards";
import { countryOf } from "@/lib/countries";
import { creditOf } from "@/lib/credit";
import { getUser, today as userToday } from "@/lib/data";
import { fmtFor, fmtWith, ymd } from "@/lib/format";
import { isStale } from "@/lib/recurring-find";
import { streamKind } from "@/lib/subscriptions";
import { PER_YEAR } from "@/lib/freq";

// Payments that can't go on a card: loans, card payments, transfers. Rent usually costs a card fee, so it's left alone.
// Interest and fees are charged by the account itself: there is nothing to move to a card.
const NOT_ON_A_CARD = new Set(["LOAN_PAYMENTS", "CREDIT_CARD_PAYMENT", "TRANSFER_IN", "TRANSFER_OUT", "BANK_FEES"]);
const RENT = /\b(rent|apartment|apartments|property|landlord|leasing)\b/i;
// Bank feeds leave an empty "()" on some names ("Instacart ()").
export const billName = (name: string) => name.replace(/\s*\(\s*\)\s*$/, "");

type Row = {
  id: string; merchant_name: string; logo_url: string | null; frequency: string; average_amount: number; last_date: string | null; vouched?: boolean; next_date: string | null;
  category: { key: string } | null; account: { name: string; custom_name: string | null; official_name: string | null; mask: string | null; type: string } | null;
};

// Every subscription and bill that repeats, which account pays it, and what moving it to a card would earn.
// Cards only where the card catalogue applies (US); elsewhere the list on its own. For the Recurring page.
export async function loadBills() {
  const { supabase, user } = await getUser();
  const profile = (user?.user_metadata?.profile ?? {}) as Record<string, unknown>;
  const country = countryOf(profile.country as string | undefined);
  const money = fmtWith(fmtFor(profile)).money0;
  const [{ data: rec }, { data: credit }] = await Promise.all([
    supabase.from("recurring")
      .select("id, merchant_name, logo_url, frequency:home_frequency, average_amount:home_average, last_date, vouched:home_vouched, next_date:home_next, category:home_category(key), account:accounts(name, custom_name, official_name, mask, type)")
      .eq("user_id", user!.id).eq("home_active", true).eq("is_income", false),
    supabase.from("accounts").select("name, official_name").eq("user_id", user!.id).eq("type", "credit").eq("included", true), // a switched-off card isn't one you hold
  ]);
  // Only what's still being charged, and only things bought (a subscription or a bill), never interest on the card itself.
  // The user's own today (their time zone), not UTC's: in the evening UTC is already tomorrow.
  const today = ymd(await userToday());
  const rows = ((rec ?? []) as unknown as Row[]).filter((r) => !NOT_ON_A_CARD.has(r.category?.key ?? "") && !isStale(r.last_date, r.frequency, today, r.vouched)
    && ["subscription", "bill"].includes(streamKind({ ...r, category: r.category ?? null })));
  if (!rows.length) return { items: [], money, country };

  const catalogue = country.cards ? CARDS : [];
  const owned = ownedCards(credit ?? [], catalogue);
  const band = creditOf(profile)?.band;
  // Cards to suggest: not one they hold, inside their credit range, no yearly fee (a fee isn't worth it for one bill).
  const others = catalogue.filter((c) => !owned.includes(c) && fitsCredit(c, band && band !== "unsure" ? band : null) !== false && !(c.fee ?? 0) && !(c.feeYear1 ?? 0));

  const items = rows.map((r) => {
    const yearly = Number(r.average_amount) * (PER_YEAR[r.frequency] ?? 12);
    const payingCard: Card | null = r.account?.type === "credit" ? ownedCards([r.account], catalogue)[0] ?? null : null;
    const rent = RENT.test(r.merchant_name);
    // On a card that isn't in the catalogue: its rewards are unknown, so no suggestion would be honest.
    const unknownCard = r.account?.type === "credit" && !payingCard;
    const o = catalogue.length && !rent && !unknownCard ? billOnCards({ yearly, cat: catOf(r.category?.key), payingCard }, owned, others) : null;
    const gainMine = o?.mine ? o.mine.earn - o.now : 0;
    const gainOther = o?.other ? o.other.earn - o.now : 0;
    return { r, yearly, rent, unknownCard, o, gainMine, gainOther };
  }).sort((a, b) => b.yearly - a.yearly);

  return { items, money, country };
}

export const CARD_NOTE = "Earnings use each card's rate for that kind of bill, with 1 point valued at 1 cent. Some billers charge a card fee, so check first. Pay the card in full every month, or the interest wipes out the points.";

type Item = Awaited<ReturnType<typeof loadBills>>["items"][number];

// The one line of card advice for a bill on the Recurring page, or nothing to say.
export function BillAdvice({ item: { r, rent, unknownCard, o, gainMine, gainOther }, money }: { item: Item; money: (n: number) => string }) {
  if (/\bbilt\b/i.test(r.merchant_name)) return <p className="text-sm text-muted">Paid through Bilt. Your Bilt account shows what it earns.</p>;
  if (unknownCard) return <p className="text-sm text-muted">Already on a card. Bagman doesn&apos;t know that card&apos;s rewards.</p>;
  if (rent) return <p className="text-sm text-muted">Rent on a card usually costs a fee bigger than the points, so it stays as it is.</p>;
  if (o && gainMine >= 1) return <p className="text-sm">Pay it with your {o.mine!.card.name}: about <span className="font-medium">{money(gainMine)} a year</span> back{o.now ? `, ${money(gainMine)} more than now` : ""}.</p>;
  if (o && o.now > 0) return <p className="text-sm text-muted">Already earning about {money(o.now)} a year on your {o.mine?.card.name ?? "card"}.</p>;
  if (o?.other && gainOther >= 5) return <p className="text-sm text-muted">A {o.other.card.issuer} {o.other.card.name} would earn about {money(gainOther)} a year on it.</p>;
  return null;
}
