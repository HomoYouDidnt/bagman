import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import { todayIn } from "@/lib/format";
import { loadLeft } from "@/lib/left-this-month-load";
import type { Tool } from "@/lib/llm/shared";

const tool = <S extends z.ZodObject>(t: { name: string; description: string; schema: S; run: (input: z.infer<S>) => Promise<string> }) => t as unknown as Tool;
const r2 = (n: number) => Math.round(n * 100) / 100;
type Row = { id: string; name: string; amount: number; income: boolean; day: number; note: string | null; active: boolean };
const shown = (p: Row) => ({ id: p.id, name: p.name, amount: Number(p.amount), direction: p.income ? "in" : "out", day_of_month: p.day, note: p.note, active: p.active });

// Planned money: what the user knows comes in or goes out each month that no bank shows as repeating (a roommate's
// $250 toward the car insurance on the 26th), from the Calendar page's "Planned money". Read-only: the chat offers a
// new one with a ```planned block, and nothing is saved until the user presses Add. Only ever the user's own rows.
// round: summary mode rounds left_this_month to whole amounts, like every other total the cloud models see.
export function plannedTools(supabase: SupabaseClient, userId: string, round = false): Tool[] {
  const amt = (n: number) => (round ? Math.round(n) : r2(n));
  return [
    tool({
      name: "left_this_month",
      description: "The same \"left this month\" number Home shows: money in checking, less bills, loan and card payments still due this month and this month's new card charges, plus income still coming (paychecks the bank found and planned money). Also the safe-to-spend amount per day.",
      schema: z.object({}),
      run: async () => {
        const today = todayIn();
        const { left } = await loadLeft(supabase, userId, today);
        if (!left) return JSON.stringify({ note: "No checking account is included, so there's no number. The user can include one on the Accounts page." });
        return JSON.stringify({ today, left: amt(left.left), cash_in_checking: amt(left.cash), bills_still_due: amt(left.bills), bills_count: left.billCount,
          card_charges_this_month: amt(left.cards), income_still_coming: amt(left.income), income_count: left.incomeCount, days_left: left.daysLeft, per_day: amt(left.perDay) });
      },
    }),
    tool({
      name: "list_planned",
      description: "Planned money the user added: monthly money in or out on a day of the month, shown on the bills calendar and counted in left this month.",
      schema: z.object({}),
      run: async () => {
        const { data, error } = await supabase.from("planned").select("id, name, amount, income, day, note, active").eq("user_id", userId).order("day");
        if (error) return JSON.stringify({ error: "Couldn't read planned money." });
        return JSON.stringify(((data ?? []) as Row[]).map(shown));
      },
    }),
  ];
}
