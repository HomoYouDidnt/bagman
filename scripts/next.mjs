#!/usr/bin/env node
// Runs Next.js with its usage reporting off, so `npm run dev`, `build` and `start` send Next.js nothing.
// Works the same on Windows, where `VAR=1 next ...` in a package.json script doesn't. Usage: node scripts/next.mjs dev
import { spawn } from "node:child_process";
import { createRequire } from "node:module";

const bin = createRequire(import.meta.url).resolve("next/dist/bin/next");
const child = spawn(process.execPath, [bin, ...process.argv.slice(2)], {
  stdio: "inherit",
  env: { ...process.env, NEXT_TELEMETRY_DISABLED: "1" },
});
// Ctrl+C reaches Next.js from the terminal by itself; wait for it to finish. A plain stop request is passed on.
process.on("SIGINT", () => {});
process.on("SIGTERM", () => child.kill("SIGTERM"));
child.on("exit", (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
