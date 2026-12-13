// The app was called broke before it became Bagman. Settings saved under the old name are moved to the new one here,
// once, at start. Together with lib/backup.cjs (old backup files) and migration 0036 (the sign-in and found charges),
// this is the only place the old name is still read.
const { existsSync, readFileSync, writeFileSync, renameSync, chmodSync } = require("node:fs");
const { join } = require("node:path");

const OLD_PREFIX = /^(\s*(?:export\s+)?)BROKE_([A-Z0-9_]+)(\s*=)/;

// .env.local in the data folder: BROKE_COUNTRY=US becomes BAGMAN_COUNTRY=US. A key already saved under the new name
// wins and the old line goes. Values are never read or logged. Returns how many lines changed.
function renameEnvKeys(dataDir, log = () => {}) {
  const path = join(dataDir, ".env.local");
  if (!existsSync(path)) return 0;
  const text = readFileSync(path, "utf8");
  const lines = text.split(/\r?\n/);
  const have = new Set(lines.map((l) => l.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/)?.[1]).filter(Boolean));
  let changed = 0;
  const out = lines.flatMap((l) => {
    const m = l.match(OLD_PREFIX);
    if (!m) return [l];
    changed++;
    return have.has(`BAGMAN_${m[2]}`) ? [] : [l.replace(OLD_PREFIX, `$1BAGMAN_$2$3`)];
  });
  if (!changed) return 0;
  const tmp = `${path}.rename.tmp`;
  writeFileSync(tmp, out.join(text.includes("\r\n") ? "\r\n" : "\n"), { mode: 0o600 });
  try { chmodSync(tmp, 0o600); } catch {}
  renameSync(tmp, path);
  log(`[desktop] renamed ${changed} setting name(s) in .env.local to Bagman's`);
  return changed;
}

module.exports = { renameEnvKeys };
