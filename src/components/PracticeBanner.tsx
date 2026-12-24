import Link from "next/link";
import { practiceItems } from "@/lib/setup-progress";
import { createAdminClient } from "@/utils/supabase/admin";

// Every page: practice money (the made-up bank or Plaid's Sandbox banks) is on screen. With no real bank yet, the way
// to one; with real banks beside it, the way to clear it, since every total counts it.
export async function PracticeBanner({ userId, itemIds }: { userId: string; itemIds: string[] }) {
  const practice = await practiceItems(userId).catch(() => []);
  if (!practice.length) return null;
  // Real money: a bank that isn't practice, or an account typed in by hand.
  // every account: only whether real money is typed in, against practice data
  const { count: manual } = await createAdminClient().from("accounts").select("id", { count: "exact", head: true }).eq("user_id", userId).is("item_id", null);
  const real = itemIds.some((id) => !practice.some((p) => p.id === id)) || (manual ?? 0) > 0;
  return real ? (
    <div className="card mb-4 px-5 py-3.5 flex flex-wrap items-center justify-between gap-3 border-bad/40">
      <span className="text-sm">Practice money is mixed in with your real accounts, so every total here counts it.</span>
      <Link href="/settings#banks" className="btn-primary shrink-0">Clear practice money</Link>
    </div>
  ) : (
    <div className="card mb-4 px-5 py-3.5 flex flex-wrap items-center justify-between gap-3">
      <span className="text-sm">You&apos;re looking at practice money, not your real accounts.</span>
      <Link href="/welcome?step=start" className="btn shrink-0">Use my real bank</Link>
    </div>
  );
}
