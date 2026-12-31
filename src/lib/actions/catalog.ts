// Everything you can change in Bagman, in one list that the app's own buttons and Ask Bagman both go through, so
// the two can't drift apart (actions.test.ts fails when a button writes something this list doesn't name).
// Pure: no "@/" imports, so the test runs it with plain node.
//
// Each action says:
//   tier  "tap": a change you can take back. It shows what it will do and needs your tap; Undo puts it back.
//         "typed": deleting, unlinking or anything that leaves the app. It needs you to type its word, one at a time.
//   ai    "run": Ask Bagman can offer it, and it runs on your confirm.
//         "block": Ask Bagman offers it through its own card (budget, rules, profile), which also waits for you.
//         "open": Ask Bagman can only take you to the screen where you do it yourself: a bank sign-in, keys, files,
//         what the AI itself may see, or wiping data. It never holds keys or presses those buttons.
//   ui    the app's own writes it stands for, as "File.tsx table" (a table it writes), "File.tsx rpc:name",
//         "File.tsx meta" (your profile and settings) or "File.tsx POST /api/route".
import { z } from "zod";
import { EVERY, FREQS } from "../freq.ts";

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "a date as YYYY-MM-DD");
const money = z.number().positive().max(9_999_999);
const cents = z.number().min(0).max(9_999_999); // an amount that may be 0
const name = z.string().trim().min(1).max(80);
// A repeating charge, a loan or planned money: its id, or its name as Bagman shows it.
const ref = z.string().trim().min(1).max(120);
const FREQ = z.enum(FREQS);
// A payment on the calendar: what it belongs to ("s:<id>", "l:<id>", "p:<id>", or a name) and the date it's on.
const pay = { item: ref, date: day };

export type Tier = "tap" | "typed";
export type AiUse = "run" | "block" | "open";
export type ActionDef = {
  id: string; title: string; tier: Tier; ai: AiUse;
  args: z.ZodObject;
  ui: string[];
  page?: string; // where it's done in the app: the hand-off for "open", the place to look for the rest
  block?: "budget" | "rules" | "save" | "planned"; // for ai "block"
  word?: string; // the word you type for a "typed" action
  describe: (a: Record<string, unknown>) => string; // one line: what pressing it will do
};
const def = <S extends z.ZodObject>(d: Omit<ActionDef, "args" | "describe"> & { args: S; describe: (a: z.infer<S>) => string }) => d as unknown as ActionDef;

const amt = (n: unknown) => `$${Number(n).toFixed(2)}`;
const when = (d: unknown) => {
  const t = new Date(`${d}T00:00:00Z`);
  return Number.isNaN(t.getTime()) ? String(d) : t.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
};

