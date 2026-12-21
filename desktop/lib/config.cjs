// The desktop app's own settings and secrets, in its data folder.
//   settings.json  which database to use, sync interval, start at login, reminders already shown
//   secrets.bin    this install's keys, locked to your Windows sign-in (Electron safeStorage), or secrets.json if
//                  the computer can't lock them; either way readable by your account only
const { randomBytes } = require("node:crypto");
const { existsSync, readFileSync, writeFileSync, renameSync, mkdirSync } = require("node:fs");
const { join } = require("node:path");

const DEFAULTS = {
  mode: null, // "embedded": the app's own database, the only kind there is (null until the first start)
  syncHours: 4,
  startAtLogin: true, // since 0.5.0: a restart with it off left Bagman closed for days (Dec 16); untick in the tray
  loginDefault: 0, // 1 once startAtLogin was turned on by default for this install (loginDefault below)
  notified: {}, // reminder key -> day shown, so each bill warns once
  bigAlerts: [], // big purchases shown (lib/tick.cjs newBigAlerts), kept 10 days
  lastTick: null,
  lastBackup: null,
  allowHosts: [], // outside hosts allowed besides Plaid and OpenRouter (see lib/outbound.cjs)
  updates: true, // look for a newer signed release on GitHub twice a day (lib/updater.cjs); off in the tray
  lastUpdateCheck: null,
};

function atomicWrite(path, data) {
  writeFileSync(`${path}.tmp`, data, { mode: 0o600 });
  renameSync(`${path}.tmp`, path);
}

function loadSettings(dir) {
  const p = join(dir, "settings.json");
  try {
    // externalFolder and supabaseFolder: left over from when Bagman could open an outside database.
    const { externalFolder, supabaseFolder, ...saved } = existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) : {};
    return { ...DEFAULTS, ...saved, mode: saved.mode === "external" ? null : saved.mode ?? null };
  } catch {
    return { ...DEFAULTS };
  }
}
function saveSettings(dir, s) {
  mkdirSync(dir, { recursive: true });
  // Reminders older than two weeks aren't needed to stop repeats.
  const cutoff = new Date(Date.now() - 14 * 864e5).toISOString().slice(0, 10);
  const notified = Object.fromEntries(Object.entries(s.notified ?? {}).filter(([, day]) => day >= cutoff));
  atomicWrite(join(dir, "settings.json"), JSON.stringify({ ...s, notified }, null, 2));
}

// Once per install, start-at-sign-in is turned on (0.5.0). Returns whether it changed, so the app can say so once.
// After that the tray's tick is the person's own choice and is never turned back on.
function loginDefault(s) {
  if (s.loginDefault >= 1) return false;
  const was = s.startAtLogin === true;
  s.startAtLogin = true;
  s.loginDefault = 1;
  return !was;
}

const secret = (n = 32) => randomBytes(n).toString("base64url");

// crypt: { available: boolean, encrypt(text) -> Buffer, decrypt(Buffer) -> text }
function loadSecrets(dir, crypt) {
  mkdirSync(dir, { recursive: true });
  const bin = join(dir, "secrets.bin");
  const plain = join(dir, "secrets.json");
  let s = null;
  if (existsSync(bin) && crypt?.available) s = JSON.parse(crypt.decrypt(readFileSync(bin)));
  else if (existsSync(plain)) s = JSON.parse(readFileSync(plain, "utf8"));
  if (!s) {
    s = { jwtSecret: secret(48), dbPassword: secret(24), authenticatorPassword: secret(24) };
    saveSecrets(dir, crypt, s);
  }
  // Added later: seals the Gmail reader's sign-in in the database. Made once, kept with the other keys.
  if (!s.vaultKey) {
    s.vaultKey = secret(32);
    saveSecrets(dir, crypt, s);
  }
  return s;
}
function saveSecrets(dir, crypt, s) {
  if (crypt?.available) atomicWrite(join(dir, "secrets.bin"), crypt.encrypt(JSON.stringify(s)));
  else atomicWrite(join(dir, "secrets.json"), JSON.stringify(s));
}

// KEY=value lines, as Bagman's own start script reads them.
function parseEnvFile(path) {
  const env = {};
  if (!existsSync(path)) return env;
  for (const m of readFileSync(path, "utf8").matchAll(/^([A-Z0-9_]+)=(.*)$/gm)) {
    let v = m[2].trim();
    if (/^".*"$/.test(v)) v = v.slice(1, -1).replace(/\\n/g, "\n");
    env[m[1]] = v;
  }
  return env;
}

// Keys the desktop sets itself; a value for one of these in .env.local is ignored.
const DESKTOP_OWNED = /^(NEXT_PUBLIC_SUPABASE_URL|NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY|SUPABASE_SERVICE_ROLE_KEY|SUPABASE_DB_URL|SUPABASE_DB_PASSWORD|BAGMAN_DATA_DIR|BAGMAN_DESKTOP_KEY|BAGMAN_VAULT_KEY|PORT|HOSTNAME|NODE_ENV)$/;
const userEnv = (dir) => Object.fromEntries(Object.entries(parseEnvFile(join(dir, ".env.local"))).filter(([k]) => !DESKTOP_OWNED.test(k)));

module.exports = { DEFAULTS, loadSettings, loginDefault, saveSettings, loadSecrets, saveSecrets, parseEnvFile, userEnv, DESKTOP_OWNED };
