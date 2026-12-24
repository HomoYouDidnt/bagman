import Link from "next/link";
import { duplicateItems } from "@/lib/links";
import { supabaseReady } from "@/lib/setup";
import { createAdminClient } from "@/utils/supabase/admin";

// Home: a bank linked twice. Practice money has its own banner on every page (PracticeBanner).
export async function GoLiveCard({ userId }: { userId?: string }) {
  if (!userId || !supabaseReady()) return null;
  // A bank linked twice doubles every transaction: say so first.
  const { data: items } = await createAdminClient().from("plaid_items").select("id, institution_id, institution_name, created_at, accounts(mask, type, subtype)").eq("user_id", userId);
  const copies = duplicateItems((items ?? []).map((i) => ({ id: i.id, institution_id: i.institution_id, created_at: i.created_at, accounts: (i.accounts ?? []) as { mask: string | null; type: string | null; subtype: string | null }[] })));
  if (copies.size) {
    const names = [...new Set((items ?? []).filter((i) => copies.has(i.id)).map((i) => i.institution_name ?? "A bank"))];
    return (
      <section className="card p-6 space-y-3">
        <div className="card-title">{names.join(" and ")} {names.length === 1 ? "is" : "are"} linked twice</div>
        <p className="text-sm text-muted">Each copy brings in the same transactions, so they show up twice. Remove the extra copy and everything shows once.</p>
        <Link href="/accounts/add" className="btn-primary inline-block">Fix it</Link>
      </section>
    );
  }
  return null;
}
