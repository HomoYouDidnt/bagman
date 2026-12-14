// A second Bagman that finds another one open stops straight away, says so plainly, and sets up nothing.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const net = require("node:net");
const { mkdtempSync, rmSync, existsSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { startServices, ANOTHER_COPY } = require("../lib/services.cjs");

test("another Bagman holding the gateway port: a clear message, and no database started", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bagman-second-"));
  const holder = net.createServer();
  await new Promise((r) => holder.listen(54399, "127.0.0.1", r));
  try {
    const said = [];
    await assert.rejects(
      startServices({ dataDir: dir, appDir: dir, settings: { mode: "embedded" }, secrets: {}, say: (m) => said.push(m), gatewayPort: 54399 }),
      (e) => {
        assert.equal(e.code, ANOTHER_COPY);
        assert.match(e.message, /Another Bagman is already open/);
        assert.match(e.message, /close this window and this copy quits/);
        assert.doesNotMatch(e.message, /Is another copy/);
        return true;
      },
    );
    assert.deepEqual(said, [], "nothing started, so nothing to report");
    assert.equal(existsSync(join(dir, "db")), false, "no database was set up");
  } finally {
    holder.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
