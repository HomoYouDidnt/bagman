// A "local model" gets your full bank details (gate.ts sends it everything), so its address must be on this computer
// or your home network. The same rule as the desktop's outside-connection guard (desktop/lib/outbound.cjs isLocal);
// local-address.test.ts checks the two agree. Node builtins only, so envfile.ts and its test can load it.
import { isIPv4, isIPv6 } from "node:net";

const privateV4 = (h: string) => {
  const [a, b] = h.split(".").map(Number);
  return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) || a === 0;
};

/** Loopback and private-network names and addresses: localhost, *.local, 127/8, 10/8, 172.16/12, 192.168/16, fc00::/7 and so on. */
export function isPrivateHost(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
  if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local")) return true;
  if (isIPv4(h)) return privateV4(h);
  if (isIPv6(h)) {
    // An IPv4 address written as IPv6 (::ffff:a.b.c.d, which a web address turns into ::ffff:xxxx:xxxx).
    const mapped = h.match(/^::ffff:(?:(\d+\.\d+\.\d+\.\d+)|([0-9a-f]{1,4}):([0-9a-f]{1,4}))$/);
    if (mapped) {
      const v4 = mapped[1] ?? [mapped[2], mapped[3]].flatMap((x) => { const n = parseInt(x, 16); return [n >> 8, n & 255]; }).join(".");
      return privateV4(v4);
    }
    return h === "::1" || h === "::" || /^f[cd]/.test(h) || /^fe[89ab]/.test(h);
  }
  return false;
}

export const LOCAL_ONLY = "Only an address on this computer or your home network, like http://localhost:11434/v1 or http://192.168.1.20:11434/v1. A local model sees your full bank details, so it can't be a site on the internet.";

/** null when the address is fine for a local model, otherwise why it isn't. */
export function localAddressError(value: string): string | null {
  let u: URL;
  try {
    u = new URL(value);
  } catch {
    return "That isn't a web address.";
  }
  if (!/^https?:$/.test(u.protocol)) return "Should start with http:// or https://";
  return isPrivateHost(u.hostname) ? null : LOCAL_ONLY;
}
