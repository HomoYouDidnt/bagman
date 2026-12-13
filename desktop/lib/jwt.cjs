// HS256 tokens, the kind Supabase signs with its JWT secret. Only Node's crypto, no extra packages.
const { createHmac, timingSafeEqual } = require("node:crypto");

const b64u = (buf) => Buffer.from(buf).toString("base64url");
const json = (o) => b64u(JSON.stringify(o));

function sign(payload, secret) {
  const head = json({ alg: "HS256", typ: "JWT" });
  const body = json(payload);
  const sig = createHmac("sha256", secret).update(`${head}.${body}`).digest("base64url");
  return `${head}.${body}.${sig}`;
}

// The payload when the signature is right and the token hasn't expired, else null.
function verify(token, secret, now = Math.floor(Date.now() / 1000)) {
  if (typeof token !== "string") return null;
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  let head, body;
  try {
    head = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"));
    body = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (head.alg !== "HS256") return null;
  const want = createHmac("sha256", secret).update(`${parts[0]}.${parts[1]}`).digest();
  const got = Buffer.from(parts[2], "base64url");
  if (got.length !== want.length || !timingSafeEqual(got, want)) return null;
  if (typeof body.exp === "number" && body.exp < now) return null;
  return body;
}

// The long-lived keys Supabase hands out: anon (the publishable key) and service_role (the server's secret key).
const TEN_YEARS = 10 * 365 * 24 * 3600;
function apiKey(role, secret, now = Math.floor(Date.now() / 1000)) {
  return sign({ iss: "bagman-desktop", role, iat: now, exp: now + TEN_YEARS }, secret);
}

module.exports = { sign, verify, apiKey };
