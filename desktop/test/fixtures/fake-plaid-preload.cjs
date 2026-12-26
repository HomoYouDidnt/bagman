// Test only, never shipped: loaded into Bagman's server with NODE_OPTIONS=--require by refresh-e2e.test.cjs. Every
// https request to a plaid.com host goes instead, as plain http, to the fake Plaid that test runs on this computer
// (BAGMAN_TEST_FAKE_PLAID, a port). The app's own code is unchanged: its Plaid SDK calls, the real sync and the real
// database all run as they do for a person.
const http = require("node:http");
const https = require("node:https");

const port = Number(process.env.BAGMAN_TEST_FAKE_PLAID);
const original = https.request;
https.request = function request(a, b, c) {
  let opts, cb;
  if (typeof a === "string" || a instanceof URL) {
    const u = new URL(a);
    opts = { hostname: u.hostname, path: `${u.pathname}${u.search}`, ...(b && typeof b === "object" ? b : {}) };
    cb = typeof b === "function" ? b : c;
  } else {
    opts = { ...a };
    cb = b;
  }
  const host = String(opts.hostname ?? opts.host ?? "").replace(/:\d+$/, "").toLowerCase();
  if (!port || !(host === "plaid.com" || host.endsWith(".plaid.com"))) return original.apply(this, arguments);
  return http.request({ method: opts.method ?? "GET", path: opts.path ?? "/", headers: { ...(opts.headers ?? {}), "x-fake-plaid-host": host }, hostname: "127.0.0.1", port }, cb);
};
