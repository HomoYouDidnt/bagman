import { NextResponse } from "next/server";
import { allRows, getUser, today } from "@/lib/data";
import { homeCurrency, ymd } from "@/lib/format";
import { toCsv, TXN_HEAD, txnRow, type ExportTxn } from "@/lib/csv";

// Transactions as a CSV download: your own, with the same filters as the Transactions page (search, category, account,
// tag, dates). Read under row security with your own sign-in; nothing leaves this computer but the file you save.
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SELECT = "date, amount, currency, name, merchant_name, custom_name, pending, note, tags, category:categories(label), account:accounts(name, custom_name, mask, included), splits:transaction_splits(amount, category:categories(label))";
const STEP = 1000, MAX = 50000;

export async function GET(req: Request) {
  const { supabase, user } = await getUser();
  if (!user) return NextResponse.json({ error: "Not signed in" }, { status: 401 });
  const sp = Object.fromEntries(new URL(req.url).searchParams);
  const q = sp.q?.replace(/[%,()"\\]/g, " ").trim() || undefined;
  const category = UUID.test(sp.category ?? "") ? sp.category : undefined;
  const account = UUID.test(sp.account ?? "") ? sp.account : undefined;
  const tag = sp.tag && sp.tag.length <= 100 && !/[,{}"\\]/.test(sp.tag) ? sp.tag : undefined;
  const range = /^\d{1,5}$/.test(sp.range ?? "") && Number(sp.range) > 0 ? Number(sp.range) : undefined;
  const from = DAY.test(sp.from ?? "") ? sp.from : undefined;
  const to = DAY.test(sp.to ?? "") ? sp.to : undefined;
  const now = await today();
  const since = from ?? (range && !to ? ymd(new Date(now.getTime() - range * 864e5)) : undefined);

  let ids: string[] = [];
  if (category) {
    const parts = await allRows<{ transaction_id: string }>((a, b) => supabase.from("transaction_splits").select("transaction_id").eq("category_id", category).order("id").range(a, b));
    ids = [...new Set(parts.map((p) => p.transaction_id as string))].filter((id) => UUID.test(id)).slice(0, 500);
  }
  const rows: ExportTxn[] = [];
  for (let at = 0; at < MAX; at += STEP) {
    // every account: the export is every row, like the Transactions list
    let query = supabase.from("transactions").select(SELECT).eq("user_id", user.id).order("date", { ascending: false }).order("id").range(at, at + STEP - 1);
    if (q) query = query.or(`name.ilike.%${q}%,merchant_name.ilike.%${q}%,custom_name.ilike.%${q}%`);
    if (category) query = ids.length ? query.or(`category_id.eq.${category},id.in.(${ids.join(",")})`) : query.eq("category_id", category);
    if (account) query = query.eq("account_id", account);
    if (tag) query = query.contains("tags", [tag]);
    if (since) query = query.gte("date", since);
    if (to) query = query.lte("date", to);
    const { data, error } = await query;
    if (error) return NextResponse.json({ error: "Bagman couldn't read your transactions." }, { status: 500 });
    rows.push(...((data ?? []) as unknown as ExportTxn[]));
    if ((data ?? []).length < STEP) break;
  }
  const home = homeCurrency();
  const name = `bagman-transactions-${ymd(now)}.csv`;
  return new NextResponse(toCsv(TXN_HEAD, rows.map((t) => txnRow(t, home))), {
    headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="${name}"`, "cache-control": "no-store" },
  });
}
