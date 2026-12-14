import assert from "node:assert/strict";
import { clientTag } from "./link-tag.ts";
import { FREE_LINKS, linkCountText, linkedBefore, linksUsed, type LogRow } from "./link-guard.ts";

const a = clientTag("aaaaaaaaaaaaaaaaaaaaaaaa"), b = clientTag("bbbbbbbbbbbbbbbbbbbbbbbb");
assert.equal(a?.length, 12);
assert.notEqual(a, b);
assert.equal(clientTag(undefined), null);

const row = (env: string, plaid_client: string | null, institution_name = "Test Bank"): LogRow => ({ env, plaid_client, institution_name, institution_id: "ins_1" });
const log = [row("production", null), row("production", a), row("production", a, "Other Bank"), row("sandbox", a), row("production", b)];
assert.equal(linksUsed(log, a), 3, "old rows count, sandbox doesn't, other keys don't");
assert.equal(linksUsed(log, b), 2);
assert.equal(linksUsed([], a), 0);
assert.deepEqual(linkedBefore(log, a), ["Test Bank", "Other Bank"]);

assert.equal(linkCountText(3), "3 of 10 free bank links used");
assert.equal(linkCountText(8), "8 of 10 free bank links used, 2 left");
assert.equal(linkCountText(FREE_LINKS), "10 of 10 free bank links used. Plaid's free plan has none left");
assert.equal(linkCountText(12), "12 of 10 free bank links used. Plaid's free plan has none left");
console.log("link-guard ok");
