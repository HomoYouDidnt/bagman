// A hash of everything that goes into the desktop's built server: src, public, scripts, migrations and the build config.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync, existsSync } from "node:fs";
import { join } from "node:path";

export function sourceStamp(root) {
  const h = createHash("sha256");
  const add = (p) => {
    if (!existsSync(p)) return;
    if (statSync(p).isDirectory()) for (const n of readdirSync(p).sort()) { if (n !== "node_modules" && !n.startsWith(".")) add(join(p, n)); }
    else h.update(p.slice(root.length)).update("\0").update(readFileSync(p)).update("\0");
  };
  for (const d of ["src", "public", "scripts", "supabase/migrations", "next.config.ts", "package.json", "tsconfig.json"]) add(join(root, d));
  return h.digest("hex");
}
