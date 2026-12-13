// Settings saved under the app's old name move to the new one, values untouched.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { mkdtempSync, writeFileSync, readFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { renameEnvKeys } = require("../lib/legacy-names.cjs");

test("old setting names in .env.local become Bagman's, values and other lines kept", () => {
  const dir = mkdtempSync(join(tmpdir(), "bagman-names-"));
  writeFileSync(join(dir, ".env.local"), "# keys\r\nPLAID_ENV=production\r\nBROKE_COUNTRY=US\r\nexport BROKE_ALLOW_HOSTS=a.com\r\n");
  const lines = [];
  assert.equal(renameEnvKeys(dir, (l) => lines.push(l)), 2);
  assert.equal(readFileSync(join(dir, ".env.local"), "utf8"), "# keys\r\nPLAID_ENV=production\r\nBAGMAN_COUNTRY=US\r\nexport BAGMAN_ALLOW_HOSTS=a.com\r\n");
  assert.ok(!lines.join("").includes("US"), "values never logged");
  assert.equal(renameEnvKeys(dir), 0, "second start: nothing to do");
});

test("a value already saved under the new name wins", () => {
  const dir = mkdtempSync(join(tmpdir(), "bagman-names-"));
  writeFileSync(join(dir, ".env.local"), "BAGMAN_COUNTRY=CA\nBROKE_COUNTRY=US\n");
  renameEnvKeys(dir);
  assert.equal(readFileSync(join(dir, ".env.local"), "utf8"), "BAGMAN_COUNTRY=CA\n");
});

test("no .env.local: nothing happens", () => {
  assert.equal(renameEnvKeys(mkdtempSync(join(tmpdir(), "bagman-names-"))), 0);
});
