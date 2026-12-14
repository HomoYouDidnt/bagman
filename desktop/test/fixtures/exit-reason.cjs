// Loaded into every test file (npm test passes --require). Once, a test file exited with code 1 while every
// check in it had passed, and nothing said why: node:test sets the exit code when an error or rejection
// arrives after its report is finished, and that late note can be lost. This makes the cause print instead.
const { writeSync } = require("node:fs");

// Only in the per-file processes node --test starts; the runner itself reports failures on its own.
if (process.env.NODE_TEST_CONTEXT) install();

function install() {
  const seen = [];
  const note = (kind, err) => {
    const text = err instanceof Error ? err.stack || err.message : String(err);
    seen.push(`${kind}: ${text}`);
  };
  const say = (line) => {
    try { writeSync(2, `[exit-reason] ${line}\n`); } catch {}
  };

  // Sees every uncaught exception without changing what happens to it.
  process.on("uncaughtExceptionMonitor", (err) => note("uncaught exception", err));

  // node:test handles rejections while tests run and stops listening at the end. A rejection after that would
  // otherwise crash with a message that can get lost; record it and keep the file failing.
  process.on("unhandledRejection", (reason) => {
    note("unhandled rejection", reason);
    if (process.listenerCount("unhandledRejection") === 1) {
      say(`unhandled rejection after the tests ended: ${seen[seen.length - 1]}`);
      process.exitCode = 1;
    }
  });

  // Anything that ends the process early with a failing code says where it came from.
  const realExit = process.exit.bind(process);
  process.exit = (code) => {
    const c = code ?? process.exitCode ?? 0;
    if (c !== 0 && c !== "0") say(`process.exit(${c}) called from:\n${new Error("here").stack.split("\n").slice(2).join("\n")}`);
    return realExit(code);
  };

  process.on("exit", (code) => {
    if (code === 0) return;
    say(`this test file is exiting with code ${code}.`);
    if (seen.length) for (const s of seen) say(s);
    else say("no uncaught error or rejection was seen; something set process.exitCode without throwing.");
  });
}
