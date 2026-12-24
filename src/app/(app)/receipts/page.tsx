import { Receipts, type ChargeView, type ReceiptView } from "@/components/Receipts";
import { readerOn } from "@/lib/affirm-sync";
import { allRows, getUser, today } from "@/lib/data";
import { displayName, ymd } from "@/lib/format";
import { finderState, matchReceipts } from "@/lib/receipt-sync";
import { fit } from "@/lib/receipts";

// Receipts from your email and the ones you add, each with the charge it paid for, and the tax export.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CHARGE = "id, date, amount, name, merchant_name, custom_name, account:accounts(name, custom_name, mask)";
type ChargeRow = { id: string; date: string; amount: number; name: string; merchant_name: string | null; custom_name: string | null; account: { name: string; custom_name: string | null; mask: string | null } | null };
const view = (c: ChargeRow): ChargeView => ({ id: c.id, date: c.date, amount: Number(c.amount), name: displayName(c), account: c.account ? `${c.account.custom_name || c.account.name}${c.account.mask ? ` ··${c.account.mask}` : ""}` : null });

export default async function ReceiptsPage({ searchParams }: { searchParams: Promise<{ txn?: string }> }) {
  const sp = await searchParams;
  const { supabase, user } = await getUser();
  const now = ymd(await today());
  await matchReceipts(user!.id).catch(() => 0); // a charge that came in since the receipt did
  const [{ data, error }, finder, picked] = await Promise.all([
    supabase.from("receipts").select(`id, source, merchant, amount, charged, receipt_date, order_ref, files, matched, tax, note, hidden, created_at, transaction:transactions(${CHARGE})`)
      .eq("hidden", false).order("receipt_date", { ascending: false, nullsFirst: true }).order("created_at", { ascending: false }).limit(1000),
    readerOn() ? finderState(user!.id) : Promise.resolve(null),
    // every account: a receipt can match any charge you can see
    UUID.test(sp.txn ?? "") ? supabase.from("transactions").select(CHARGE).eq("id", sp.txn!).maybeSingle() : Promise.resolve({ data: null }),
  ]);
  if (error) throw new Error(error.message);
  const rows = (data ?? []) as unknown as (Omit<ReceiptView, "charge" | "options"> & { transaction: ChargeRow | null })[];

  // For receipts without a charge: the ones that fit (same amount, a few days around), or else nearby charges of a
  // similar size to pick from (a tip, one order charged in parts).
  const open = rows.filter((r) => !r.transaction && r.receipt_date);
  let nearby: ChargeRow[] = [];
  if (open.length) {
    const days = open.map((r) => r.receipt_date!).sort();
    const lo = ymd(new Date(Date.parse(days[0]) - 7 * 864e5)), hi = ymd(new Date(Date.parse(days[days.length - 1]) + 10 * 864e5));
    // every account: a receipt can match any charge you can see
    const c = await allRows<ChargeRow>((a, b) => supabase.from("transactions").select(CHARGE).gt("amount", 0).gte("date", lo).lte("date", hi).order("date").order("id").range(a, b));
    nearby = c.map((x) => ({ ...x, amount: Number(x.amount) }));
  }
  const receipts: ReceiptView[] = rows.map(({ transaction, ...r }) => {
    const amount = r.amount == null ? null : Number(r.amount);
    let options: ChargeView[] = [];
    if (!transaction && r.receipt_date) {
      const exact = nearby.filter((c) => fit({ id: r.id, amount, charged: r.charged == null ? null : Number(r.charged), receipt_date: r.receipt_date, merchant: r.merchant }, c) != null);
      const close = nearby.filter((c) => Math.abs(Date.parse(c.date) - Date.parse(r.receipt_date!)) <= 7 * 864e5 && (amount == null || Math.abs(c.amount - amount) <= Math.max(5, amount * 0.3)));
      options = (exact.length ? exact : close).slice(0, 6).map(view);
    }
    return { ...r, amount, charged: r.charged == null ? null : Number(r.charged), charge: transaction ? view({ ...transaction, amount: Number(transaction.amount) }) : null, options };
  });
  return (
    <Receipts
      receipts={receipts}
      today={now}
      picked={picked.data ? view({ ...(picked.data as unknown as ChargeRow), amount: Number((picked.data as unknown as ChargeRow).amount) }) : null}
      finder={readerOn() ? { connected: !!finder?.email, on: !!finder?.receipts_on, lastRead: finder?.receipts_sync_at ?? null, error: finder?.receipts_error ?? null, result: finder?.receipts_result ?? null } : null}
    />
  );
}
