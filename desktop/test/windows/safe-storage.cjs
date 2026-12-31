// Windows only, run by the Windows check inside Electron (electron.exe test/windows/safe-storage.cjs): the keys file
// (secrets.bin) with safeStorage's async calls, against files written the way 0.5.5 and older write them.
//   1. A keys file written with the old encryptString opens with the new async read, and isn't written again.
//   2. A keys file that can't be read is left byte for byte, and no new keys are made beside a database.
//   3. A keys file the new version writes (a first start) opens with the old decryptString, so a roll-back to the
//      last version still opens it.
// Exit code 0 when all pass. Everything here is made up.
const { app, safeStorage } = require("electron");
const { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { loadSecrets } = require("../../lib/config.cjs");

app.disableHardwareAcceleration();
const say = (s) => console.log(`[safe-storage] ${s}`);
async function main() {
  // The new version's lock, exactly as main.cjs makes it.
  const crypt = { available: await safeStorage.isAsyncEncryptionAvailable(), encrypt: (t) => safeStorage.encryptStringAsync(t), decrypt: async (b) => (await safeStorage.decryptStringAsync(b)).result };
  if (!crypt.available) throw new Error("safeStorage says encryption isn't available");
  const made = { jwtSecret: "made-up-jwt-" + "q".repeat(40), dbPassword: "made-up-db-pw", authenticatorPassword: "made-up-auth-pw", vaultKey: "made-up-vault-key" };
  const dir = mkdtempSync(join(tmpdir(), "bagman-safe-"));
  try {
    mkdirSync(join(dir, "db"));
    writeFileSync(join(dir, "db", "PG_VERSION"), "17\n");
    // 1. Written as 0.5.5 does (encryptString), read as the new version does.
    const old = safeStorage.encryptString(JSON.stringify(made));
    writeFileSync(join(dir, "secrets.bin"), old);
    const s = await loadSecrets(dir, crypt);
    if (s.dbPassword !== made.dbPassword || s.vaultKey !== made.vaultKey) throw new Error("the older keys file didn't read back the same");
    if (!readFileSync(join(dir, "secrets.bin")).equals(old)) throw new Error("the older keys file was written again");
    say("an older keys file opens with the async read and isn't rewritten");
    // 2. A keys file this Windows account can't read: rejected, left as it was, nothing new made.
    const junk = Buffer.concat([Buffer.from("v10"), Buffer.alloc(64, 7)]);
    writeFileSync(join(dir, "secrets.bin"), junk);
    let code = null;
    try { await loadSecrets(dir, crypt); } catch (e) { code = e.code; }
    if (code !== "SECRETS_LOCKED") throw new Error(`an unreadable keys file should say SECRETS_LOCKED, got ${code}`);
    if (!readFileSync(join(dir, "secrets.bin")).equals(junk)) throw new Error("an unreadable keys file was changed");
    if (readdirSync(dir).sort().join() !== "db,secrets.bin") throw new Error(`files were made: ${readdirSync(dir)}`);
    say("an unreadable keys file is left byte for byte, nothing new made");
    // 3. A first start of the new version, then the last version (decryptString) reads what it wrote.
    const fresh = mkdtempSync(join(tmpdir(), "bagman-safe-new-"));
    const n = await loadSecrets(fresh, crypt);
    const back = JSON.parse(safeStorage.decryptString(readFileSync(join(fresh, "secrets.bin"))));
    rmSync(fresh, { recursive: true, force: true });
    if (back.dbPassword !== n.dbPassword || back.vaultKey !== n.vaultKey) throw new Error("the last version couldn't read a keys file the new version wrote");
    say("a keys file the new version writes opens with the old read (a roll-back still starts)");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
app.whenReady().then(main).then(() => { say("all checks passed"); app.exit(0); }, (e) => { console.error(`[safe-storage] FAILED: ${e.message}`); app.exit(1); });
