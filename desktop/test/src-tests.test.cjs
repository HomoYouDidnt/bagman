// Every pure test under src/ runs with the desktop suite. 0.5.5 shipped to review with src/lib/actions/actions.test.ts
// failing because a hand-picked list of src tests left that folder out; finding them all here closes that gap.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { readdirSync } = require("node:fs");
const { join, relative } = require("node:path");
const { spawnSync } = require("node:child_process");

const root = join(__dirname, "..", "..");
const find = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
  e.isDirectory() ? (e.name === "node_modules" ? [] : find(join(dir, e.name))) : e.name.endsWith(".test.ts") ? [join(dir, e.name)] : []);
const files = find(join(root, "src"));

test("there are src tests to run", () => assert.ok(files.length > 50, `${files.length} found`));
for (const f of files) {
  const name = relative(root, f);
  test(name, () => {
    const r = spawnSync(process.execPath, ["--no-warnings", f], { cwd: root, encoding: "utf8", timeout: 120000 });
    assert.equal(r.status, 0, `${name}\n${(r.stdout + r.stderr).slice(-1500)}`);
  });
}
