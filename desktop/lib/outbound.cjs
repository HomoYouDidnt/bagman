// Which outside hosts Bagman may talk to. Everything else is refused and written to the log.
// Allowed: Plaid (bank data, merchant logos, Plaid Link), OpenRouter (only used once you connect it) and Google's
// Gmail hosts (only used once you connect Gmail). The update check's GitHub hosts are separate: lib/updater.cjs
// allows only those, for the app itself, never for its pages or server.
// This computer and your home network are always allowed (local AI, the app's own servers).
// Add more in settings.json as "allowHosts": ["example.com"], or BAGMAN_ALLOW_HOSTS=a.com,b.com.
const net = require("node:net");

// Google: only the Gmail reader uses these (sign-in tokens and reading mail), once you connect it in Settings.
const DEFAULT_HOSTS = ["plaid.com", "openrouter.ai", "oauth2.googleapis.com", "gmail.googleapis.com"];

function hostsFrom(extra) {
  const list = Array.isArray(extra) ? extra : String(extra ?? "").split(",");
  return [...DEFAULT_HOSTS, ...list.map((h) => String(h).trim().toLowerCase().replace(/^\*?\./, "")).filter(Boolean)];
}

// Loopback and private-network addresses never leave your network.
function isLocal(host) {
  const h = host.replace(/^\[|\]$/g, "").toLowerCase();
  if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local")) return true;
  if (net.isIPv4(h)) {
    const [a, b] = h.split(".").map(Number);
    return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) || a === 0;
  }
  if (net.isIPv6(h)) return h === "::1" || h === "::" || /^f[cd]/.test(h) || /^fe[89ab]/.test(h) || /^::ffff:(127|10|192\.168)\./.test(h);
  return false;
}

function makeAllowed(hosts) {
  return (host) => {
    if (!host) return true; // a pipe or socket file on this computer
    const h = String(host).toLowerCase().replace(/\.$/, "");
    if (isLocal(h)) return true;
    return hosts.some((a) => h === a || h.endsWith("." + a));
  };
}

module.exports = { DEFAULT_HOSTS, hostsFrom, isLocal, makeAllowed };
