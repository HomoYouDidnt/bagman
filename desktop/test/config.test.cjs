// The app's keys: an install from before the Gmail reader gets a sealing key added once, and keeps its other keys.
const test = require("node:test");
const assert = require("node:assert/strict");
const { mkdtempSync, rmSync, writeFileSync, readFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { loadSecrets, userEnv, loadSettings, loginDefault } = require("../lib/config.cjs");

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

// Dec 16: a restart with start-at-sign-in off left Bagman closed until Dec 21, with no syncs.
test("start at sign-in: on by default, turned on once for an older install, then the person's tick stands", () => {
  const dir = mkdtempSync(join(tmpdir(), "bagman-login-"));
  try {
    // A brand-new install: on, nothing to announce.
    const fresh = loadSettings(dir);
    assert.equal(fresh.startAtLogin, true);
    assert.equal(loginDefault(fresh), false, "already on: no 'turned on' note");
    assert.equal(fresh.loginDefault, 1);
    // A settings file from before 0.5.0 that has it off: turned on once, and that's reported.
    writeFileSync(join(dir, "settings.json"), JSON.stringify({ mode: "embedded", startAtLogin: false, syncHours: 4 }));
    const old = loadSettings(dir);
    assert.equal(old.startAtLogin, false);
    assert.equal(loginDefault(old), true);
    assert.equal(old.startAtLogin, true);
    // Then the person unticks it in the tray: it stays off, every start after.
    old.startAtLogin = false;
    writeFileSync(join(dir, "settings.json"), JSON.stringify(old));
    const again = loadSettings(dir);
    assert.equal(loginDefault(again), false);
    assert.equal(again.startAtLogin, false, "never turned back on");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
