// The end-to-end tests run against desktop/app-server. A failed `npm run prepare-app` leaves the previous build there,
// and the tests would pass against old code. This refuses that.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { existsSync, readFileSync } = require("node:fs");
const { join } = require("node:path");

const root = join(__dirname, "..", "..");
const appDir = join(__dirname, "..", "app-server");

test("the built server is from the current source", async () => {
  if (!existsSync(join(appDir, "server.js"))) {
    assert.ok(!process.env.BAGMAN_TEST_POSTGREST, "app-server isn't built: run npm run prepare-app");
    return;
  }
  const { sourceStamp } = await import("../scripts/source-stamp.mjs");
  const built = existsSync(join(appDir, "BUILT_FROM")) ? readFileSync(join(appDir, "BUILT_FROM"), "utf8") : "(no stamp)";
  assert.equal(built, sourceStamp(root), "app-server is older than the source: npm run prepare-app failed or wasn't run");
});

// Next bakes the build folder's path into the server. A build made in a folder with the old app name ships that name.
test("the built server carries no old app name", () => {
  if (!existsSync(join(appDir, "server.js"))) return;
  const { readdirSync, statSync } = require("node:fs");
  const old = new RegExp(["\\b", "br", "oke", "(?!rage|n|r)"].join(""), "i");
  // src/lib/saved-local.ts reads saved settings under the old key prefix once and moves them; that literal is expected.
  const legacyKey = JSON.stringify(["br", "oke:"].join(""));
  const allowed = new Set(["supabase/migrations/0036_bagman_names.sql"]);
  const hits = [];
  const walk = (dir, rel) => {
    for (const name of readdirSync(dir)) {
      if (name === "node_modules") continue;
      const full = join(dir, name), r = rel ? `${rel}/${name}` : name;
      if (statSync(full).isDirectory()) walk(full, r);
      else if (!allowed.has(r) && /\.(js|cjs|mjs|json|html|sql|txt)$/.test(name) && old.test(readFileSync(full, "utf8").split(legacyKey).join(""))) hits.push(r);
    }
  };
  walk(appDir, "");
  assert.deepEqual(hits.slice(0, 10), [], `old name in ${hits.length} built files; build from a folder not named after it`);
});
