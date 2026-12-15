// Guard (0.4.8): no loading.tsx anywhere under src/app.
// With one, Next 15 aliases a search-param change on the same page (Show 50 more, a Transactions filter, a calendar month)
// onto a prefetched copy of that page that holds only the loading state, and the move never finishes: the press does
// nothing and the screen stays put. Links show a thin bar instead (components/LinkPending.tsx). The browser test in
// desktop/test/e2e-postgrest.test.cjs presses the real button; this check fails first, without a browser.
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import assert from "node:assert/strict";

const root = join(import.meta.dirname, "..", "app");
const found: string[] = [];
const walk = (dir: string) => {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p);
    else if (/^loading\.(t|j)sx?$/.test(name)) found.push(p.slice(root.length + 1));
  }
};
walk(root);
assert.ok(readdirSync(root).length > 3, "found the app folder");
assert.deepEqual(found, [], `a loading file makes same-page moves hang (see the comment at the top): ${found.join(", ")}`);
console.log("no loading files ok");
