// Loaded into Bagman's own server (node -r) before Next.js starts. Every TCP connection in Node, whether fetch,
// http(s), the Plaid SDK or the OpenAI SDK, goes through net.Socket#connect, so refusing it there covers them all.
// A refused host gets an error like a failed connection, and one line per host goes to the log.
const net = require("node:net");
const { hostsFrom, makeAllowed } = require("./outbound.cjs");

const allowed = makeAllowed(hostsFrom(process.env.BAGMAN_ALLOW_HOSTS));
const told = new Set();
const original = net.Socket.prototype.connect;

function targetOf(args) {
  let a = args;
  if (Array.isArray(a[0])) a = a[0]; // net.connect passes its normalized [options, callback]
  const first = a[0];
  if (first && typeof first === "object") return first.path ? null : first.host ?? "localhost";
  if (typeof first === "string" && Number.isNaN(Number(first))) return null; // a pipe path
  return typeof a[1] === "string" ? a[1] : "localhost";
}

net.Socket.prototype.connect = function connect(...args) {
  const host = targetOf(args);
  if (allowed(host)) return original.apply(this, args);
  if (!told.has(host)) {
    told.add(host);
    process.stderr.write(`[blocked] outside connection to ${host} refused (not on Bagman's allowed list)\n`);
  }
  const err = Object.assign(new Error(`Bagman blocked a connection to ${host}`), { code: "ECONNREFUSED", host });
  process.nextTick(() => this.destroy(err));
  return this;
};
