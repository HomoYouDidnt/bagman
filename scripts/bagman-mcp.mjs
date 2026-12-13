#!/usr/bin/env node
// Bagman's MCP server (stdio) for Claude Code sessions: the money tools, acting as one signed-in user. Every call goes
// to Bagman's localhost /api/agent/tools with the session's BAGMAN_TOKEN, where RLS applies.
// No imports on purpose: the desktop app ships this file on its own, next to no node_modules, and runs it with
// Bagman.exe acting as Node. MCP over stdio is newline-delimited JSON-RPC, and this needs only four methods of it.
import { createInterface } from "node:readline";

const { BAGMAN_URL, BAGMAN_TOKEN } = process.env;
if (!BAGMAN_URL || !BAGMAN_TOKEN) {
  console.error("bagman-mcp: BAGMAN_URL and BAGMAN_TOKEN are required");
  process.exit(1);
}
const VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05", "2024-10-07"];
const api = (init) =>
  fetch(`${BAGMAN_URL}/api/agent/tools`, { ...init, headers: { authorization: `Bearer ${BAGMAN_TOKEN}`, "content-type": "application/json" } });
const text = (t, isError = false) => ({ content: [{ type: "text", text: t }], ...(isError ? { isError: true } : {}) });
const EXPIRED = "This Bagman session has expired. Close the chat in Bagman and open it again.";
const DOWN = "Bagman didn't answer. Make sure the Bagman app is open, then close the chat and open it again.";

const methods = {
  initialize: async (p) => ({
    protocolVersion: VERSIONS.includes(p?.protocolVersion) ? p.protocolVersion : VERSIONS[0],
    capabilities: { tools: {} },
    serverInfo: { name: "bagman", version: "1.1.0" },
  }),
  ping: async () => ({}),
  "tools/list": async () => {
    const res = await api({ method: "GET" });
    if (!res.ok) return { tools: [] };
    // Every tool only reads. Changes go through a block in the reply that the user applies in Bagman.
    return { tools: (await res.json()).tools.map((t) => ({ ...t, annotations: { readOnlyHint: true } })) };
  },
  "tools/call": async (p) => {
    let res;
    try {
      res = await api({ method: "POST", body: JSON.stringify({ name: p?.name, input: p?.arguments ?? {} }) });
    } catch {
      return text(DOWN, true);
    }
    if (res.status === 403) return text(EXPIRED, true);
    const body = await res.json().catch(() => ({}));
    if (!res.ok) return text(JSON.stringify(body), true);
    return text(String(body.text ?? ""));
  },
};

const send = (m) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...m })}\n`);
const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
let busy = 0;
let closed = false;
const done = () => closed && !busy && process.exit(0);
lines.on("line", async (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return send({ id: null, error: { code: -32700, message: "Parse error" } });
  }
  if (msg.id === undefined || msg.id === null) return; // a notification (initialized, cancelled): nothing to answer
  const run = methods[msg.method];
  if (!run) return send({ id: msg.id, error: { code: -32601, message: `Method not found: ${msg.method}` } });
  busy++;
  try {
    send({ id: msg.id, result: await run(msg.params) });
  } catch (e) {
    send({ id: msg.id, error: { code: -32603, message: String(e?.message ?? e) } });
  }
  busy--;
  done();
});
lines.on("close", () => ((closed = true), done())); // answers still on the way go out first
