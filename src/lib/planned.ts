// Planned money: monthly money in or out that the user types in (A roommate's $250 toward the internet bill on the 26th).
// Pure, so `node src/lib/planned.test.ts` runs it. plannedItems checks what the chat offers in a ```planned block
// before Bagman shows it with an Add button; anything malformed is dropped, not guessed at.
export type PlannedItem = { name: string; amount: number; income: boolean; day: number; note?: string };

export function plannedItems(v: unknown): PlannedItem[] {
  const list = Array.isArray(v) ? v : v && typeof v === "object" ? [v] : [];
  return list.flatMap((x): PlannedItem[] => {
    if (!x || typeof x !== "object") return [];
    const o = x as Record<string, unknown>;
    const name = typeof o.name === "string" ? o.name.trim().replace(/\s+/g, " ") : "";
    const amount = Math.round(Math.abs(Number(o.amount)) * 100) / 100;
    const day = Number(o.day ?? o.day_of_month);
    const dir = o.direction ?? (o.income === true ? "in" : o.income === false ? "out" : undefined);
    if (!name || name.length > 80 || !(amount > 0 && amount < 1e7) || !Number.isInteger(day) || day < 1 || day > 31 || (dir !== "in" && dir !== "out")) return [];
    const note = typeof o.note === "string" && o.note.trim() ? o.note.trim().slice(0, 200) : undefined;
    return [{ name, amount, income: dir === "in", day, ...(note ? { note } : {}) }];
  }).slice(0, 5);
}

export const ordinal = (n: number) => `${n}${n % 100 >= 11 && n % 100 <= 13 ? "th" : ["th", "st", "nd", "rd"][n % 10] ?? "th"}`;
