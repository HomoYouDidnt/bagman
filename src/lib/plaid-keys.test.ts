import assert from "node:assert/strict";
import { explainKeys, tidyKeys } from "./plaid-keys.ts";

const ID = "6ad8eeec19d0000000000000", SEC = "0123456789abcdef0123456789abcd";
assert.deepEqual(tidyKeys(` ${ID}\n`, `"${SEC}" `), { id: ID, secret: SEC, problem: null });
assert.match(tidyKeys(ID, ID).problem!, /same key went in both/);
assert.match(tidyKeys(SEC, SEC.replace("0", "1")).problem!, /looks like a secret in the client ID box/);
assert.match(tidyKeys("nope", SEC).problem!, /24 letters/);
assert.match(tidyKeys(ID, "short").problem!, /30 letters/);
assert.match(tidyKeys("", SEC).problem!, /client ID/);

const ok = { ok: true } as const, bad = { ok: false, code: "INVALID_API_KEYS" } as const, off = { ok: false, code: null, offline: true } as const;
assert.equal(explainKeys("real", ok, bad).env, "production");
assert.ok(explainKeys("real", ok, bad).ok);
const sbx = explainKeys("real", bad, ok);
assert.equal(sbx.ok, false);
assert.match(sbx.message, /Sandbox secret, which only reaches pretend banks/);
assert.deepEqual(explainKeys("practice", bad, ok), { ok: true, env: "sandbox", message: "Plaid accepted your keys. You're on Plaid's pretend banks for now." });
assert.match(explainKeys("real", off, off).message, /can't reach Plaid/);
assert.match(explainKeys("real", bad, bad).message, /don't belong together/);
assert.match(explainKeys("real", { ok: false, code: "UNAUTHORIZED_ENVIRONMENT" }, bad).message, /hasn't turned on real banks/);
console.log("plaid-keys ok");
