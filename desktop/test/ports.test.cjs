// Test files run side by side, so each one needs its own fixed ports. A shared port made a file fail at random.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { readdirSync, readFileSync } = require("node:fs");
const { join } = require("node:path");

test("no two test files use the same fixed port", () => {
  const seen = new Map();
  for (const f of readdirSync(__dirname).filter((n) => n.endsWith(".test.cjs"))) {
    const ports = new Set(readFileSync(join(__dirname, f), "utf8").match(/\b5[0-9]{4}\b/g) ?? []);
    for (const p of ports) {
      assert.ok(!seen.has(p) || seen.get(p) === f, `port ${p} is used by both ${seen.get(p)} and ${f}`);
      seen.set(p, f);
    }
  }
});