export const ACTIONS: ActionDef[] = [
  // Repeating charges.
  def({ id: "recurring.cancel", title: "Mark as cancelled", tier: "tap", ai: "run", page: "/recurring", ui: [],
    args: z.object({ stream: ref, on: day.optional() }).strict(),
    describe: (a) => `Mark ${a.stream} as cancelled${a.on ? ` from ${when(a.on)}` : " from today"}. It leaves the calendar, the forecast, your totals and your active subscriptions; its history stays, and Bagman tells you if it charges again.` }),
  def({ id: "recurring.restore", title: "It's back", tier: "tap", ai: "run", page: "/recurring", ui: [],
    args: z.object({ stream: ref }).strict(),
    describe: (a) => `Put ${a.stream} back as active.` }),
  def({ id: "recurring.edit", title: "Change a repeating charge", tier: "tap", ai: "run", page: "/calendar", ui: [],
    args: z.object({ stream: ref, amount: money.optional(), frequency: FREQ.optional(), next: day.optional(), category: name.optional() }).strict()
      .refine((a) => a.amount != null || a.frequency || a.next || a.category, "Say what to change."),
    describe: (a) => `Change ${a.stream}: ${[a.amount != null && `${amt(a.amount)} a time`, a.frequency && EVERY[a.frequency], a.next && `next on ${when(a.next)}`, a.category && `category ${a.category}`].filter(Boolean).join(", ")}. A sync won't undo it.` }),
  def({ id: "recurring.reset", title: "Use the bank's numbers again", tier: "tap", ai: "run", page: "/calendar", ui: [],
    args: z.object({ stream: ref }).strict(),
    describe: (a) => `Drop your changes to ${a.stream} and use what the bank shows.` }),
  def({ id: "recurring.show", title: "Show or hide a repeating charge", tier: "tap", ai: "run", page: "/recurring",
    ui: [],
    args: z.object({ stream: ref, shown: z.boolean() }).strict(),
    describe: (a) => (a.shown ? `Show ${a.stream} on the calendar and in your totals.` : `Hide ${a.stream}: it's not a bill or subscription.`) }),
  def({ id: "calendar.review", title: "Add or wave away a found repeat payment", tier: "tap", ai: "run", page: "/calendar",
    ui: ["POST /api/calendar/review"],
    args: z.object({ item: ref, add: z.boolean() }).strict(),
    describe: (a) => (a.add ? `Add ${a.item} to the calendar.` : `Say ${a.item} isn't a repeat payment.`) }),

  // One payment on the calendar.
  def({ id: "payment.skip", title: "Skip one payment", tier: "tap", ai: "run", page: "/calendar", ui: [], args: z.object(pay).strict(),
    describe: (a) => `Skip ${a.item} on ${when(a.date)}. It stays in view but isn't counted.` }),
  def({ id: "payment.paid", title: "Mark one payment paid", tier: "tap", ai: "run", page: "/calendar", ui: [], args: z.object(pay).strict(),
    describe: (a) => `Mark ${a.item} on ${when(a.date)} as paid, so it isn't counted again.` }),
  def({ id: "payment.hide", title: "Hide one payment", tier: "tap", ai: "run", page: "/calendar", ui: [], args: z.object(pay).strict(),
    describe: (a) => `Hide ${a.item} on ${when(a.date)} from the calendar and forecast.` }),
  def({ id: "payment.move", title: "Move one payment", tier: "tap", ai: "run", page: "/calendar", ui: [], args: z.object({ ...pay, to: day }).strict(),
    describe: (a) => `Move ${a.item} from ${when(a.date)} to ${when(a.to)}.` }),
  def({ id: "payment.reset", title: "Undo a change to one payment", tier: "tap", ai: "run", page: "/calendar", ui: [], args: z.object(pay).strict(),
    describe: (a) => `Put ${a.item} on ${when(a.date)} back as Bagman had it.` }),
  def({ id: "calendar.add_once", title: "Add a one-time bill or income", tier: "tap", ai: "run", page: "/calendar", ui: [],
    args: z.object({ name, amount: money, date: day, income: z.boolean().default(false) }).strict(),
    describe: (a) => `Add ${a.name}, ${amt(a.amount)} ${a.income ? "coming in" : "going out"} on ${when(a.date)}, once.` }),

  // Planned money (monthly, typed in by hand).
  def({ id: "planned.add", title: "Add planned money", tier: "tap", ai: "block", block: "planned", page: "/calendar", ui: [],
    args: z.object({ name, amount: money, income: z.boolean(), day: z.number().int().min(1).max(31), note: z.string().max(200).optional() }).strict(),
    describe: (a) => `Add ${a.name}: ${amt(a.amount)} ${a.income ? "in" : "out"} on day ${a.day} of every month.` }),
  def({ id: "planned.edit", title: "Change planned money", tier: "tap", ai: "run", page: "/calendar", ui: ["PlannedMoney.tsx planned"],
    args: z.object({ planned: ref, name: name.optional(), amount: money.optional(), day: z.number().int().min(1).max(31).optional(), active: z.boolean().optional() }).strict(),
    describe: (a) => `Change ${a.planned}: ${[a.name && `name ${a.name}`, a.amount != null && amt(a.amount), a.day && `day ${a.day}`, a.active === false && "paused", a.active === true && "on"].filter(Boolean).join(", ")}.` }),
  def({ id: "planned.remove", title: "Remove planned money", tier: "tap", ai: "run", page: "/calendar", ui: ["PlannedMoney.tsx planned"],
    args: z.object({ planned: ref }).strict(),
    describe: (a) => `Remove ${a.planned} from planned money.` }),

  // Debts.
  def({ id: "debt.add_personal", title: "Add money you owe someone", tier: "tap", ai: "run", page: "/debt", ui: ["AddAccounts.tsx accounts"],
    args: z.object({ name, owed: money, payment: money, day: z.number().int().min(1).max(31), first: day.optional(), match: z.string().trim().min(2).max(40).optional() }).strict(),
    describe: (a) => `Add ${a.name}: ${amt(a.owed)} owed, paid back ${amt(a.payment)} on day ${a.day} of each month${a.first ? ` from ${when(a.first)}` : ""} (${Math.ceil(a.owed / a.payment - 0.01)} payments). It shows on Debt, the calendar and the forecast, and payments with "${a.match ?? a.name}" in their name count toward it.` }),
  def({ id: "loan.edit", title: "Change a loan's payment", tier: "tap", ai: "run", page: "/debt",
    ui: ["LoanPayments.tsx accounts", "LoanPayments.tsx rpc:match_loan_payments", "DebtFields.tsx accounts", "DebtFields.tsx rpc:set_manual_owed"],
    args: z.object({ loan: ref, payment: money.optional(), day: z.number().int().min(1).max(31).optional(), next: day.optional(), match: z.string().trim().min(2).max(40).optional(), apr: z.number().min(0).max(100).optional() }).strict(),
    describe: (a) => `Change ${a.loan}: ${[a.payment != null && `${amt(a.payment)} a month`, a.day && `due day ${a.day}`, a.next && `next payment ${when(a.next)}`, a.match && `payments named "${a.match}"`, a.apr != null && `APR ${a.apr}%`].filter(Boolean).join(", ")}.` }),
  def({ id: "loan.link_payment", title: "Link a bank payment to a loan", tier: "tap", ai: "open", page: "/debt", ui: ["LoanPayments.tsx rpc:link_loan_payment"],
    args: z.object({}).strict(), describe: () => "Open Debt to link a payment by hand." }),

  // Accounts.
  def({ id: "account.include", title: "Count an account or leave it out", tier: "tap", ai: "run", page: "/accounts", ui: ["AccountToggle.tsx accounts"],
    args: z.object({ account: ref, included: z.boolean() }).strict(),
    describe: (a) => (a.included ? `Count ${a.account} in your totals.` : `Leave ${a.account} out of your totals.`) }),
  def({ id: "account.rename", title: "Rename an account", tier: "tap", ai: "run", page: "/accounts", ui: ["AccountEdit.tsx accounts"],
    args: z.object({ account: ref, name }).strict(),
    describe: (a) => `Call ${a.account} "${a.name}".` }),
  def({ id: "account.delete", title: "Delete a hand-added account", tier: "typed", word: "DELETE", ai: "run", page: "/accounts", ui: ["AccountEdit.tsx accounts"],
    args: z.object({ account: ref }).strict(),
    describe: (a) => `Delete ${a.account} and everything typed into it. This can't be undone.` }),
  def({ id: "account.same", title: "Say whether two accounts are the same", tier: "tap", ai: "open", page: "/accounts#check",
    ui: ["CheckThese.tsx rpc:hand_over", "CheckThese.tsx rpc:decline_handover", "CheckThese.tsx rpc:undo_handover"],
    args: z.object({}).strict(), describe: () => "Open Accounts, Check these, to say whether an account is one you already have." }),
  def({ id: "transaction.same", title: "Say whether two charges are one", tier: "tap", ai: "open", page: "/accounts#check",
    ui: ["CheckThese.tsx rpc:answer_copy"],
    args: z.object({}).strict(), describe: () => "Open Accounts, Check these, to say whether two charges are one, or count a hidden copy again." }),
  def({ id: "account.add_manual", title: "Add something you own or owe", tier: "tap", ai: "open", page: "/accounts", ui: ["AddAccounts.tsx accounts", "ManualTxn.tsx accounts"],
    args: z.object({}).strict(), describe: () => "Open Accounts to add it." }),

  // Transactions.
  def({ id: "transaction.edit", title: "Change a transaction", tier: "tap", ai: "run", page: "/transactions",
    ui: ["TxnRow.tsx transactions", "CategoryCheck.tsx transactions"],
    args: z.object({ transaction: z.string().uuid(), category: name.optional(), name: name.optional(), note: z.string().max(500).optional(), ignored: z.boolean().optional() }).strict(),
    describe: (a) => `Change that transaction: ${[a.category && `category ${a.category}`, a.name && `name "${a.name}"`, a.note != null && "note", a.ignored === true && "leave it out of totals", a.ignored === false && "count it again"].filter(Boolean).join(", ")}.` }),
  def({ id: "transaction.delete", title: "Delete a hand-added transaction", tier: "typed", word: "DELETE", ai: "run", page: "/transactions", ui: ["TxnRow.tsx transactions"],
    args: z.object({ transaction: z.string().uuid() }).strict(),
    describe: () => "Delete that transaction. This can't be undone." }),
  def({ id: "transaction.split", title: "Split a transaction", tier: "tap", ai: "open", page: "/transactions", ui: ["SplitDialog.tsx transaction_splits"],
    args: z.object({}).strict(), describe: () => "Open Transactions to split it." }),
  def({ id: "transaction.add", title: "Add a transaction by hand", tier: "tap", ai: "open", page: "/transactions", ui: ["ManualTxn.tsx transactions"],
    args: z.object({}).strict(), describe: () => "Open Transactions to add it." }),
  def({ id: "statement.import", title: "Import a statement", tier: "tap", ai: "open", page: "/accounts", ui: ["ImportStatement.tsx accounts", "ImportStatement.tsx transactions"],
    args: z.object({}).strict(), describe: () => "Open Accounts to import a file." }),

  // Named funds: savings goals. Only numbers in Bagman change; no real money moves.
  def({ id: "fund.add", title: "Add a fund", tier: "tap", ai: "run", page: "/funds", ui: [],
    args: z.object({ name, target: money, saved: cents.optional(), account: ref.optional() }).strict(),
    describe: (a) => `Add a fund called ${a.name} with a ${amt(a.target)} target${a.saved ? `, ${amt(a.saved)} already put aside` : ""}${a.account ? `, counting the balance of ${a.account}` : ""}. No real money moves.` }),
  def({ id: "fund.edit", title: "Change a fund", tier: "tap", ai: "run", page: "/funds", ui: [],
    args: z.object({ fund: ref, name: name.optional(), target: money.optional(), saved: cents.optional(), account: ref.nullable().optional(), sort: z.number().int().min(0).max(10000).optional() }).strict()
      .refine((a) => a.name || a.target != null || a.saved != null || a.account !== undefined || a.sort != null, "Say what to change."),
    describe: (a) => `Change ${a.fund}: ${[a.name && `name ${a.name}`, a.target != null && `target ${amt(a.target)}`, a.saved != null && `${amt(a.saved)} put aside`, a.account === null && "stop counting an account", a.account && `count the balance of ${a.account}`, a.sort != null && `place ${a.sort + 1}`].filter(Boolean).join(", ")}. No real money moves.` }),
  def({ id: "fund.add_money", title: "Put money toward a fund or take it out", tier: "tap", ai: "run", page: "/funds", ui: [],
    args: z.object({ fund: ref, amount: money, take: z.boolean().optional(), month: z.string().regex(/^\d{4}-\d{2}$/, "a month as YYYY-MM").optional() }).strict()
      .refine((a) => !(a.take && a.month), "Money taken out isn't from saved so far."),
    describe: (a) => `${a.take ? `Take ${amt(a.amount)} out of ${a.fund}` : `Put ${amt(a.amount)} toward ${a.fund}${a.month ? ", from this month's saved so far" : ""}`}. This only changes the number in Bagman; no real money moves, so move it in your bank yourself if you want it kept apart.` }),
  def({ id: "fund.remove", title: "Remove a fund", tier: "tap", ai: "run", page: "/funds", ui: [],
    args: z.object({ fund: ref }).strict(),
    describe: (a) => `Remove the fund ${a.fund} from Bagman. No real money moves.` }),

  // Rules, budgets, your plan and profile: Ask Bagman's own cards, which also wait for your press.
  def({ id: "rules.set", title: "Categorize by rule", tier: "tap", ai: "block", block: "rules", page: "/transactions",
    ui: ["RuleForm.tsx rules", "RuleForm.tsx transactions", "RuleOffer.tsx transactions"],
    args: z.object({}).strict(), describe: () => "Offer rules to categorize transactions." }),
  def({ id: "rules.remove", title: "Remove a rule", tier: "tap", ai: "run", page: "/transactions", ui: ["RulesManager.tsx rules"],
    args: z.object({ match: z.string().trim().min(1).max(80) }).strict(),
    describe: (a) => `Remove the rule for "${a.match}". Transactions it already changed stay as they are.` }),
  def({ id: "budget.set", title: "Change budgets", tier: "tap", ai: "block", block: "budget", page: "/budgets",
    ui: ["BudgetOffer.tsx budgets", "BudgetOffer.tsx categories", "MoneyPlan.tsx budgets"],
    args: z.object({}).strict(), describe: () => "Offer budget changes." }),
  def({ id: "taper.set", title: "Set the spending taper", tier: "tap", ai: "open", page: "/budgets", ui: ["TaperCard.tsx meta"],
    args: z.object({}).strict(), describe: () => "Open Budgets to set the spending taper's speed, floor and essential categories." }),
  def({ id: "bigalert.set", title: "Set the big-purchase alert", tier: "tap", ai: "open", page: "/settings#alerts", ui: ["BigAlertCard.tsx meta"],
    args: z.object({}).strict(), describe: () => "Open Settings, Alerts, to set your big-purchase red flag and what never counts." }),
  def({ id: "tone.set", title: "Change how nudges are worded", tier: "tap", ai: "open", page: "/settings#alerts", ui: ["ToneCard.tsx meta"],
    args: z.object({}).strict(), describe: () => "Open Settings, Alerts, to pick Gentle, Plain or Blunt for alerts, the taper and check-ins." }),
  def({ id: "plan.move", title: "Mark a plan step done or skipped", tier: "tap", ai: "open", page: "/plan", ui: ["MoneyPlan.tsx plan_moves", "POST /api/plan"],
    args: z.object({}).strict(), describe: () => "Open your plan." }),
  def({ id: "profile.save", title: "Save to your money profile", tier: "tap", ai: "block", block: "save", page: "/settings",
    ui: ["ProfileForm.tsx meta", "PlanContext.tsx meta", "PayQuestion.tsx meta", "PayFound.tsx meta", "ContributionInput.tsx meta", "CountryPicker.tsx meta", "Onboarding.tsx meta", "Assistant.tsx meta"],
    args: z.object({}).strict(), describe: () => "Offer a profile change." }),
  def({ id: "bookmark.set", title: "Save or remove a bookmark", tier: "tap", ai: "open", page: "/transactions", ui: ["Bookmarks.tsx bookmarks"],
    args: z.object({}).strict(), describe: () => "Open Transactions to change bookmarks." }),

  // Things that need your hands or leave the app: Ask Bagman takes you there and never presses them.
  def({ id: "bank.link", title: "Link a bank", tier: "typed", ai: "open", page: "/accounts",
    ui: ["POST /api/plaid/link-token", "POST /api/plaid/exchange", "POST /api/plaid/sandbox", "POST /api/bank/akahu", "POST /api/bank/simplefin", "POST /api/bank/connect/", "POST /api/demo-bank"],
    args: z.object({}).strict(), describe: () => "Open Accounts to link a bank. You sign in to your bank yourself." }),
  def({ id: "bank.unlink", title: "Unlink a bank", tier: "typed", ai: "open", page: "/accounts", ui: ["POST /api/plaid/remove"],
    args: z.object({}).strict(), describe: () => "Open Accounts, where you unlink it yourself." }),
  def({ id: "bank.sync", title: "Sync your banks now", tier: "tap", ai: "open", page: "/accounts", ui: ["POST /api/plaid/sync", "POST /api/plaid/refresh", "POST /api/recurring/find"],
    args: z.object({}).strict(), describe: () => "Open Accounts to sync now." }),
  def({ id: "keys.set", title: "Change Plaid keys or setup", tier: "typed", ai: "open", page: "/settings", ui: ["POST /api/setup/plaid-keys", "POST /api/setup/env"],
    args: z.object({}).strict(), describe: () => "Open Settings. Keys are typed by you; Ask Bagman never sees them." }),
  def({ id: "ai.settings", title: "Change what the AI can see or which AI", tier: "typed", ai: "open", page: "/settings#ai",
    ui: ["Settings.tsx meta", "POST /api/ai/openrouter/disconnect", "POST /api/models/setup", "SetupCard.tsx meta"],
    args: z.object({}).strict(), describe: () => "Open Settings, AI assistant. The AI can't change its own access." }),
  def({ id: "mail.connect", title: "Connect or read Gmail", tier: "typed", ai: "open", page: "/receipts", ui: ["POST /api/gmail"],
    args: z.object({}).strict(), describe: () => "Open Receipts to connect Gmail." }),
  def({ id: "receipts.upload", title: "Add or change receipts", tier: "tap", ai: "open", page: "/receipts", ui: ["POST /api/receipts", "POST /api/receipts/upload"],
    args: z.object({}).strict(), describe: () => "Open Receipts." }),
  def({ id: "checkins.set", title: "Change check-ins", tier: "tap", ai: "open", page: "/settings", ui: ["POST /api/checkins"],
    args: z.object({}).strict(), describe: () => "Open Settings to change check-ins." }),
  def({ id: "data.clear", title: "Clear your data or start fresh", tier: "typed", ai: "open", page: "/settings", ui: ["POST /api/clear-data", "POST /api/start-fresh"],
    args: z.object({}).strict(), describe: () => "Open Settings, where you clear data yourself." }),
];

