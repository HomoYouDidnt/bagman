// Updates from the project's GitHub Releases, with nothing secret in the app.
//
// Each release carries three files: the Windows zip, bagman-update.json (version, zip name, size, sha256) and
// bagman-update.json.sig, an Ed25519 signature over the JSON's exact bytes. The app holds only the public key
// (build/update-key.pem), so a release has to be signed with the private key, which never goes in the repo. Someone
// who got into the GitHub account could upload files, but not ones this check accepts.
//
// Nothing is asked of GitHub until the repo is named in package.json ("bagman": { "updateRepo": "owner/name" }) and
// a public key is in the build. The person can turn checking off in the tray.
const { createHash, createPublicKey, verify } = require("node:crypto");
const { createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync } = require("node:fs");
const { join } = require("node:path");

const MANIFEST = "bagman-update.json";
const HOSTS = new Set(["github.com", "objects.githubusercontent.com", "release-assets.githubusercontent.com"]);
const REPO = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/;
const VERSION = /^(\d{1,4})\.(\d{1,4})\.(\d{1,4})$/;

function newer(a, b) {
  const x = VERSION.exec(a), y = VERSION.exec(b);
  if (!x || !y) return false;
  for (let i = 1; i <= 3; i++) if (Number(x[i]) !== Number(y[i])) return Number(x[i]) > Number(y[i]);
  return false;
}

// How long to wait before the next automatic check. Counts from the last check, not from when Bagman started, so a
// PC that restarts every few hours still checks twice a day. A first check comes a couple of minutes after start.
const EVERY = 12 * 3600e3;
const SOON = 2 * 60e3;
function nextCheckDelay(lastCheck, now = Date.now()) {
  const last = Date.parse(lastCheck ?? "");
  if (!Number.isFinite(last) || last > now) return SOON;
  return Math.max(SOON, EVERY - (now - last));
}

// Which page may ask about updates: Bagman's own pages (served from its local address) and its start pages. Any
// other page, like a bank's sign-in window, gets nothing.
function fromApp(url, origin) {
  let u;
  try {
    u = new URL(String(url));
  } catch {
    return false;
  }
  if (u.protocol === "file:") return /\/ui\/[^/]+\.html$/.test(u.pathname);
  return !!origin && u.origin === origin;
}

function loadKey(path) {
  if (!existsSync(path)) return null;
  const key = createPublicKey(readFileSync(path));
  if (key.asymmetricKeyType !== "ed25519") throw new Error("update key isn't Ed25519");
  return key;
}

// The signed release note, or why it was turned down. A good signature on something odd is still turned down.
function readManifest(bytes, sigText, key) {
  let sig;
  try {
    sig = Buffer.from(String(sigText).trim(), "base64");
  } catch {
    return { error: "signature unreadable" };
  }
  if (sig.length !== 64 || !verify(null, bytes, key, sig)) return { error: "signature doesn't match" };
  let m;
  try {
    m = JSON.parse(bytes.toString("utf8"));
  } catch {
    return { error: "not JSON" };
  }
  if (m?.app !== "bagman-desktop") return { error: "not a Bagman release" };
  if (!VERSION.test(m.version ?? "")) return { error: "bad version" };
  if (m.file !== `Bagman-${m.version}-win.zip`) return { error: "bad file name" };
  if (!Number.isSafeInteger(m.size) || m.size < 1e6 || m.size > 2e9) return { error: "bad size" };
  if (!/^[0-9a-f]{64}$/.test(m.sha256 ?? "")) return { error: "bad hash" };
  return { manifest: { app: m.app, version: m.version, file: m.file, size: m.size, sha256: m.sha256 } };
}

async function get(url, fetchImpl, timeoutMs = 30000) {
  const r = await fetchImpl(url, { redirect: "follow", signal: AbortSignal.timeout(timeoutMs), headers: { "user-agent": "Bagman" } });
  const host = new URL(r.url || url).hostname;
  if (!HOSTS.has(host) && !host.endsWith(".githubusercontent.com") && host !== "127.0.0.1") throw new Error(`update went to ${host}`);
  if (!r.ok) throw new Error(`${r.status} from ${host}`);
  return r;
}

// Is there a newer signed release? Returns { manifest } for one, { none: true } when up to date, { off } when the
// build can't check (no repo named, no key), or throws on a network or signature problem.
async function check({ repo, key, current, fetchImpl = fetch, base = "https://github.com" }) {
  if (!repo || !REPO.test(repo)) return { off: "no repo named" };
  if (!key) return { off: "no update key in this build" };
  const latest = `${base}/${repo}/releases/latest/download`;
  const [json, sig] = await Promise.all([
    get(`${latest}/${MANIFEST}`, fetchImpl).then((r) => r.arrayBuffer()),
    get(`${latest}/${MANIFEST}.sig`, fetchImpl).then((r) => r.text()),
  ]);
  const out = readManifest(Buffer.from(json), sig, key);
  if (out.error) throw new Error(`release turned down: ${out.error}`);
  return newer(out.manifest.version, current) ? { manifest: out.manifest } : { none: true };
}

