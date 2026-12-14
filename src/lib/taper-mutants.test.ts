// Guards the guards: each line below breaks one rule in taper.ts the way a simpler version would (the counter-examples
// from the 0.4.6 scope), and taper.test.ts must fail on every one. A rule whose break nobody notices isn't tested.
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const src = readFileSync(join(here, "taper.ts"), "utf8");
const MUTANTS: [string, string, string][] = [
  ["store rules ignored", '  for (const r of rules) if (r.essential != null && matches(r, p)) return r.essential;\n', ""],
  ["no built-in fallback after a restore", "return ESSENTIAL_KEYS[c.key] ?? false;", "return false;"],
  ["middle week as the baseline", "const sorted = [...weeks].sort((a, b) => a - b).slice(1, -1);", "const sorted = [[...weeks].sort((a, b) => a - b)[Math.floor(weeks.length / 2)]];"],
  ["weeks before the first transaction counted as $0", "from = Math.max(end - 91, days(firstDate))", "from = end - 91"],
  ["every refund counted", "return flex.filter((p) => p.amount > 0 ||", "return flex.filter((p) => true ||"],
  ["fixed by store alone", "&& Math.abs(p.amount - f.amount) <= Math.max(1, f.amount * 0.1)", ""],
  ["any overage holds the cut", "export const HOLD_OVER = 1.1;", "export const HOLD_OVER = 1;"],
  ["no floor", "Math.max(floor, allow * (1 - rate))", "allow * (1 - rate)"],
  ["first month not a part month", "const part = month === start.slice(0, 7) ?", "const part = false ?"],
  ["Affirm buys left out", 'if (!p.affirm && (!c || c.kind !== "spend")) return "skip";', 'if (!c || c.kind !== "spend") return "skip";'],
  ["Affirm payments counted again", '  if (affirmCounted && isAffirmPayment(p)) return "skip";\n', ""],
  ["any name containing affirm", "/\\baffirm\\b/i", "/affirm/i"],
  ["cash advances left to their category", '  if (isCashAdvance(p)) return "flex";\n', ""],
  ["repeat charges listed without a recent optional charge", "if (seen.has(id) || !charged.some((p) => isFixed(p, [f]))) return false;", "if (seen.has(id)) return false;"],
  ["a stream listed twice counted twice", "      seen.add(id);\n", ""],
  ["one-off tag ignored", '  if ((p.tags ?? []).some((t) => t.trim().toLowerCase() === ONE_OFF)) return "skip";\n', ""],
];

const dir = mkdtempSync(join(tmpdir(), "taper-mutants-"));
try {
  for (const f of ["rules.ts", "freq.ts", "taper.test.ts"]) copyFileSync(join(here, f), join(dir, f));
  const missed: string[] = [];
  for (const [name, from, to] of MUTANTS) {
    if (!src.includes(from)) throw new Error(`mutant "${name}": taper.ts no longer has the line it breaks; update this list`);
    writeFileSync(join(dir, "taper.ts"), src.replace(from, to));
    if (spawnSync(process.execPath, [join(dir, "taper.test.ts")], { stdio: "ignore" }).status === 0) missed.push(name);
  }
  if (missed.length) throw new Error(`taper.test.ts passes with these rules broken: ${missed.join("; ")}`);
  writeFileSync(join(dir, "taper.ts"), src);
  if (spawnSync(process.execPath, [join(dir, "taper.test.ts")], { stdio: "ignore" }).status !== 0) throw new Error("the copied taper.test.ts fails unbroken");
} finally {
  rmSync(dir, { recursive: true, force: true });
}
console.log("taper mutants ok");
