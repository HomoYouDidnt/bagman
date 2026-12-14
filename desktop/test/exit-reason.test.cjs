// A test file once exited with code 1 while every check in it passed, and the run gave no reason.
// test/fixtures/exit-reason.cjs (loaded by npm test) makes that print its cause; this keeps it doing so.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { mkdtempSync, writeFileSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { spawnSync } = require("node:child_process");

const preload = join(__dirname, "fixtures", "exit-reason.cjs");
const head = `const { test, after } = require("node:test");\ntest("passes", () => {});\n`;
const cases = {
  clean: "",
  // An error thrown by something still running after the tests ended.
  late_throw: `after(() => { setTimeout(() => { throw new Error("late throw from a leftover timer"); }, 50); });\n`,
  // A rejection after node:test has stopped listening (the way an exit hook in a library would do it).
  late_rejection: `process.once("beforeExit", () => { Promise.reject(new Error("late rejection in an exit hook")); });\n`,
  // The exit code set with no error at all.
  silent_code: `after(() => { setTimeout(() => { process.exitCode = 1; }, 50); });\n`,
};

function run(body) {
  const dir = mkdtempSync(join(tmpdir(), "bagman-exit-"));
  try {
    const file = join(dir, "case.test.cjs");
    writeFileSync(file, head + body);
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT; // set because this file itself runs under node --test; the case must start fresh
    const r = spawnSync(process.execPath, ["--test", "--require", preload, file], { encoding: "utf8", timeout: 60000, env });
    return { status: r.status, out: `${r.stdout}\n${r.stderr}` };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a passing file stays quiet and exits 0", () => {
  const r = run(cases.clean);
  assert.equal(r.status, 0, r.out);
  assert.doesNotMatch(r.out, /\[exit-reason\]/);
});

for (const [name, why] of [["late_throw", /late throw from a leftover timer/], ["late_rejection", /late rejection in an exit hook/], ["silent_code", /set process\.exitCode without throwing/]]) {
  test(`a file that fails after its tests pass says why (${name})`, () => {
    const r = run(cases[name]);
    assert.notEqual(r.status, 0, r.out);
    assert.match(r.out, /\[exit-reason\] this test file is exiting with code 1/, r.out);
    assert.match(r.out, why, r.out);
  });
}

test("npm test loads the exit reporter", () => {
  const script = require("../package.json").scripts.test;
  assert.match(script, /--require \.\/test\/fixtures\/exit-reason\.cjs/);
});
