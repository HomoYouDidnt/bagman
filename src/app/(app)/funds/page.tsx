import { FundsCard } from "@/components/FundsCard";
import { getUser } from "@/lib/data";
import { loadFunds } from "@/lib/funds-load";

// Named funds: savings goals like Car repair or Health emergency, each with a target and a progress bar. No real money
// moves here; a fund can count the balance of one of your savings accounts (not one you switched off). "Saved so far" on the spending taper
// (Budgets) offers this month's savings to a fund.
export default async function Funds() {
  const { supabase, user } = await getUser();
  const { views, accounts, off, missing } = await loadFunds(supabase, user!.id);
  return (
    <div className="max-w-2xl space-y-4">
      <FundsCard funds={views} accounts={accounts} off={off} missing={missing} />
    </div>
  );
}