// Fetches the zip named in a signed manifest into dir, checking size and sha256 as it goes. Returns its path. A zip
// already there with the right hash isn't fetched again.
async function download(manifest, { repo, dir, fetchImpl = fetch, base = "https://github.com" }) {
  mkdirSync(dir, { recursive: true });
  const dest = join(dir, manifest.file);
  if (existsSync(dest) && statSync(dest).size === manifest.size && (await hashFile(dest)) === manifest.sha256) return dest;
  const part = `${dest}.part`;
  rmSync(part, { force: true });
  const r = await get(`${base}/${repo}/releases/download/v${manifest.version}/${manifest.file}`, fetchImpl, 30 * 60 * 1000);
  const hash = createHash("sha256");
  let size = 0;
  const out = createWriteStream(part, { mode: 0o600 });
  try {
    for await (const chunk of r.body) {
      size += chunk.length;
      if (size > manifest.size) throw new Error("download bigger than the release says");
      hash.update(chunk);
      if (!out.write(chunk)) await new Promise((res) => out.once("drain", res));
    }
  } finally {
    await new Promise((res) => out.end(res));
  }
  if (size !== manifest.size || hash.digest("hex") !== manifest.sha256) {
    rmSync(part, { force: true });
    throw new Error("download doesn't match the signed release");
  }
  renameSync(part, dest);
  return dest;
}

function hashFile(path) {
  return new Promise((res, rej) => {
    const h = createHash("sha256");
    require("node:fs").createReadStream(path).on("data", (c) => h.update(c)).on("error", rej).on("end", () => res(h.digest("hex")));
  });
}

const ps = (s) => `'${String(s).replace(/'/g, "''")}'`;

// The PowerShell that runs after Bagman closes: checks the zip again, unpacks it beside the app's folder, swaps the
// folders (the old one is kept as <folder>-before-<version>, and only the newest such copy is kept), and opens
// Bagman again. On any failure it puts the old folder back and opens that. Data in %APPDATA%\Bagman isn't touched;
// the app took a backup before closing.
function applyScript({ appDir, zip, sha256, version, pid, logFile }) {
  return `$ErrorActionPreference = 'Stop'
$app = ${ps(appDir)}; $zip = ${ps(zip)}; $want = ${ps(sha256.toUpperCase())}; $ver = ${ps(version)}; $log = ${ps(logFile)}
function Say($m) { Add-Content -LiteralPath $log -Value ("{0} {1}" -f (Get-Date -Format o), $m) }
$parent = Split-Path -Parent $app; $leaf = Split-Path -Leaf $app
$new = Join-Path $parent "$leaf-update"; $old = Join-Path $parent "$leaf-before-$ver"
$swapped = $false
try {
  for ($i = 0; $i -lt 240 -and (Get-Process -Id ${Number(pid)} -ErrorAction SilentlyContinue); $i++) { Start-Sleep -Milliseconds 500 }
  if (Get-Process -Id ${Number(pid)} -ErrorAction SilentlyContinue) { throw 'Bagman did not close' }
  Start-Sleep 2
  if ((Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash -ne $want) { throw 'zip changed since it was checked' }
  if (Test-Path -LiteralPath $new) { Remove-Item -LiteralPath $new -Recurse -Force }
  Expand-Archive -LiteralPath $zip -DestinationPath $new
  if (-not (Test-Path -LiteralPath (Join-Path $new 'Bagman.exe'))) { throw 'no Bagman.exe in the update' }
  if (Test-Path -LiteralPath $old) { $old = "$old-$(Get-Date -Format yyyyMMddHHmmss)" }
  for ($i = 0; $i -lt 20; $i++) { try { Rename-Item -LiteralPath $app -NewName (Split-Path -Leaf $old); break } catch { if ($i -eq 19) { throw }; Start-Sleep 1 } }
  $swapped = $true
  Rename-Item -LiteralPath $new -NewName $leaf
  Say "updated to $ver; the last version is in $old"
  Get-ChildItem -LiteralPath $parent -Directory -Filter "$leaf-before-*" | Where-Object { $_.FullName -ne $old } | ForEach-Object { Remove-Item -LiteralPath $_.FullName -Recurse -Force -ErrorAction SilentlyContinue }
  Remove-Item -LiteralPath $zip -Force -ErrorAction SilentlyContinue
} catch {
  Say "update to $ver failed: $_"
  if ($swapped -and -not (Test-Path -LiteralPath $app)) { Rename-Item -LiteralPath $old -NewName $leaf; Say 'put the last version back' }
  if (Test-Path -LiteralPath $new) { Remove-Item -LiteralPath $new -Recurse -Force -ErrorAction SilentlyContinue }
}
Start-Process -FilePath (Join-Path $app 'Bagman.exe')
`;
}

module.exports = { MANIFEST, EVERY, SOON, newer, nextCheckDelay, fromApp, loadKey, readManifest, check, download, applyScript, hashFile };
