// The chat's data link (Dec 13): the MCP server Claude Code starts must run from the shipped app-server folder,
// which has no node_modules for it, under Bagman's own binary acting as Node, and talk MCP to a real client.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createServer } = require("node:http");
const { copyFileSync, existsSync, mkdtempSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");

const root = join(__dirname, "..", "..");
const shipped = join(__dirname, "..", "app-server", "scripts", "bagman-mcp.mjs");
const sdk = (p) => require(require.resolve(`@modelcontextprotocol/sdk/${p}`, { paths: [root] }));

function fakeBagman() {
  const calls = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      calls.push({ method: req.method, auth: req.headers.authorization, body: body && JSON.parse(body) });
      if (req.headers.authorization !== "Bearer good") return res.writeHead(403).end("Forbidden");
      res.setHeader("content-type", "application/json");
      if (req.method === "GET")
        return res.end(JSON.stringify({ tools: [
          { name: "list_accounts", description: "accounts", inputSchema: { type: "object", properties: {} } },
          { name: "list_planned", description: "planned", inputSchema: { type: "object", properties: {} } },
        ] }));
      res.end(JSON.stringify({ text: `ran ${JSON.parse(body).name}` }));
    });
  });
  return new Promise((r) => server.listen(0, "127.0.0.1", () => r({ server, calls, url: `http://127.0.0.1:${server.address().port}` })));
}

async function connect(script, url, token, bin = process.execPath) {
  const { Client } = sdk("client/index.js");
  const { StdioClientTransport } = sdk("client/stdio.js");
  const transport = new StdioClientTransport({ command: bin, args: [script], env: { BAGMAN_URL: url, BAGMAN_TOKEN: token, ELECTRON_RUN_AS_NODE: "1", PATH: process.env.PATH }, cwd: tmpdir() });
  const client = new Client({ name: "test", version: "1" });
  await client.connect(transport);
  return client;
}

for (const [label, bin] of [["node", process.execPath], ["Bagman's own binary", require(join(__dirname, "..", "node_modules", "electron"))]]) {
  test(`the MCP server works on its own, run by ${label}`, { skip: !existsSync(shipped) && "run npm run prepare-app first" }, async () => {
    // A folder with nothing else in it: no node_modules to lean on.
    const dir = mkdtempSync(join(tmpdir(), "bagman-mcp-"));
    copyFileSync(shipped, join(dir, "bagman-mcp.mjs"));
    const { server, calls, url } = await fakeBagman();
    try {
      const client = await connect(join(dir, "bagman-mcp.mjs"), url, "good", bin);
      const { tools } = await client.listTools();
      assert.deepEqual(tools.map((t) => [t.name, t.annotations.readOnlyHint]), [["list_accounts", true], ["list_planned", true]]);
      const r = await client.callTool({ name: "list_accounts", arguments: { q: "x" } });
      assert.equal(r.content[0].text, "ran list_accounts");
      assert.deepEqual(calls.at(-1).body, { name: "list_accounts", input: { q: "x" } });
      await client.close();

      const expired = await connect(join(dir, "bagman-mcp.mjs"), url, "old", bin);
      const e = await expired.callTool({ name: "list_accounts", arguments: {} });
      assert.equal(e.isError, true);
      assert.match(e.content[0].text, /expired/);
      await expired.close();
    } finally {
      server.close();
    }
  });
}
