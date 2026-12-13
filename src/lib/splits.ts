// Split charges (migration 0042): one charge, several categories. Pure, no "@/" imports, so splits.test.ts runs with plain node.
// money_rows and txn_totals do the same in SQL; change them together.

export type SplitPart = { id?: string; amount: number; category_id: string | null; note?: string | null; category?: unknown };
type Splittable = { id: string; amount: number; category_id: string | null; category?: unknown; splits?: SplitPart[] | null };

const round = (n: number) => Math.round(n * 100) / 100;

/** The charge as pieces: what its own category keeps, then each part, signed like the charge. No parts: the charge
 *  itself. The rest never goes below 0 (a bank that later shrinks a charge below its parts). */
export function splitPieces<T extends Splittable>(t: T): T[] {
  const parts = (t.splits ?? []).filter((p) => Number(p.amount) > 0);
  if (!parts.length) return [t];
  const sign = Math.sign(Number(t.amount)) || 1;
  const rest = round(Math.max(0, Math.abs(Number(t.amount)) - parts.reduce((s, p) => s + Number(p.amount), 0)));
  const out: T[] = [];
  if (rest > 0) out.push({ ...t, amount: sign * rest, splits: [] });
  parts.forEach((p, i) => out.push({ ...t, id: `${t.id}:part${i + 1}`, amount: sign * round(Number(p.amount)), category_id: p.category_id, category: p.category ?? null, splits: [] }));
  return out;
}

/** Every charge as its pieces, for adding up by category (spending, budgets, the AI's totals). */
export const expandSplits = <T extends Splittable>(txns: T[]): T[] => txns.flatMap(splitPieces);

/** What a draft of parts leaves for the charge's own category, or why it can't be saved. */
export function checkParts(total: number, parts: { amount: number | string; category_id: string | null }[]) {
  const whole = Math.abs(Number(total));
  const nums = parts.map((p) => Number(p.amount));
  if (nums.some((n) => !Number.isFinite(n) || n <= 0)) return { ok: false as const, error: "Each part needs an amount above 0." };
  if (parts.some((p) => !p.category_id)) return { ok: false as const, error: "Pick a category for each part." };
  const used = round(nums.reduce((s, n) => s + n, 0));
  if (used > whole + 0.005) return { ok: false as const, error: `The parts add up to more than the charge, by ${(used - whole).toFixed(2)}.` };
  return { ok: true as const, rest: round(whole - used) };
}