export const ACTION = new Map(ACTIONS.map((a) => [a.id, a]));

// What Ask Bagman may put in a ```do block: only "run" actions. A typed one goes alone: never chained with others.
export type Proposal = { action: string; args: Record<string, unknown> };
export type Checked = { ok: true; def: ActionDef; args: Record<string, unknown> } | { ok: false; why: string };
export function check(p: unknown): Checked {
  if (!p || typeof p !== "object") return { ok: false, why: "not an action" };
  const o = p as Record<string, unknown>;
  const d = typeof o.action === "string" ? ACTION.get(o.action) : undefined;
  if (!d) return { ok: false, why: `no action called ${String(o.action)}` };
  if (Object.keys(o).some((k) => k !== "action" && k !== "args")) return { ok: false, why: "unexpected fields" };
  const r = d.args.safeParse(o.args ?? {});
  if (!r.success) return { ok: false, why: r.error.issues.map((i) => i.message).join("; ") };
  return { ok: true, def: d, args: r.data as Record<string, unknown> };
}

/** The proposals in a ```do block, checked. Anything malformed or unknown is dropped, a typed action only stands
 *  alone, and "open" actions become a link to their page. Parsing never changes anything. */
export function proposals(v: unknown): { run: { def: ActionDef; args: Record<string, unknown> }[]; open: ActionDef[]; dropped: number } {
  const list = (Array.isArray(v) ? v : v ? [v] : []).slice(0, 5);
  const run: { def: ActionDef; args: Record<string, unknown> }[] = [];
  const open: ActionDef[] = [];
  let dropped = 0;
  for (const p of list) {
    const c = check(p);
    if (!c.ok) { dropped++; continue; }
    if (c.def.ai === "open") open.push(c.def);
    else if (c.def.ai === "run") run.push({ def: c.def, args: c.args });
    else dropped++; // block actions have their own cards
  }
  const typed = run.filter((r) => r.def.tier === "typed");
  if (typed.length && run.length > 1) return { run: [], open, dropped: dropped + run.length };
  return { run, open, dropped };
}

/** The part of the system prompt that lists the actions, built from this list so it can't go stale. */
export function actionsPrompt() {
  const shape = (d: ActionDef) => Object.entries(d.args.shape as Record<string, z.ZodType>).map(([k, v]) => `${k}${v.isOptional() ? "?" : ""}`).join(", ");
  const run = ACTIONS.filter((a) => a.ai === "run").map((a) => `- ${a.id} {${shape(a)}}: ${a.title}${a.tier === "typed" ? " (you type a word to confirm; offer it alone)" : ""}`);
  const open = ACTIONS.filter((a) => a.ai === "open").map((a) => `${a.title.toLowerCase()} (${a.id})`);
  return `${run.join("\n")}\nThese only open the screen where the user does it themselves: ${open.join("; ")}.`;
}
