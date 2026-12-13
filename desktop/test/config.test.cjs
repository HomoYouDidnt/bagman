// The app's keys: an install from before the Gmail reader gets a sealing key added once, and keeps its other keys.
const test = require("node:test");
const assert = require("node:assert/strict");
const { mkdtempSync, rmSync, writeFileSync, readFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { loadSecrets, userEnv } = require("../lib/config.cjs");

test("an older secrets file gets a vault key once; the other keys stay", () => {
  const dir = mkdtempSync(join(tmpdir(), "bagman-cfg-"));
  try {
    const old = { jwtSecret: "j".repeat(64), dbPassword: "d".repeat(32), authenticatorPassword: "a".repeat(32) };
    writeFileSync(join(dir, "secrets.json"), JSON.stringify(old));
    const s = loadSecrets(dir, null);
    assert.equal(s.jwtSecret, old.jwtSecret);
    assert.equal(s.dbPassword, old.dbPassword);
    assert.equal(Buffer.from(s.vaultKey, "base64url").length, 32);
    assert.equal(loadSecrets(dir, null).vaultKey, s.vaultKey, "made once, then kept");
    assert.equal(JSON.parse(readFileSync(join(dir, "secrets.json"), "utf8")).vaultKey, s.vaultKey);
    // A vault key in .env.local can't replace the app's own.
    writeFileSync(join(dir, ".env.local"), "BAGMAN_VAULT_KEY=x\nPLAID_ENV=sandbox\n");
    assert.deepEqual(userEnv(dir), { PLAID_ENV: "sandbox" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
