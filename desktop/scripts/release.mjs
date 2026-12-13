// Release tools for Bagman's updates. The private key never goes in the repo or on GitHub.
//
//   node scripts/release.mjs keygen <folder outside the repo>
//       Makes an Ed25519 key pair: the private key goes in that folder (readable by you only), the public key in
//       build/update-key.pem, which ships in the app. Do this once. Losing the private key means users have to
//       download the next version by hand.
//
//   node scripts/release.mjs sign <private key file>
//   node scripts/release.mjs sign --env        (the key's PEM text in BAGMAN_UPDATE_KEY, as the release workflow does)
//       After `npm run dist`: writes dist/release/ with the zip, bagman-update.json and bagman-update.json.sig for
//       this version, then checks the signature against build/update-key.pem. Upload those three files to a GitHub
//       release tagged v<version>. The workflow in .github/workflows/release.yml does all of this on a v* tag.
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from "node:crypto";
import { copyFileSync, createReadStream, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const desktop = resolve(here, "..");
const repo = resolve(desktop, "..");
const pubPath = join(desktop, "build", "update-key.pem");
const [cmd, arg] = process.argv.slice(2);

// The key as pasted into a GitHub secret: line breaks may have become spaces, CRLF or literal \n, and lines may be
// indented. Rebuild a clean PEM, or say what's wrong without printing any of it.
function keyFromEnv(raw) {
  const text = String(raw).replace(/\\n/g, "\n");
  const m = /-----BEGIN ([A-Z ]+)-----([\s\S]*?)-----END \1-----/.exec(text);
  if (!m) {
    const label = /-----BEGIN ([A-Z ]+)-----/.exec(text)?.[1];
    throw new Error(label ? `BAGMAN_UPDATE_KEY has a BEGIN ${label} line but no matching END line, so it was cut off when pasted.` : `BAGMAN_UPDATE_KEY isn't a key: ${text.trim().length} characters and no BEGIN line.`);
  }
  if (m[1] !== "PRIVATE KEY") throw new Error(`BAGMAN_UPDATE_KEY holds a ${m[1]}, not the private key.`);
  const body = m[2].replace(/\s+/g, "");
  if (!/^[A-Za-z0-9+/]+=*$/.test(body)) throw new Error("BAGMAN_UPDATE_KEY's key text has characters a key can't have.");
  return `-----BEGIN PRIVATE KEY-----\n${body.match(/.{1,64}/g).join("\n")}\n-----END PRIVATE KEY-----\n`;
}

const inside = (p) => !relative(repo, resolve(p)).startsWith("..");

if (cmd === "keygen") {
  if (!arg) throw new Error("Say where the private key goes: node scripts/release.mjs keygen <folder outside the repo>");
  if (inside(arg)) throw new Error("The private key can't go inside the repo.");
  const priv = join(resolve(arg), "bagman-update-key.private.pem");
  if (existsSync(priv) || existsSync(pubPath)) throw new Error("A key is already there; not replacing it.");
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  mkdirSync(resolve(arg), { recursive: true });
  writeFileSync(priv, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
  writeFileSync(pubPath, publicKey.export({ type: "spki", format: "pem" }));
  console.log(`Private key: ${priv} (keep it safe, never commit it)\nPublic key: ${pubPath} (commit this one)`);
} else if (cmd === "sign") {
  if (!arg) throw new Error("Say which private key: node scripts/release.mjs sign <private key file> | --env");
  const fromEnv = arg === "--env";
  if (fromEnv && !process.env.BAGMAN_UPDATE_KEY) throw new Error("BAGMAN_UPDATE_KEY is empty.");
  if (!fromEnv && inside(arg)) throw new Error("The private key shouldn't be inside the repo.");
  const version = JSON.parse(readFileSync(join(desktop, "package.json"), "utf8")).version;
  const file = `Bagman-${version}-win.zip`;
  const zip = join(desktop, "dist", file);
  if (!existsSync(zip)) throw new Error(`No ${file} in dist. Run npm run dist first.`);
  const sha256 = await new Promise((res, rej) => {
    const h = createHash("sha256");
    createReadStream(zip).on("data", (c) => h.update(c)).on("error", rej).on("end", () => res(h.digest("hex")));
  });
  const manifest = Buffer.from(JSON.stringify({ app: "bagman-desktop", version, file, size: statSync(zip).size, sha256 }, null, 2) + "\n");
  const key = createPrivateKey(fromEnv ? keyFromEnv(process.env.BAGMAN_UPDATE_KEY) : readFileSync(arg));
  if (key.asymmetricKeyType !== "ed25519") throw new Error(`The private key is ${key.asymmetricKeyType}, not Ed25519.`);
  const sig = sign(null, manifest, key);
  if (!existsSync(pubPath) || !verify(null, manifest, createPublicKey(readFileSync(pubPath)), sig))
    throw new Error("This key doesn't match build/update-key.pem, so the app would turn the release down.");
  const out = join(desktop, "dist", "release");
  mkdirSync(out, { recursive: true });
  copyFileSync(zip, join(out, file));
  writeFileSync(join(out, "bagman-update.json"), manifest);
  writeFileSync(join(out, "bagman-update.json.sig"), sig.toString("base64") + "\n");
  console.log(`Signed ${file} (${version}). Upload everything in ${out} to a release tagged v${version}.`);
} else if (cmd === "check" && arg === "--env") {
  // Before a long build: does the secret hold the private key that matches the app's public key?
  if (!process.env.BAGMAN_UPDATE_KEY) throw new Error("BAGMAN_UPDATE_KEY is empty.");
  const pub = existsSync(pubPath) ? createPublicKey(readFileSync(pubPath)) : null;
  if (!pub) throw new Error("No build/update-key.pem.");
  const raw = process.env.BAGMAN_UPDATE_KEY;
  const pubBody = readFileSync(pubPath, "utf8").replace(/-----[A-Z ]+-----|\s/g, "");
  if (raw.replace(/-----[A-Z ]+-----|\s/g, "") === pubBody) throw new Error("BAGMAN_UPDATE_KEY holds the public key, not the private key.");
  const key = createPrivateKey(keyFromEnv(raw));
  const probe = Buffer.from("bagman");
  if (key.asymmetricKeyType !== "ed25519" || !verify(null, probe, pub, sign(null, probe, key)))
    throw new Error("BAGMAN_UPDATE_KEY is a private key, but not the one that matches build/update-key.pem.");
  console.log("The signing key matches the app's public key.");
} else {
  console.log("Use: node scripts/release.mjs keygen <folder> | sign <private key file> | sign --env | check --env");
  process.exitCode = 1;
}
