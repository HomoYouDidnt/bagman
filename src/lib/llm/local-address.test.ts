// A local model sees full bank details, so its address must be on this computer or the home network.
// Run: node src/lib/llm/local-address.test.ts
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { join } from "node:path";
import { validate } from "../envfile.ts";
import { configured, localBase, probeLocal, type CliState } from "./config.ts";
import { isPrivateHost, localAddressError } from "./local-address.ts";

const LOCAL = ["http://localhost:11434/v1", "http://127.0.0.1:1234/v1", "http://[::1]:11434/v1", "http://192.168.1.20:11434/v1", "http://10.0.0.5/v1", "http://172.16.0.9:8080/v1", "http://172.31.255.1/v1", "http://ollama.local:11434/v1", "https://box.localhost/v1", "http://[fd12::1]/v1", "http://[::ffff:192.168.1.2]/v1", "http://0x7f.1:11434/v1"];
const OUTSIDE = ["https://api.example.com/v1", "http://8.8.8.8/v1", "http://172.32.0.1/v1", "http://192.169.1.1/v1", "http://localhost.example.com/v1", "http://127.0.0.1.nip.io/v1", "http://[2001:db8::1]/v1", "http://[::ffff:8.8.8.8]/v1", "https://evil.com#@localhost/v1", "http://localhost@evil.com/v1"];

// 1. The setup page saves a local address and refuses any other, saying why.
for (const v of LOCAL) assert.deepEqual(validate({ LOCAL_LLM_BASE_URL: v }).errors, {}, v);
for (const v of OUTSIDE) assert.match(validate({ LOCAL_LLM_BASE_URL: v }).errors.LOCAL_LLM_BASE_URL ?? "", /this computer or your home network/, v);
assert.equal(validate({ LOCAL_LLM_BASE_URL: "ftp://localhost/v1" }).errors.LOCAL_LLM_BASE_URL, "Should start with http:// or https://");
assert.equal(validate({ LOCAL_LLM_BASE_URL: "nope" }).errors.LOCAL_LLM_BASE_URL, "That isn't a web address.");

// 2. An outside address that got in another way (an old .env.local, the shell) is never used: no client, no request.
assert.equal(localBase({}), "http://localhost:11434/v1");
assert.equal(localBase({ LOCAL_LLM_BASE_URL: "http://192.168.1.20:11434/v1" }), "http://192.168.1.20:11434/v1");
assert.throws(() => localBase({ LOCAL_LLM_BASE_URL: "https://api.example.com/v1" }), /this computer or your home network/);
const realFetch = globalThis.fetch;
let fetched = 0;
globalThis.fetch = (async () => { fetched++; throw new Error("no network in this test"); }) as typeof fetch;
const probe = await probeLocal({ LOCAL_LLM_BASE_URL: "https://api.example.com/v1" });
globalThis.fetch = realFetch;
assert.equal(fetched, 0, "an outside address was contacted");
assert.equal(probe.reachable, false);
assert.ok(probe.refused);
const base: CliState = { claude: { installed: false, loggedIn: false }, codex: { installed: false, loggedIn: false }, gemini: { installed: false }, opencode: { installed: false, models: [] }, local: probe };
const local = configured({}, base).find((p) => p.id === "local")!;
assert.equal(local.ready, false);
assert.match(local.reason!, /sends it nothing/);

// 3. The same rule as the desktop's outside-connection guard, so the app and the guard never disagree.
const { isLocal } = createRequire(import.meta.url)(join(import.meta.dirname, "..", "..", "..", "desktop", "lib", "outbound.cjs"));
for (const v of [...LOCAL, ...OUTSIDE].filter((v) => !v.includes("::ffff:"))) {
  const h = new URL(v).hostname;
  assert.equal(isPrivateHost(h), isLocal(h), h);
}
assert.equal(localAddressError("http://localhost:11434/v1"), null);
console.log("local-address: ok");
