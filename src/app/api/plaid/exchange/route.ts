import { NextResponse } from "next/server";
import { sameAccounts, sharedAccounts } from "@/lib/links";
import { createAdminClient } from "@/utils/supabase/admin";
import { plaidError } from "@/lib/plaid";
import { plaidCountries } from "@/lib/providers";
import { linkItem } from "@/lib/sync";
import { createClient } from "@/utils/supabase/server";

export async function POST(request: Request) {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: "Not signed in" }, { status: 401 });

  const bodyP = request.json().catch(() => ({}));
  const { public_token } = (await bodyP) as { public_token?: unknown };
  if (typeof public_token !== "string") return NextResponse.json({ error: "public_token required" }, { status: 400 });

  // Already linked: the same bank, and any account picked is already in a connection to it. Not exchanged, so no
  // second copy of that account is saved (a relink with one more account picked would copy the ones already there).
  const body = (await bodyP) as { institution_id?: unknown; accounts?: unknown };
  if (typeof body.institution_id === "string" && Array.isArray(body.accounts)) {
    const str = (v: unknown) => (typeof v === "string" ? v : null);
    const next = body.accounts.filter((a): a is Record<string, unknown> => !!a && typeof a === "object").map((a) => ({ mask: str(a.mask), type: str(a.type), subtype: str(a.subtype) }));
    const db = createAdminClient();
    const { data: items } = await db.from("plaid_items").select("id, institution_name, accounts(mask, type, subtype)").eq("user_id", user.id).eq("institution_id", body.institution_id);
    type A = { mask: string | null; type: string | null; subtype: string | null };
    const dup = (items ?? []).find((i) => sameAccounts(next, (i.accounts ?? []) as A[]));
    if (dup) {
      const shared = sharedAccounts(next, (dup.accounts ?? []) as A[]);
      const bank = dup.institution_name ?? "That bank";
      const more = shared.length < next.filter((a) => a.mask).length;
      return NextResponse.json({
        error: `${bank} is already linked with ${shared.length === 1 ? `the account ending ${shared[0].mask}` : "these accounts"}, so nothing was added. Linking it again would count ${shared.length === 1 ? "it" : "them"} twice.${more ? " The other accounts you picked weren't added either." : ""} To sign in to it again, use Reconnect on the Accounts page.`,
        reconnect: dup.id,
      }, { status: 409 });
    }
  }

  try {
    return NextResponse.json({ ok: true, ...(await linkItem(user.id, public_token, plaidCountries(user.user_metadata?.profile?.country))) });
  } catch (e) {
    console.error("[bagman] link:", plaidError(e));
    return NextResponse.json({ error: "Linking failed. Try again in a moment." }, { status: 500 });
  }
}
