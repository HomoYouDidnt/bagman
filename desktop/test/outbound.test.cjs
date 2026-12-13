// The outside-connection guard: what it allows, and that it really stops a connection in Bagman's server process.
const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const { execFile } = require("node:child_process");
const { join } = require("node:path");
const { hostsFrom, isLocal, makeAllowed } = require("../lib/outbound.cjs");

test("allowed list: Plaid, OpenRouter, the Gmail reader's two Google hosts, this computer, home network; nothing else", () => {
  const ok = makeAllowed(hostsFrom([]));
  for (const h of ["production.plaid.com", "cdn.plaid.com", "plaid-merchant-logos.plaid.com", "plaid.com", "openrouter.ai", "oauth2.googleapis.com", "gmail.googleapis.com", "127.0.0.1", "localhost", "::1", "[::1]", "192.168.1.20", "10.0.0.5", "gpu-box.local", null])
    assert.equal(ok(h), true, String(h));
  for (const h of ["api.github.com", "api.frankfurter.dev", "telemetry.nextjs.org", "evilplaid.com", "plaid.com.evil.net", "8.8.8.8", "172.32.0.1", "nextwork.org", "googleapis.com", "www.googleapis.com", "accounts.google.com", "google.com"])
    assert.equal(ok(h), false, h);
  assert.equal(makeAllowed(hostsFrom(["api.frankfurter.dev"]))("api.frankfurter.dev"), true);
  assert.equal(makeAllowed(hostsFrom("a.example, *.b.example"))("x.b.example"), true);
  assert.equal(isLocal("172.16.4.4"), true);
});

test("the guard refuses an outside host in a real process and logs it once; local calls still work", async () => {
  const server = http.createServer((_q, r) => r.end("hi")).listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const port = server.address().port;
  const script = `
    const http = require("node:http");
    const get = (u) => fetch(u).then((r) => r.text(), (e) => "ERR " + (e.cause?.code ?? e.code ?? e.message));
    const viaHttp = (h) => new Promise((res) => http.get({ host: h, port: 80, path: "/" }, () => res("OK")).on("error", (e) => res("ERR " + e.code)));
    (async () => {
      console.log(await get("http://127.0.0.1:${port}/"));
      console.log(await get("https://api.github.com/repos/x/y"));
      console.log(await get("https://api.github.com/again"));
      console.log(await viaHttp("api.frankfurter.dev"));
    })();`;
  // Async, so this process's test server can answer while the child runs.
  const r = await new Promise((res) =>
    execFile(process.execPath, ["-r", join(__dirname, "..", "lib", "outbound-guard.cjs"), "-e", script], { encoding: "utf8", timeout: 20000 }, (_e, stdout, stderr) => res({ stdout, stderr })),
  );
  server.close();
  const out = r.stdout.trim().split("\n");
  assert.equal(out[0], "hi");
  assert.match(out[1], /^ERR ECONNREFUSED/);
  assert.match(out[2], /^ERR ECONNREFUSED/);
  assert.equal(out[3], "ERR ECONNREFUSED");
  const blocked = r.stderr.split("\n").filter((l) => l.startsWith("[blocked]"));
  assert.deepEqual(blocked, [
    "[blocked] outside connection to api.github.com refused (not on Bagman's allowed list)",
    "[blocked] outside connection to api.frankfurter.dev refused (not on Bagman's allowed list)",
  ]);
});
