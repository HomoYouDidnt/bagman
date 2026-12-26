// The built app has the gateway's port baked in (NEXT_PUBLIC_SUPABASE_URL), so every test file that runs the real
// stack wants that one port, and `node --test` runs files side by side. Each such file holds this lock while its stack
// runs: the next one waits its turn instead of finding "another Bagman" there. A lock left by a test that died is
// taken over.
const { openSync, writeSync, closeSync, readFileSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { portFree, GATEWAY_PORT } = require("../../lib/services.cjs");

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function holdGateway({ port = GATEWAY_PORT, timeoutMs = 8 * 60_000 } = {}) {
  const file = join(tmpdir(), `bagman-test-gateway-${port}.lock`);
  for (const end = Date.now() + timeoutMs; ; ) {
    try {
      const fd = openSync(file, "wx");
      writeSync(fd, String(process.pid));
      closeSync(fd);
      break;
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      let pid = 0;
      try { pid = Number(readFileSync(file, "utf8")); } catch {}
      if (pid > 0 && !alive(pid)) { rmSync(file, { force: true }); continue; }
      if (Date.now() > end) throw new Error(`waited ${timeoutMs / 1000} s for the test gateway port ${port}`);
      await sleep(500);
    }
  }
  for (const end = Date.now() + 60_000; !(await portFree(port)) && Date.now() < end; ) await sleep(500);
  return () => rmSync(file, { force: true });
}

module.exports = { holdGateway };
