// The app's keys: an install from before the Gmail reader gets a sealing key added once, and keeps its other keys.
const test = require("node:test");
const assert = require("node:assert/strict");
const { mkdtempSync, rmSync, writeFileSync, readFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { loadSecrets, userEnv, loadSettings, loginDefault } = require("../lib/config.cjs");

test("an older secrets file gets a vault key once; the other keys stay", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bagman-cfg-"));
  try {
    const old = { jwtSecret: "j".repeat(64), dbPassword: "d".repeat(32), authenticatorPassword: "a".repeat(32) };
    writeFileSync(join(dir, "secrets.json"), JSON.stringify(old));
    const s = await loadSecrets(dir, null);
    assert.equal(s.jwtSecret, old.jwtSecret);
    assert.equal(s.dbPassword, old.dbPassword);
    assert.equal(Buffer.from(s.vaultKey, "base64url").length, 32);
    assert.equal((await loadSecrets(dir, null)).vaultKey, s.vaultKey, "made once, then kept");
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

// A keys file that can't be unlocked used to throw before any window, and deleting it made new keys that can't open
// the database that's there.
test("keys that can't be unlocked, or are missing beside a database: a clear error, nothing new made, nothing secret said", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bagman-keys-"));
  try {
    const made = { jwtSecret: "made-up-jwt-" + "q".repeat(40), dbPassword: "made-up-db-pw-zz", authenticatorPassword: "made-up-auth-pw" };
    const locked = { available: true, encrypt: (t) => Buffer.from(t), decrypt: () => { throw new Error("Error while decrypting the ciphertext provided to safeStorage.decryptString."); } };
    writeFileSync(join(dir, "secrets.bin"), Buffer.from(JSON.stringify(made)));
    await assert.rejects(() => loadSecrets(dir, locked), (e) => e.code === "SECRETS_LOCKED" && /Windows locks it to the account/.test(e.message));
    assert.equal(readFileSync(join(dir, "secrets.bin"), "utf8"), JSON.stringify(made), "the file is left as it was");
    assert.equal(require("node:fs").existsSync(join(dir, "secrets.json")), false, "no new keys");
    // A file that decrypts to something that isn't JSON: the parse error quotes what it read, so it's not passed on.
    const garbled = { ...locked, decrypt: () => `{"dbPassword": made-up-db-pw-zz` };
    await assert.rejects(() => loadSecrets(dir, garbled), (e) => e.code === "SECRETS_LOCKED" && !e.message.includes("made-up-db-pw"));
    // No keys file, but a database: no new password is made for it.
    require("node:fs").rmSync(join(dir, "secrets.bin"));
    require("node:fs").mkdirSync(join(dir, "db"));
    writeFileSync(join(dir, "db", "PG_VERSION"), "16\n");
    await assert.rejects(() => loadSecrets(dir, null), (e) => e.code === "SECRETS_MISSING" && /new keys can't open it/.test(e.message));
    assert.deepEqual(require("node:fs").readdirSync(dir).sort(), ["db"], "nothing written");
    // With no database yet, a first start still makes its keys.
    require("node:fs").rmSync(join(dir, "db"), { recursive: true });
    assert.equal(typeof (await loadSecrets(dir, null)).dbPassword, "string");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("settings are flushed to the disk before they take the real name", () => {
  const fs = require("node:fs");
  const dir = mkdtempSync(join(tmpdir(), "bagman-fsync-"));
  const seen = [];
  const { fsyncSync, renameSync, openSync } = fs;
  const fds = new Map();
  fs.openSync = (p, ...a) => { const fd = openSync(p, ...a); fds.set(fd, String(p)); return fd; };
  fs.fsyncSync = (fd) => { seen.push(["fsync", fds.get(fd)]); return fsyncSync(fd); };
  fs.renameSync = (a, b) => { seen.push(["rename", String(a)]); return renameSync(a, b); };
  try {
    const path = require.resolve("../lib/config.cjs");
    delete require.cache[path];
    const fresh = require(path);
    fresh.saveSettings(dir, { ...fresh.DEFAULTS, syncHours: 8 });
    const tmp = join(dir, "settings.json.tmp");
    assert.deepEqual(seen, [["fsync", tmp], ["rename", tmp]]);
    assert.equal(fresh.loadSettings(dir).syncHours, 8);
  } finally {
    Object.assign(fs, { fsyncSync, renameSync, openSync });
    rmSync(dir, { recursive: true, force: true });
  }
});

// 0.5.6: the keys file is read and written with safeStorage's async calls. A read that fails (or a promise that
// rejects, as decryptStringAsync does) leaves the file as it was and makes nothing new.
test("async keys: a rejected read changes nothing; a good one reads an older file and adds only the vault key", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bagman-keys-async-"));
  try {
    const made = { jwtSecret: "made-up-jwt-" + "q".repeat(40), dbPassword: "made-up-db-pw-zz", authenticatorPassword: "made-up-auth-pw" };
    writeFileSync(join(dir, "secrets.bin"), Buffer.from("old:" + JSON.stringify(made)));
    require("node:fs").mkdirSync(join(dir, "db"));
    writeFileSync(join(dir, "db", "PG_VERSION"), "17\n");
    const rejecting = { available: true, encrypt: async (t) => Buffer.from("new:" + t), decrypt: async () => { throw new Error("decryptStringAsync failed"); } };
    await assert.rejects(() => loadSecrets(dir, rejecting), (e) => e.code === "SECRETS_LOCKED");
    assert.equal(readFileSync(join(dir, "secrets.bin"), "utf8"), "old:" + JSON.stringify(made), "left as it was");
    assert.deepEqual(require("node:fs").readdirSync(dir).sort(), ["db", "secrets.bin"], "nothing new made");
    const reading = { available: true, encrypt: async (t) => Buffer.from("new:" + t), decrypt: async (b) => String(b).replace(/^(old|new):/, "") };
    const s = await loadSecrets(dir, reading);
    assert.equal(s.dbPassword, made.dbPassword);
    assert.ok(s.vaultKey, "the vault key an older file lacked");
    const again = await loadSecrets(dir, reading);
    assert.equal(again.vaultKey, s.vaultKey);
    // A file that already has every key is never written again, so a roll-back to the last version reads what it wrote.
    const before = readFileSync(join(dir, "secrets.bin"));
    await loadSecrets(dir, reading);
    assert.deepEqual(readFileSync(join(dir, "secrets.bin")), before);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
