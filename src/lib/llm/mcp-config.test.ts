import assert from "node:assert/strict";
import { mcpServer } from "./mcp-config.ts";

const base = { execPath: "C:\\Bagman\\Bagman.exe", script: "C:\\Bagman\\resources\\app-server\\scripts\\bagman-mcp.mjs", baseUrl: "http://127.0.0.1:3210", token: "t" };

// Dec 13: in the desktop app the chat's data link never came up, because Bagman.exe ran without this flag.
assert.equal(mcpServer({ ...base, env: { ELECTRON_RUN_AS_NODE: "1" } }).env.ELECTRON_RUN_AS_NODE, "1");
assert.equal(mcpServer({ ...base, versions: { electron: "45.0.0" } }).env.ELECTRON_RUN_AS_NODE, "1");
// Plain Node (npm run dev, a server install) doesn't need it.
assert.equal(mcpServer({ ...base, env: {}, versions: { node: "22" } }).env.ELECTRON_RUN_AS_NODE, undefined);
const s = mcpServer({ ...base, env: { ELECTRON_RUN_AS_NODE: "1" } });
assert.deepEqual(s.args, [base.script]);
assert.equal(s.env.BAGMAN_URL, base.baseUrl);
console.log("mcp-config: ok");
