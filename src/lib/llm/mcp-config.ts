// The MCP server entry Claude Code starts for a Bagman chat. Pure, so `node src/lib/llm/mcp-config.test.ts` runs it.
// In the desktop app, execPath is Bagman.exe: without ELECTRON_RUN_AS_NODE it would open a second Bagman window
// instead of running the script, and the chat would have no tools. Claude Code doesn't pass this server's parent
// environment through (cleanEnv drops it anyway), so the flag has to be in the server's own env.
export type McpServer = { command: string; args: string[]; env: Record<string, string> };

export function mcpServer(o: { execPath: string; script: string; baseUrl: string; token: string; env?: Record<string, string | undefined>; versions?: Record<string, string | undefined> }): McpServer {
  const electron = !!(o.versions?.electron || o.env?.ELECTRON_RUN_AS_NODE);
  return {
    command: o.execPath,
    args: [o.script],
    env: { BAGMAN_URL: o.baseUrl, BAGMAN_TOKEN: o.token, ...(electron ? { ELECTRON_RUN_AS_NODE: "1" } : {}) },
  };
}
